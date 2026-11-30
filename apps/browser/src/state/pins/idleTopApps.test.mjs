import assert from "node:assert/strict";
import { test } from "node:test";
import { webviews } from "../../platform/webviews.ts";
import { activeTabId, viewTabIds } from "../browser/model.ts";
import { useBrowser } from "../browser/store.ts";
import { setPictureInPictureState, useMedia } from "../media/media.ts";
import { patchPage, usePages } from "../tabs/pageState.ts";
import { hasPage } from "../tabs/pageSession.ts";
import { closeIdleTopApps } from "./idleTopApps.ts";

const TWELVE_HOURS = 12 * 60 * 60 * 1000;
const S = () => useBrowser.getState();
const loaded = (id) => !!S().tabs[id] && hasPage(S().tabs[id]);
const clean = async () => false;

function setup(t) {
  S().hydrate({});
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

function lastUsed(id, time) {
  S().updateTab(id, { lastActiveAt: time });
}

test("a Top App closes at 12 hours, keeps its tile and records the page in Recently Closed", async (t) => {
  const { windowId, current, now } = setup(t);
  const app = openPage(windowId, "notes", "tile");
  const row = openPage(windowId, "pinned-row", "row");
  const regular = openPage(windowId, "regular");
  S().pinTabs([current], true);
  S().activate(current);
  S().updateTab(app, { url: "https://notes.example/project" });
  for (const id of [app, row, regular, current]) lastUsed(id, now - TWELVE_HOURS);

  await closeIdleTopApps(now - 1);
  assert.ok(loaded(app), "one millisecond short of twelve hours");

  await closeIdleTopApps(now);
  assert.equal(S().tabs[app].page.kind, "asleep");
  assert.equal(S().tabs[app].pin.as, "tile");
  assert.equal(S().tabs[app].pinnedUrl, "https://notes.example/");
  assert.equal(S().closedTabs.at(-1)?.tab.url, "https://notes.example/project");
  assert.ok(loaded(row) && loaded(regular) && loaded(current));

  S().activate(app);
  assert.ok(loaded(app), "the shortcut can open the app again");
  assert.equal(S().tabs[app].url, "https://notes.example/");
});

test("idle Top Apps with edits, unknown page state, media or a split stay open", async (t) => {
  const { windowId, current, now } = setup(t);
  const edited = openPage(windowId, "edited", "tile");
  const unknown = openPage(windowId, "unknown", "tile");
  const rejected = openPage(windowId, "rejected", "tile");
  const audible = openPage(windowId, "audible", "tile");
  const capture = openPage(windowId, "capture", "tile");
  const pip = openPage(windowId, "pip", "tile");
  const split = openPage(windowId, "split", "tile");
  const partner = openPage(windowId, "partner", "tile");
  const kept = openPage(windowId, "keep", "tile");
  const idle = openPage(windowId, "idle", "tile");
  webviews.set(edited, { evaluate: async () => true });
  webviews.set(unknown, { evaluate: async () => null });
  webviews.set(rejected, { evaluate: async () => { throw new Error("Page gone"); } });
  S().updateLive(audible, { playingAudio: true });
  patchPage(capture, { mediaAccess: { camera: false, microphone: true, screen: false } });
  setPictureInPictureState(pip, { kind: "video", active: true });
  S().updateSettings({ keepActiveSites: ["[*.]keep.example/editor"] });
  assert.ok(S().createSplit([split, partner]));
  S().activate(current);
  const protectedIds = [edited, unknown, rejected, audible, capture, pip, split, partner, kept];
  for (const id of [...protectedIds, idle]) lastUsed(id, now - TWELVE_HOURS);

  await closeIdleTopApps(now);
  for (const id of protectedIds) assert.ok(loaded(id), S().tabs[id].pinnedUrl);
  assert.equal(S().tabs[idle].page.kind, "asleep", "an eligible app in the same window still closes");
});

test("a shared Top App stays open while shown and keeps both profiles' tiles when idle", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { windowId, now } = setup(t);
  const owner = openPage(windowId, "shared", "tile");
  S().updateProfile("default", { shareTopApps: true });
  const work = S().createProfile({ name: "Work", shareWith: "default", shareTopApps: true });
  S().switchProfile(windowId, work);
  const findTile = (profileId) => viewTabIds(S(), windowId, profileId).find((id) => S().tabs[id].pinnedUrl === "https://shared.example/");
  const otherTile = findTile(work);
  assert.ok(otherTile && otherTile !== owner);
  S().activate(otherTile);
  assert.equal(activeTabId(S(), windowId), owner, "the same page follows the profile");
  lastUsed(owner, now - TWELVE_HOURS);
  lastUsed(otherTile, now - TWELVE_HOURS);
  await closeIdleTopApps(now);
  assert.ok(loaded(owner), "a visible shared app is in use");

  openPage(windowId, "work");
  await closeIdleTopApps(now + TWELVE_HOURS + 1);
  assert.ok(!loaded(owner), "the shared app's live page closed");
  assert.ok(findTile("default") && findTile(work), "both profiles keep their shortcuts");
  assert.equal(S().closedTabs.filter((entry) => entry.tab.url === "https://shared.example/").length, 1);
});

test("using a Top App while its page check is pending resets the idle deadline", async (t) => {
  const { windowId, current, now } = setup(t);
  const app = openPage(windowId, "reopened", "tile");
  S().activate(current);
  lastUsed(app, now - TWELVE_HOURS);
  let checked = false;
  webviews.set(app, {
    evaluate: async () => {
      checked = true;
      await Promise.resolve();
      S().activate(app);
      S().activate(current);
      return false;
    },
  });

  await closeIdleTopApps(now);
  assert.ok(checked, "the initially idle page was evaluated");
  assert.ok(loaded(app), "the now-recent page survives the in-flight check");
  assert.equal(activeTabId(S(), windowId), current);
  assert.equal(S().closedTabs.length, 0);
});
