import { hostOf } from "@voyager/core";
import { webviews } from "../../platform/webviews";
import { useBrowser, type BrowserState } from "../browser/store";
import { useMedia } from "../media/media";
import { isRegularWindow } from "../windows/small";
import { splitOf } from "../splits/splits";
import { hasPage } from "../tabs/pageSession";
import { pageOf } from "../tabs/pageState";
import { shownTabIds } from "../tabs/shownTabs";
import { wantsPage } from "../tabs/tabPages";
import { readUnsavedWork } from "../tabs/unsavedWork";
import { withSharedFamily } from "./pinShare";
import { CLEAN_UP_AFTER_MS, lastUseInWindow } from "./tabCleanup";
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

function idleApps(s: BrowserState, now: number) {
  const inUse = shownTabIds(s);
  const keepActive = keptActive(s);
  const { displayRequests, pipOpen, sessions, tabShares } = useMedia.getState();
  for (const [id, share] of Object.entries(tabShares)) {
    inUse.add(id);
    inUse.add(share.capturedTabId);
  }
  const idle = (id: string) => {
    const tab = s.tabs[id];
    const page = pageOf(id);
    return !!tab && now - lastUseInWindow(tab) >= CLEAN_UP_AFTER_MS && !inUse.has(id) && !splitOf(s, id) &&
      !s.live[id]?.isLoading && !s.live[id]?.playingAudio && !page.mediaAccess && !page.fullscreen &&
      !pipOpen[id] && !displayRequests[id] && sessions[id]?.playbackState !== "playing";
  };
  return Object.values(s.tabs).filter((tab) =>
    isTopApp(tab) && hasPage(tab) && isRegularWindow(s.windows[tab.windowId]) && !keepActive(tab.url) &&
      !keepActive(tab.pinnedUrl) && withSharedFamily(s, [tab.id]).every(idle),
  );
}

export async function closeIdleTopApps(now = Date.now()): Promise<void> {
  const candidates = idleApps(useBrowser.getState(), now);
  if (!candidates.length) return;

  const checked = await Promise.all(candidates.map(async (tab) => {
    if (!wantsPage(tab)) return { tab, view: undefined };
    const view = webviews.get(tab.id);
    if (!view) return null;
    const unsaved = await readUnsavedWork(view).catch(() => null);
    return unsaved === false ? { tab, view } : null;
  }));

  const s = useBrowser.getState();
  const stillIdle = new Set(idleApps(s, now).map((tab) => tab.id));
  // A page can navigate, move or become active while its form check is in flight.
  const ids = checked.flatMap((result) => {
    if (!result) return [];
    const { tab, view } = result;
    return s.tabs[tab.id] === tab && stillIdle.has(tab.id) && webviews.get(tab.id) === view ? [tab.id] : [];
  });
  if (ids.length) s.closeTabs(ids);
}
