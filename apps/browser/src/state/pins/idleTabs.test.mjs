import assert from "node:assert/strict";
import { test } from "node:test";
import { webviews } from "../../platform/webviews.ts";
import { activeTabId, viewTabIds } from "../browser/model.ts";
import { useBrowser } from "../browser/store.ts";
import { setPictureInPictureState, useMedia } from "../media/media.ts";
import { patchPage, usePages } from "../tabs/pageState.ts";
import { hasPage } from "../tabs/pageSession.ts";
import { closeIdleTabs } from "./idleTabs.ts";

const TWELVE_HOURS = 12 * 60 * 60 * 1000;
const S = () => useBrowser.getState();
const loaded = (id) => !!S().tabs[id] && hasPage(S().tabs[id]);
const clean = async () => false;

function setup(t) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  S().hydrate({});
  S().updateSettings({ cleanUpInactiveTabsAfterMinutes: 720 });
  t.after(() => {
    webviews.clear();
    useMedia.setState(useMedia.getInitialState());
    usePages.setState(usePages.getInitialState());
  });
  const windowId = S().createWindow({ url: "https://current.example/" });
  return { windowId, current: activeTabId(S(), windowId), now: Date.now() };
}

function openPage(windowId, name, pin) {
  const id = S().newTab(windowId, { url: `https://${name}.example/` });
  if (pin) S().pinTabs([id], true, pin === "row");
  webviews.set(id, { evaluate: clean });
  assert.ok(loaded(id), "the page is open before the idle check");
  return id;
}

function lastUsed(ids, time) {
  for (const id of ids) S().updateTab(id, { lastActiveAt: time });
}

test("ordinary tabs close at 12 hours and can be restored, while Top Apps stay open", async (t) => {
  const { windowId, current, now } = setup(t);
  const tab = openPage(windowId, "regular");
  const tile = openPage(windowId, "app", "tile");
  S().activate(current);
  lastUsed([tab, tile, current], now - TWELVE_HOURS);

  await closeIdleTabs(now - 1);
  assert.ok(loaded(tab), "one millisecond short of twelve hours");

  S().updateSettings({ cleanUpInactiveTabsAfterMinutes: null });
  await closeIdleTabs(now);
  assert.ok(loaded(tab), "turning off cleanup keeps the idle tab open");

  S().updateSettings({ cleanUpInactiveTabsAfterMinutes: 720 });
  await closeIdleTabs(now);
  assert.equal(S().tabs[tab], undefined);
  assert.ok(loaded(tile) && loaded(current));
  assert.equal(S().tabs[tile].pin.as, "tile");
  const entry = S().cleanedTabs.at(-1);
  assert.equal(entry.tab.url, "https://regular.example/");

  S().restoreCleaned(entry.id, windowId);
  const restored = activeTabId(S(), windowId);
  assert.equal(S().tabs[restored].url, "https://regular.example/");
});

test("idle pinned rows and pinned group members keep their sidebar positions after unloading", async (t) => {
  const { windowId, current, now } = setup(t);
  const row = openPage(windowId, "pinned-row", "row");
  const first = openPage(windowId, "first");
  const second = openPage(windowId, "second");
  const group = S().groupTabs([first, second], { name: "Reference", pinned: true });
  S().updateGroup(group, { collapsed: true });
  S().activate(current);
  lastUsed([row, first, second], now - TWELVE_HOURS);
  const order = [...S().windows[windowId].tabIds];

  await closeIdleTabs(now);

  for (const id of [row, first, second]) assert.equal(S().tabs[id].page.kind, "asleep");
  assert.equal(S().tabs[row].pin.as, "row");
  assert.deepEqual(S().windows[windowId].tabIds, order);
  assert.equal(S().groups[group].collapsed, true);
  assert.deepEqual(S().groups[group].tabIds, [first, second]);
  assert.equal(S().cleanedTabs.length, 0);

  S().activate(first);
  assert.ok(loaded(first), "selecting a retained member reopens its page");
});

