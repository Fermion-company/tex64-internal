"use strict";

// What the host lets Live hold goes by the memory free at the moment, not by
// the memory the machine has: the ceiling of checkpoints an engine is started
// with, the text sent whole to the engine, the paper held on its way to the
// viewer.

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { firstPaper, awaitFinishedPaper, OpeningPaper, textLimit, paperLimit } = require("../electron/services/tdom-opening-paper.cjs");
const { TdomEngineService, checkpointCeilingFor } = require("../electron/services/tdom-engine.cjs");
const { LivePreviewPageLimit } = require("../electron/services/live-preview-page-limit.cjs");

const GIB = 2 ** 30, MIB = 2 ** 20;
const digest = bytes => crypto.createHash("sha256").update(bytes).digest("hex");

test("the ceiling of checkpoints follows the memory that is free, between what every machine has had and the most", () => {
  // a quarter of what is free, at 150 MB a checkpoint
  assert.equal(checkpointCeilingFor(7.2 * GIB), "12");
  assert.equal(checkpointCeilingFor(10 * GIB), "17");
  assert.equal(checkpointCeilingFor(14.4 * GIB), "24");
  // little free: never under the 8 every machine has had
  for (const free of [0, 0.3 * GIB, 2.5 * GIB, 4.8 * GIB]) assert.equal(checkpointCeilingFor(free), "8", String(free));
  // much free: never over the most a machine was given
  for (const free of [28.8 * GIB, 64 * GIB, 512 * GIB]) assert.equal(checkpointCeilingFor(free), "48", String(free));
  // more free is never fewer
  let last = 0;
  for (let free = 0; free <= 40 * GIB; free += GIB / 4) {
    const ceiling = Number(checkpointCeilingFor(free));
    assert.ok(ceiling >= last, `${free}: ${ceiling} after ${last}`);
    last = ceiling;
  }
  // with no reading at all it is the least
  for (const unknown of [null, undefined, NaN, -1, "much", Infinity]) assert.equal(checkpointCeilingFor(unknown), "8", String(unknown));
});

test("no limit of Live's is read from the memory the machine has", () => {
  for (const file of ["tdom-engine.cjs", "tdom-opening-paper.cjs"]) {
    const source = fs.readFileSync(path.join(__dirname, "../electron/services", file), "utf8");
    assert.doesNotMatch(source, /totalmem/, file);
  }
});

// An engine that comes up at once: what it was started with.
function started(t, available, more = {}) {
  const spawned = [];
  const servers = [];
  const service = new TdomEngineService({
    engineDir: "/tmp/tex64-tdom-memory-fixture", existsSync: () => true, port: 0,
    fileAccess: { ensureAccess: async () => true, probeIfAllowed: () => true }, pollIntervalMs: 1, startTimeoutMs: 2000,
    pageLimit: new LivePreviewPageLimit({ available }),
    spawnImpl: (_command, _args, options) => {
      spawned.push(options.env);
      const server = http.createServer((req, res) => { req.resume(); res.setHeader("Content-Type", "application/json"); res.end("{}"); });
      servers.push(server);
      server.listen(Number(options.env.PORT), "127.0.0.1");
      return Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(), stderr: new EventEmitter(), exitCode: null, killed: false,
        kill() { this.killed = true; },
      });
    },
    ...more,
  });
  t.after(async () => { service.stop(); await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve)))); });
  return { service, spawned };
}

