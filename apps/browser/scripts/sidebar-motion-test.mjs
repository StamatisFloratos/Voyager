import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { launch, reporter, session } from "../../../scripts/lib/instance.mjs";

const [appPath, ...args] = process.argv.slice(2);
const usage = "Usage: node sidebar-motion-test.mjs <Debug Voyager.app> [--screenshots DIR]";
if (!appPath || appPath.startsWith("-")) {
  console.error(usage);
  process.exit(appPath === "--help" ? 0 : 2);
}
const screenshotOption = args[0] === "--screenshots" ? args[1] : args[0]?.match(/^--screenshots=(.+)$/)?.[1];
if (args.length && (!screenshotOption || args.length !== (args[0] === "--screenshots" ? 2 : 1))) {
  console.error(usage);
  process.exit(2);
}

const scratch = mkdtempSync(join(tmpdir(), "ac-sidebar-motion-"));
const data = join(scratch, "data");
const shots = screenshotOption ? resolve(screenshotOption) : scratch;
mkdirSync(shots, { recursive: true });
const rep = reporter(join(scratch, "sidebar-motion-test.log"), { name: "sidebar-motion-test" });

const server = createServer((request, response) => {
  const title = /^\/([abcdxy])$/.exec(request.url)?.[1].toUpperCase() ?? "Sidebar Motion";
  response.writeHead(200, { "content-type": "text/html" });
  response.end(`<!doctype html><title>${title}</title>`);
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${server.address().port}`;
let app;

const helpers = `
  const s = () => ac.store.getState();
  const settle = (ms) => new Promise((done) => setTimeout(done, ms));
  const order = () => s().windows.w1.tabIds;
  const open = (name, index) => s().newTab("w1", { url: ${JSON.stringify(origin)} + "/" + name, index, background: true, gated: true });
  const measure = (id) => ac.sidebarRows.measureRow("w1", id);
  const motion = () => globalThis.sidebarMotion.w1;
  const state = () => ({
    order: order(),
    clipped: [...motion().clipped],
    slides: Object.fromEntries([...motion().slides].map(([key, slide]) => [key, { from: slide.from, landed: slide.landed }])),
  });
`;
const run = (body) => app.eval(`${helpers}\n${body}`);

function checkResult(result, order, moving, pitch) {
  assert.deepEqual(result.mid.order, order);
  for (const id of moving) {
    const key = `t:${id}`;
    const slide = result.mid.slides[key];
    assert.ok(slide?.from < 0 && !slide.landed, `${id} should be sliding down into place`);
    assert.ok(result.mid.clipped.includes(key), `${id} should stay clipped while it can overlap an inserted tab`);
  }
  assert.deepEqual(result.after.order, order);
  assert.deepEqual(result.after.clipped, [], "clips should clear when the animation settles");
  for (let i = 1; i < result.rows.length; i++) {
    assert.ok(result.rows[i - 1] && result.rows[i], "rows should be mounted at rest");
    assert.ok(Math.abs(result.rows[i].y - result.rows[i - 1].y - pitch) < 1, "settled rows should keep their original pitch");
  }
  assert.ok(result.midSaved && result.afterSaved, "window snapshots should be saved");
}

async function exercise(name, change, verify) {
  await rep.check(name, async () => {
    const stem = name.split(" ")[0];
    const result = await run(`
      return (() => { ${change} })().then((inserted) => {
        const mid = state();
        return ac.shell.devSnapshotWindow("w1", ${JSON.stringify(join(shots, `${stem}-mid.png`))}).then((midSaved) =>
          settle(1600).then(() => {
            const after = state();
            return Promise.all([
              Promise.all(after.order.map(measure)),
              ac.shell.devSnapshotWindow("w1", ${JSON.stringify(join(shots, `${stem}-after.png`))}),
            ]).then(([rows, afterSaved]) => ({ inserted, mid, after, rows, midSaved, afterSaved }));
          })
        );
      });
    `);
    rep.log(result);
    verify(result);
  });
}

try {
  const tabs = ["a", "b", "c", "d"].map((id) => ({ id, url: `${origin}/${id}`, title: id.toUpperCase(), lastActiveAt: Date.now() }));
  app = await launch(appPath, {
    data, onboarded: true, session: session({ tabs }),
    ready: { timeout: 120_000, test: "return !!globalThis.sidebarMotion?.w1 && ac.sidebarRows.rowIds('w1').length === 4;" },
  });
  const baseline = await run(`
    globalThis.sidebarMotionScale = 8;
    s().updateSettings({ sidebarWidth: 280 });
    return settle(250).then(() => Promise.all([measure("b"), measure("c")]))
      .then(([b, c]) => b && c ? { pitch: c.y - b.y, width: b.width } : null);
  `);
  const pitch = baseline?.pitch;
  assert.ok(pitch > 0, "fixture rows should be vertically separated");

  await exercise("Interrupted insertion retains the existing clip", `
    const inserted = open("x", 1);
    return settle(120).then(() => {
      if (!motion().clipped.has("t:b")) throw new Error("the first insertion did not clip B");
      s().closeTab("d");
      return settle(100);
    }).then(() => inserted);
  `, (result) => checkResult(result, ["a", result.inserted, "b", "c"], ["b"], pitch));

  await run(`
    s().closeTabs(order().filter((id) => !["a", "b", "c"].includes(id)));
    return settle(1600);
  `);

  await exercise("Adjacent insertions clip each overlapping row", `
    const inserted = [];
    ac.reactNative.unstable_batchedUpdates(() => {
      inserted.push(open("x", 1), open("y", 2));
    });
    return settle(220).then(() => inserted);
  `, (result) => checkResult(result, ["a", ...result.inserted, "b", "c"], ["b", "c"], pitch));

  const d = await run(`
    s().closeTabs(order().filter((id) => !["a", "b", "c"].includes(id)));
    s().updateSettings({ sidebarWidth: 220, appearance: "light" });
    const d = open("d", 3);
    return settle(1600).then(() => d);
  `);

  await exercise("Balanced tab changes clip an already sliding row at a narrower width", `
    const x = open("x", 1);
    return settle(120).then(() => {
      const c = motion().slides.get("t:c");
      if (!c || c.from >= 0 || c.landed || motion().clipped.has("t:c")) throw new Error("C did not begin an unclipped slide");
      let y;
      ac.reactNative.unstable_batchedUpdates(() => {
        s().closeTab("a");
        y = open("y", 2);
      });
      return settle(100).then(() => [x, y]);
    });
  `, (result) => {
    const [x, y] = result.inserted;
    checkResult(result, [x, "b", y, "c", d], ["c"], pitch);
    const upperKey = `t:${x}`;
    assert.ok(result.mid.slides[upperKey]?.from > 0 && !result.mid.slides[upperKey].landed, "X should be sliding up into place");
    assert.ok(result.mid.clipped.includes(upperKey), "X should stay clipped while it can overlap B below");
    assert.ok(result.rows[0].width < baseline.width, "narrower sidebar should lay out narrower rows");
  });

  await rep.check("Reduce Motion inserts rows without a slide", async () => {
    const result = await run(`
      const before = state().slides;
      ac.reactNative.DeviceEventEmitter.emit("reduceMotionChanged", true);
      const inserted = open("x", 1);
      return settle(120).then(() => Promise.all([
        measure(inserted), measure("b"),
        ac.shell.devSnapshotWindow("w1", ${JSON.stringify(join(shots, "Reduced-motion.png"))}),
      ])).then(([x, b, saved]) => ({ before, mid: state(), x, b, saved }));
    `);
    assert.deepEqual(result.mid.slides, result.before, "no slide should start");
    assert.deepEqual(result.mid.clipped, []);
    assert.ok(result.x && result.b && Math.abs(result.b.y - result.x.y - pitch) < 1, "rows should be in place on the first render");
    assert.ok(result.saved, "window snapshot should be saved");
  });
} finally {
  await app?.quit();
  server.close();
  rmSync(data, { recursive: true, force: true });
  rep.say(`Screenshots: ${shots}`);
}

process.exitCode = rep.summary() ? 0 : 1;
