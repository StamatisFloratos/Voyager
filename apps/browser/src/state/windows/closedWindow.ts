import type { BrowserState } from "../browser/store";
import { inPinnedContainer, pinKeyOf, snapshotTab } from "../browser/model";
import { closedWindowEntry } from "../pins/closedTabs";
import { pendingRestore } from "../tabs/adoptIds";
import { hasLoadedPage } from "../tabs/pageSession";
import { mapSlotIds, splitTabIds } from "../splits/splits";
import type { BrowserWindow, ClosedWindow, Tab } from "../browser/types";

export function closedWindowGroups(groups: BrowserState["groups"], windowId: string, tabIds: string[]): ClosedWindow["groups"] {
  return Object.values(groups).flatMap(({ tabIds: members, windowId: owner, shownTabIds: _, ...group }) => {
    if (owner !== windowId || group.pinned) return [];
    const tabIndexes = members.map((id) => tabIds.indexOf(id)).filter((index) => index >= 0);
    return tabIndexes.length ? [{ ...group, tabIndexes }] : [];
  });
}

export function closedWindowOf(s: BrowserState, w: BrowserWindow, tabs: Tab[], keepsLastWindow: boolean): ClosedWindow {
  const tabIds = tabs.map((t) => t.id);
  const active = new Set(Object.values(w.activeTabIds));
  const entry = closedWindowEntry(
    w,
    tabs.map((t) => ({ ...snapshotTab(t), active: active.has(t.id), ...(hasLoadedPage(t) ? { tabId: t.id } : pendingRestore(t) ? { tabId: pendingRestore(t) } : {}) })),
    closedWindowGroups(s.groups, w.id, tabIds),
    Date.now(),
  );
  const splits = Object.values(s.splits)
    .filter((v) => v.windowId === w.id && splitTabIds(v).every((t) => tabIds.includes(t)))
    .map((v) => ({ orientation: v.orientation, slots: mapSlotIds(v.slots, (t) => String(tabIds.indexOf(t))) }));
  const shown = w.activeTabIds[w.profileId];
  const activePin = keepsLastWindow && shown && s.tabs[shown] && inPinnedContainer(s, shown) ? pinKeyOf(s.tabs[shown]!) : undefined;
  return {
    ...entry,
    ...(splits.length ? { splits } : {}),
    ...(keepsLastWindow ? { lastWindow: true as const } : {}),
    ...(activePin ? { activePin } : {}),
  };
}

export function withoutLastWindowMarks(list: ClosedWindow[]): ClosedWindow[] {
  if (!list.some((c) => c.lastWindow)) return list;
  return list.flatMap(({ lastWindow, activePin: _, ...rest }) => (!lastWindow ? [rest] : rest.tabs.length ? [rest] : []));
}
