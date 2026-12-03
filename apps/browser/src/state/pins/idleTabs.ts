import { hostOf } from "@voyager/core";
import { webviews } from "../../platform/webviews";
import { familyKeyOf, inPinnedContainer } from "../browser/model";
import { useBrowser, type BrowserState } from "../browser/store";
import { groupKeptOpen } from "../groups/closeGuard";
import { useMedia } from "../media/media";
import { splitTabIds } from "../splits/splits";
import { hasPage } from "../tabs/pageSession";
import { pageOf } from "../tabs/pageState";
import { shownTabIds } from "../tabs/shownTabs";
import { sharedListTab } from "../tabs/tabShare";
import { wantsPage } from "../tabs/tabPages";
import { readUnsavedWork } from "../tabs/unsavedWork";
import { withSharedFamily } from "./pinShare";
import { lastUseInWindow } from "./tabCleanup";
import { isTopApp } from "./topApps";

function keptActive(s: BrowserState) {
  // Honor Chromium's keep-active rules conservatively at host scope.
  const hosts = s.settings.keepActiveSites.flatMap((site) => {
    const filter = site.replace(/^(?:[\w+.-]+|\*):\/\//, "").replace(/^(?:\[\*\.\]|\.)/, "");
    const host = /^(\[[\da-f:.]+\]|[^/:?@#]+)/i.exec(filter)?.[1];
    return host ? [host.toLowerCase().replace(/^www\./, "")] : [];
  });
  return (url: string | null) => {
    const host = url && hostOf(url);
    return !!host && hosts.some((rule) => rule === "*" || host === rule || host.endsWith(`.${rule}`));
  };
}

export function idleTabCandidates(s: BrowserState, inactiveForMs: number) {
  const inUse = shownTabIds(s);
  const keepActive = keptActive(s);
  const { displayRequests, pipOpen, sessions, tabShares } = useMedia.getState();
  for (const group of Object.values(s.groups)) if (groupKeptOpen(group.id)) group.tabIds.forEach((id) => inUse.add(id));
  for (const [id, share] of Object.entries(tabShares)) {
    inUse.add(id);
    inUse.add(share.capturedTabId);
  }
  const tabs = Object.values(s.tabs);
  const splitMembers = new Map<string, string[]>();
  for (const split of Object.values(s.splits)) {
    const panes = splitTabIds(split);
    for (const id of panes) splitMembers.set(id, panes);
  }
  const shared = new Map<string, string[]>();
  for (const tab of tabs) {
    const { id } = tab;
    const page = pageOf(id);
    if (isTopApp(tab) || keepActive(tab.url) || keepActive(tab.pinnedUrl) || s.live[id]?.isLoading || s.live[id]?.playingAudio ||
      page.mediaAccess || page.fullscreen || pipOpen[id] || displayRequests[id] || sessions[id]?.playbackState === "playing") inUse.add(id);
    if (sharedListTab(s, tab)) {
      const key = familyKeyOf(tab);
      const copies = shared.get(key) ?? [];
      copies.push(id);
      shared.set(key, copies);
    }
  }
  return tabs.flatMap((tab) => {
    if (!s.windows[tab.windowId] || inUse.has(tab.id)) return [];
    if (inPinnedContainer(s, tab.id) && !hasPage(tab)) return [];
    const panes = splitMembers.get(tab.id) ?? [tab.id];
    const linked = panes.flatMap((id) => {
      const pane = s.tabs[id];
      return pane && sharedListTab(s, pane) ? (shared.get(familyKeyOf(pane)) ?? [id]) : [id];
    });
    const members = withSharedFamily(s, [...new Set(linked)]).filter((id) => s.tabs[id]);
    if (members.some((id) => inUse.has(id))) return [];
    const due = Math.max(...members.map((id) => lastUseInWindow(s.tabs[id]!))) + inactiveForMs;
    return [{ tab, members, due }];
  });
}

const overdue = (s: BrowserState, now: number) => {
  const minutes = s.settings.cleanUpInactiveTabsAfterMinutes;
  return minutes === null ? [] : idleTabCandidates(s, minutes * 60_000).filter(({ due }) => due <= now);
};

export async function closeIdleTabs(now = Date.now()): Promise<void> {
  const candidates = overdue(useBrowser.getState(), now);
  if (!candidates.length) return;
  const checked = await Promise.all(candidates.map(async ({ tab }) => {
    if (!wantsPage(tab)) return { tab, view: undefined };
    const view = webviews.get(tab.id);
    if (!view) return null;
    const unsaved = await readUnsavedWork(view).catch(() => null);
    return unsaved === false ? { tab, view } : null;
  }));

  const s = useBrowser.getState();
  // A page can navigate, move or become active while its form check is in flight.
  const safe = new Set(checked.flatMap((result) => {
    if (!result) return [];
    const { tab, view } = result;
    return s.tabs[tab.id] === tab && webviews.get(tab.id) === view ? [tab.id] : [];
  }));
  const ids = overdue(s, now).filter(({ tab, members }) => safe.has(tab.id) && members.every((id) =>
    safe.has(id) || (!hasPage(s.tabs[id]!) && inPinnedContainer(s, id)),
  )).map(({ tab }) => tab.id);
  if (ids.length) s.cleanUpIdleTabs(ids);
}