test("restoring all members of a cleaned group recovers its order, nesting and collapsed state", async (t) => {
  const { windowId, current, now } = setup(t);
  const first = openPage(windowId, "first");
  const second = openPage(windowId, "second");
  const third = openPage(windowId, "third");
  const outer = S().groupTabs([first, second, third], { name: "Reference", pinned: false });
  const inner = S().groupTabs([second, third], { name: "Projects" });
  S().updateGroup(outer, { collapsed: true });
  S().updateGroup(inner, { collapsed: true });
  assert.equal(S().groups[inner].parentId, outer);
  S().activate(current);
  lastUsed([first, second, third], now - TWELVE_HOURS);

  await closeIdleTabs(now);

  for (const id of [first, second, third]) assert.equal(S().tabs[id], undefined);
  assert.equal(S().groups[outer], undefined);
  assert.equal(S().groups[inner], undefined);
  assert.equal(S().cleanedTabs.length, 3);

  S().restoreCleaned(undefined, windowId);
  const groups = Object.values(S().groups);
  const reference = groups.find((g) => g.name === "Reference");
  const projects = groups.find((g) => g.name === "Projects");
  assert.equal(projects.parentId, reference.id);
  assert.equal(reference.collapsed, true);
  assert.equal(projects.collapsed, true);
  assert.deepEqual(reference.tabIds.map((id) => new URL(S().tabs[id].url).hostname), ["first.example", "second.example", "third.example"]);
  assert.deepEqual(projects.tabIds.map((id) => new URL(S().tabs[id].url).hostname), ["second.example", "third.example"]);
});

test("idle tabs with unsaved edits, unknown page state, media or a shown split stay open", async (t) => {
  const { windowId, current, now } = setup(t);
  const edited = openPage(windowId, "edited");
  const unknown = openPage(windowId, "unknown");
  const rejected = openPage(windowId, "rejected");
  const audible = openPage(windowId, "audible");
  const capture = openPage(windowId, "capture");
  const pip = openPage(windowId, "pip");
  const partner = openPage(windowId, "partner");
  const kept = openPage(windowId, "keep");
  const idle = openPage(windowId, "idle");
  webviews.set(edited, { evaluate: async () => true });
  webviews.set(unknown, { evaluate: async () => null });
  webviews.set(rejected, { evaluate: async () => { throw new Error("Page gone"); } });
  S().updateLive(audible, { playingAudio: true });
  patchPage(capture, { mediaAccess: { camera: false, microphone: true, screen: false } });
  setPictureInPictureState(pip, { kind: "video", active: true });
  S().updateSettings({ keepActiveSites: ["[*.]keep.example/editor"] });
  assert.ok(S().createSplit([current, partner]));
  S().activate(current);
  const protectedIds = [current, edited, unknown, rejected, audible, capture, pip, partner, kept];
  lastUsed([...protectedIds, idle], now - TWELVE_HOURS);

  await closeIdleTabs(now);

  for (const id of protectedIds) assert.ok(loaded(id), S().tabs[id]?.url ?? id);
  assert.equal(S().tabs[idle], undefined, "an eligible tab in the same window still closes");
});

test("a shown shared pinned page stays open in both windows, then unloads without removing either row", async (t) => {
  const { windowId, current, now } = setup(t);
  const shared = openPage(windowId, "shared", "row");
  const other = S().createWindow({ url: "https://another.example/" });
  const otherCurrent = activeTabId(S(), other);
  const copy = viewTabIds(S(), other).find((id) => S().tabs[id].pinnedUrl === "https://shared.example/");
  assert.ok(copy && copy !== shared);
  S().activate(current);
  S().activate(copy);
  lastUsed([shared, copy], now - TWELVE_HOURS);

  await closeIdleTabs(now);

  assert.ok([shared, copy].some(loaded), "the selected shared page stays live");
  S().activate(otherCurrent);
  lastUsed([shared, copy], now - TWELVE_HOURS);
  await closeIdleTabs(now);
  for (const id of [shared, copy]) {
    assert.equal(S().tabs[id].pin.as, "row");
    assert.equal(S().tabs[id].page.kind, "asleep");
  }
});

test("using a tab while its page check is pending resets the idle deadline", async (t) => {
  const { windowId, current, now } = setup(t);
  const tab = openPage(windowId, "reopened");
  S().activate(current);
  lastUsed([tab], now - TWELVE_HOURS);
  let checked = false;
  webviews.set(tab, {
    evaluate: async () => {
      checked = true;
      await Promise.resolve();
      S().activate(tab);
      S().activate(current);
      return false;
    },
  });

  await closeIdleTabs(now);

  assert.ok(checked, "the initially idle page was evaluated");
  assert.ok(loaded(tab), "the now-recent page survives the in-flight check");
  assert.equal(activeTabId(S(), windowId), current);
  assert.equal(S().cleanedTabs.length, 0);
});
