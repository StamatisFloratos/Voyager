import { useBrowser, type BrowserState } from "../browser/store";
import { shownTabIds } from "../tabs/shownTabs";
import { closeIdleTabs, idleTabCandidates } from "./idleTabs";
import { noteDeselectedTabs } from "./tabCleanup";

const RECHECK_MS = 30 * 60 * 1000;
const RETRY_FLOOR_MS = 60_000;

let timer: ReturnType<typeof setTimeout> | null = null;
let unsubscribe: (() => void) | null = null;
let sweeping = false;

const inactiveForMs = (s: BrowserState) => {
  const minutes = s.settings.cleanUpInactiveTabsAfterMinutes;
  return minutes === null ? null : minutes * 60_000;
};

export function nextAutoCleanUpAt(s: BrowserState, now = Date.now()): number | null {
  const after = inactiveForMs(s);
  if (after === null) return null;
  let next = now + Math.min(after, RECHECK_MS);
  for (const { due } of idleTabCandidates(s, after)) next = Math.min(next, due);
  return next;
}

function schedule(floor = 0) {
  if (timer) clearTimeout(timer);
  timer = null;
  const now = Date.now();
  const at = nextAutoCleanUpAt(useBrowser.getState(), now);
  if (at !== null) timer = setTimeout(cleanUpDue, Math.max(floor, at - now));
}

async function cleanUpDue() {
  timer = null;
  sweeping = true;
  try {
    await closeIdleTabs();
  } catch (error) {
    console.warn("Couldn't clean up idle tabs", error);
  } finally {
    sweeping = false;
    if (unsubscribe) schedule(RETRY_FLOOR_MS);
  }
}

export function startAutoCleanUp() {
  if (unsubscribe) return;
  unsubscribe = useBrowser.subscribe((s, prev) => {
    const visibilityChanged = s.windows !== prev.windows || s.splits !== prev.splits || s.peeks !== prev.peeks;
    if (visibilityChanged) {
      const shown = shownTabIds(s);
      const left = [...shownTabIds(prev)].filter((id) => !shown.has(id));
      if (left.length) noteDeselectedTabs(s, left);
    }
    if (!sweeping && (visibilityChanged || inactiveForMs(s) !== inactiveForMs(prev))) schedule();
  });
  schedule();
}

export function stopAutoCleanUp() {
  unsubscribe?.();
  unsubscribe = null;
  if (timer) clearTimeout(timer);
  timer = null;
}