test("an engine is started with the ceiling of the memory free at that moment", async t => {
  const saved = process.env.TDOM_MAX_CHECKPOINTS;
  delete process.env.TDOM_MAX_CHECKPOINTS;
  t.after(() => { if (saved === undefined) delete process.env.TDOM_MAX_CHECKPOINTS; else process.env.TDOM_MAX_CHECKPOINTS = saved; });

  let free = 14.4 * GIB, readings = 0;
  const { service, spawned } = started(t, async () => { readings++; return free; });
  assert.equal((await service.start()).ok, true);
  assert.equal(spawned.at(-1).TDOM_MAX_CHECKPOINTS, "24");
  assert.ok(readings >= 1, "the memory was read");

  // started again when less is free: fewer
  service.stop();
  free = 2 * GIB;
  service.pageLimit.reading = null; // (a reading is kept for three seconds)
  assert.equal((await service.start()).ok, true);
  assert.equal(spawned.length, 2);
  assert.equal(spawned.at(-1).TDOM_MAX_CHECKPOINTS, "8");

  // a reading that fails: the least, whatever was read before (an engine
  // keeps its ceiling for as long as it runs: an old reading is not its measure)
  service.stop();
  free = 10 * GIB;
  service.pageLimit.reading = null;
  assert.equal((await service.start()).ok, true);
  assert.equal(spawned.at(-1).TDOM_MAX_CHECKPOINTS, "17");
  service.stop();
  service.pageLimit.available = async () => { throw new Error("no reading"); };
  service.pageLimit.reading = null;
  assert.equal((await service.start()).ok, true);
  assert.equal(spawned.length, 4);
  assert.equal(spawned.at(-1).TDOM_MAX_CHECKPOINTS, "8");

  // none there has ever been: the least, and the engine starts all the same
  const failing = started(t, async () => { throw new Error("no reading"); });
  assert.equal((await failing.service.start()).ok, true);
  assert.equal(failing.spawned.at(-1).TDOM_MAX_CHECKPOINTS, "8");
  const silent = started(t, async () => null);
  assert.equal((await silent.service.start()).ok, true);
  assert.equal(silent.spawned.at(-1).TDOM_MAX_CHECKPOINTS, "8");

  // a ceiling named by hand is kept, and nothing is read for it
  process.env.TDOM_MAX_CHECKPOINTS = "5";
  let asked = 0;
  const named = started(t, async () => { asked++; return 64 * GIB; });
  assert.equal((await named.service.start()).ok, true);
  assert.equal(named.spawned.at(-1).TDOM_MAX_CHECKPOINTS, "5");
  assert.equal(asked, 0);
});

test("an engine stopped while the memory is read is not started", async t => {
  const saved = process.env.TDOM_MAX_CHECKPOINTS;
  delete process.env.TDOM_MAX_CHECKPOINTS;
  t.after(() => { if (saved === undefined) delete process.env.TDOM_MAX_CHECKPOINTS; else process.env.TDOM_MAX_CHECKPOINTS = saved; });
  let asked = false, answer;
  const { service, spawned } = started(t, () => new Promise(resolve => { asked = true; answer = resolve; }));
  const pending = service.start();
  for (let i = 0; !asked; i++) {
    assert.ok(i < 400, "the memory is read before the engine is started");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  service.stop();
  answer(64 * GIB);
  await assert.rejects(pending, { code: "TDOM_CANCELLED" });
  assert.equal(spawned.length, 0);
  assert.equal(service.state, "stopped");
});

test("what only wants the engine's PATH reads no memory", () => {
  const saved = process.env.TDOM_MAX_CHECKPOINTS;
  delete process.env.TDOM_MAX_CHECKPOINTS;
  try {
    const service = new TdomEngineService({ engineDir: "/tmp/tex64-tdom-memory-fixture", existsSync: () => true,
      pageLimit: new LivePreviewPageLimit({ available: async () => { throw new Error("not asked"); } }) });
    const env = service.buildSpawnEnv();
    assert.equal(typeof env.PATH, "string");
    assert.equal(env.TDOM_MAX_CHECKPOINTS, "8");
    assert.equal(service.buildSpawnEnv(7.2 * GIB).TDOM_MAX_CHECKPOINTS, "12");
  } finally {
    if (saved === undefined) delete process.env.TDOM_MAX_CHECKPOINTS; else process.env.TDOM_MAX_CHECKPOINTS = saved;
  }
});

test("a text and a paper may take a share of what is free, whatever the machine has", () => {
  assert.equal(textLimit(8 * GIB), 8 * MIB);
  assert.equal(textLimit(GIB), MIB);
  assert.equal(paperLimit(8 * GIB), 256 * MIB);
  assert.equal(paperLimit(GIB), 32 * MIB);
  assert.equal(textLimit(0), 0);
  assert.equal(paperLimit(0), 0);
  // with no reading at all, 1 GB is taken to be free: a paper of a few MB is not refused
  for (const unknown of [null, undefined, NaN, -1, "much", Infinity]) {
    assert.equal(textLimit(unknown), MIB, String(unknown));
    assert.equal(paperLimit(unknown), 32 * MIB, String(unknown));
  }
});

function project(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "memory-limits-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, "main.tex");
  fs.writeFileSync(root, "\\documentclass{article}");
  return { base, root, pdf: path.join(base, "main.pdf") };
}

test("the first paper is taken when the memory free has room for it", async t => {
  const f = project(t);
  const bytes = Buffer.alloc(3 * MIB, 1);
  fs.writeFileSync(f.pdf, bytes);
  // 3 MB is a 32nd of 96 MB
  assert.equal((await firstPaper(null, f.root, { free: 96 * MIB })).shown, digest(bytes));
  assert.equal((await firstPaper(null, f.root, { free: 8 * GIB })).shown, digest(bytes));
  assert.deepEqual(await firstPaper(null, f.root, { free: 95 * MIB }), { kept: null, shown: null });
  assert.deepEqual(await firstPaper(null, f.root, { free: 0 }), { kept: null, shown: null });
  // no reading at all: as with 1 GB free
  assert.equal((await firstPaper(null, f.root)).shown, digest(bytes));
  assert.equal((await firstPaper(null, f.root, { free: null })).shown, digest(bytes));
});

test("the service reads the memory for the first paper when it is asked for", async t => {
  const f = project(t);
  const bytes = Buffer.alloc(3 * MIB, 2);
  fs.writeFileSync(f.pdf, bytes);
  let free = 8 * GIB;
  const service = new TdomEngineService({ pageLimit: new LivePreviewPageLimit({ available: async () => free, countPages: async () => 3 }) });
  assert.equal((await service.firstPaper(f.root)).shown, digest(bytes));
  free = 64 * MIB;
  service.pageLimit.reading = null; // (a reading is kept for three seconds)
  assert.equal((await service.firstPaper(f.root)).shown, null, "no room for it now");
  // a reading that fails: the last one that did not
  service.pageLimit.available = async () => { throw new Error("no reading"); };
  service.pageLimit.reading = null;
  assert.equal(await service.availableMemory(), 64 * MIB);
  // a page limit that gives no reading (another one handed to the service): the paper is not refused for it
  const bare = new TdomEngineService({ pageLimit: { exceeds: async () => false, paperPages: async () => null } });
  assert.equal(await bare.availableMemory(), null);
  assert.equal((await bare.firstPaper(f.root)).shown, digest(bytes));
});

test("the paper the engine finishes is asked for by the memory that was free when the open was", async t => {
  const asked = [];
  const pdf = Buffer.from("%PDF finished");
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://engine");
    asked.push(Number(url.searchParams.get("max")));
    res.writeHead(200, { "X-Tdom-Opening": url.searchParams.get("opening"), "Content-Length": pdf.length });
    res.end(pdf);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  // The paper shown, or null once the engine has been asked and nothing was shown.
  const shown = async (free) => {
    const before = asked.length;
    let paper = null;
    const stop = awaitFinishedPaper(url, "open-1", bytes => { paper = bytes; }, 5, free);
    for (let i = 0; !paper && (asked.length === before || i < 40); i++) {
      assert.ok(i < 800, "the engine is asked");
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    stop();
    return paper;
  };
  // (a promise of the reading, as the host hands it over)
  assert.deepEqual(await shown(Promise.resolve(GIB)), pdf);
  assert.equal(asked.at(-1), 32 * MIB);
  assert.deepEqual(await shown(64 * GIB), pdf);
  assert.equal(asked.at(-1), 2 * GIB);
  // no room for a paper of 13 bytes in 12 * 32 bytes free
  assert.equal(await shown(12 * 32), null);
  assert.equal(asked.at(-1), 12);
  // a reading that failed is none at all
  assert.deepEqual(await shown(Promise.reject(new Error("no reading"))), pdf);
  assert.equal(asked.at(-1), 32 * MIB);
});

// The open of a document through the service: the engine is up, it answers
// /open when `release` is called and has no paper finished.
async function opening(t, available) {
  const f = project(t);
  const asked = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", chunk => { raw += chunk; });
    req.on("end", async () => {
      const url = new URL(req.url, "http://engine");
      if (url.pathname === "/canonical.pdf") {
        asked.push(url.searchParams);
        res.writeHead(404);
        return res.end();
      }
      if (url.pathname === "/open") await gate;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(url.pathname === "/open" ? { editStream: "stream-1", report: { srcRev: 1 }, canonicalBuild: null } : { ready: false }));
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const service = new TdomEngineService({
    workDir: path.join(f.base, "work"), pageLimit: new LivePreviewPageLimit({ available, countPages: async () => 10 }),
    loadBuildCache: async () => ({ hit: false }), pageWatchIntervalMs: 0,
  });
  // (the engine is up, as after startProcess)
  Object.assign(service, { state: "ready", proc: { exitCode: null, killed: false, kill() {} }, port: server.address().port,
    openingPreview: true, finishedPapers: true });
  service.start = async () => {};
  service.loadPersistedCanonicalBuild = async () => null;
  t.after(() => { release(); server.close(); service.stop?.(); });
  const push = (more = {}) => service.push({ workspaceRoot: f.base, rootFile: "main.tex", activePath: "main.tex", buffers: [], sync: 7, ...more }, () => {});
  const until = async (done, what) => {
    for (let i = 0; !done(); i++) {
      assert.ok(i < 800, what);
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };
  return { ...f, service, asked, push, release, until };
}

test("an open goes by the memory that is free when it is asked for", async t => {
  let free = 3 * GIB;
  const o = await opening(t, async () => free);
  const pushed = o.push({ noPaper: true });
  await o.until(() => o.asked.length >= 1, "the engine is asked for the paper it finishes");
  assert.equal(Number(o.asked[0].get("max")), paperLimit(3 * GIB), "a paper of the size the memory free takes");
  assert.equal(o.service.openingPaper?.free, 3 * GIB, "and the text of the open by the same reading");
  o.release();
  assert.equal((await pushed).ok, true);
  assert.equal(o.service.lastAvailable, 3 * GIB);
});

test("an open the memory cannot be read for goes by the last reading, and by 1 GB when there is none", async t => {
  const o = await opening(t, async () => { throw new Error("no reading"); });
  const pushed = o.push({ noPaper: true });
  await o.until(() => o.asked.length >= 1, "the engine is asked for the paper it finishes");
  assert.equal(Number(o.asked[0].get("max")), 32 * MIB);
  assert.equal(o.service.openingPaper?.free, null);
  o.release();
  assert.equal((await pushed).ok, true);

  // a paper made before the open has its own reading starts on the last one
  const later = await opening(t, async () => 5 * GIB);
  later.service.lastAvailable = 2 * GIB;
  const second = later.push({ noPaper: true });
  assert.equal(later.service.openingPaper?.free, 2 * GIB, "until the open has read the memory");
  await later.until(() => later.asked.length >= 1, "the engine is asked");
  assert.equal(later.service.openingPaper?.free, 5 * GIB);
  later.release();
  assert.equal((await second).ok, true);
});

test("a text goes to the engine whole while the memory free has room for it, else its changed span", async () => {
  const body = "x".repeat(40_000);
  const snapshot = { source: body, projectRoot: "/p", filePath: path.resolve("/p/main.tex"), overlays: new Map() };
  const sent = async (free) => {
    const paper = new OpeningPaper(snapshot, 7, () => {}, () => "", free);
    const posts = [];
    paper.post = async message => { posts.push(message); return { ready: false }; };
    paper.edit({ sync: 7, edits: [{ path: "main.tex", changes: [{ offset: 10, length: 0, text: "typed" }] }] });
    await new Promise(resolve => setTimeout(resolve, 10));
    paper.stop();
    return posts[0].source;
  };
  const whole = body.slice(0, 10) + "typed" + body.slice(10);
  // 40 005 characters are 80 010 bytes: a 1024th of 82 MB and more
  assert.equal(await sent(8 * GIB), whole);
  assert.equal(await sent(Math.ceil(80_010 * 1024)), whole);
  assert.deepEqual(await sent(64 * MIB), { start: 10, end: 10, text: "typed" });
  // (not even the span)
  assert.equal(await sent(4 * 1024), null);
  // the reading the host sets once it has it
  const paper = new OpeningPaper(snapshot, 7, () => {});
  assert.equal(paper.free, null);
  paper.free = 8 * GIB;
  const posts = [];
  paper.post = async message => { posts.push(message); return { ready: false }; };
  paper.edit({ sync: 7, edits: [{ path: "main.tex", changes: [{ offset: 10, length: 0, text: "typed" }] }] });
  await new Promise(resolve => setTimeout(resolve, 10));
  paper.stop();
  assert.equal(posts[0].source, whole);
});

test("a file first typed in is read as it is saved while the memory free has room for it", async t => {
  const f = project(t);
  const chapter = path.join(f.base, "one.tex");
  fs.writeFileSync(chapter, "saved " + "y".repeat(4_000));
  const told = async (free) => {
    const snapshot = { source: "root", projectRoot: f.base, filePath: f.root, overlays: new Map() };
    const paper = new OpeningPaper(snapshot, 7, () => {}, null, free);
    const posts = [];
    paper.post = async message => { posts.push(message); return { ready: false }; };
    paper.edit({ sync: 7, edits: [{ path: "one.tex", full: "typed" }] });
    await new Promise(resolve => setTimeout(resolve, 10));
    paper.stop();
    return posts[0];
  };
  assert.equal((await told(8 * GIB)).others[0].open, fs.readFileSync(chapter, "utf8"));
  // 4 006 bytes are more than a 32nd of 100 000: the file is not followed
  assert.equal((await told(100_000)).source, null);
});
