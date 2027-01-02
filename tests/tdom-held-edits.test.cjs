"use strict";
// What is typed while a document opens is held behind that open. The engine
// is told so with the edit, and starts its paper sooner than an ordinary
// keystroke's (tdom-engine canonical.openingCatchup, tex64-internal #152).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { TdomEngineService } = require("../electron/services/tdom-engine.cjs");
const { LivePreviewPageLimit } = require("../electron/services/live-preview-page-limit.cjs");

const listen = (handler) => new Promise((resolve) => {
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", async () => {
      const answer = await handler(req.url, raw ? JSON.parse(raw) : {});
      res.writeHead(answer ? 200 : 404, { "Content-Type": "application/json" });
      res.end(JSON.stringify(answer ?? { error: "not found" }));
    });
  });
  server.listen(0, "127.0.0.1", () => resolve(server));
});

test("an edit queued behind an open says it was held for it, and a later edit does not", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tex64-held-edits-"));
  fs.writeFileSync(path.join(dir, "book.tex"), "\\documentclass{article}\n\\begin{document}\nText.\n\\end{document}\n");
  const edits = [];
  let opens = 0;
  let releaseOpen;
  const openGate = new Promise((resolve) => { releaseOpen = resolve; });
  const server = await listen(async (url, body) => {
    if (url === "/open") {
      opens += 1;
      await openGate;
      return { editStream: "stream-1", report: { srcRev: 1 }, canonicalBuild: null };
    }
    if (url === "/edit") {
      edits.push(body);
      return { ok: true, seq: body.seq, minSrcRev: 1 + edits.length };
    }
    return null;
  });
  const service = new TdomEngineService({
    pageLimit: new LivePreviewPageLimit({ countPages: async () => 10, available: async () => 16 * 2 ** 30 }),
    loadBuildCache: async () => ({ hit: false }),
    pageWatchIntervalMs: 0,
  });
  service.start = async () => {
    Object.assign(service, {
      state: "ready", proc: { exitCode: null, killed: false, kill() {} }, port: server.address().port,
      editAgent: new http.Agent({ keepAlive: false }),
    });
  };
  service.loadPersistedCanonicalBuild = async () => null;
  try {
    const type = (text) => service.edit({ sync: 3, edits: [{ path: "book.tex", changes: [{ offset: 0, length: 0, text }] }] });
    const pushed = service.push({ workspaceRoot: dir, rootFile: "book.tex", activePath: "book.tex", buffers: [], fresh: true, sync: 3 });
    const first = type("a");
    const second = type("b");
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(edits.length, 0, "nothing passes the open");
    releaseOpen();
    assert.equal((await pushed).ok, true);
    assert.equal((await first).ok, true);
    assert.equal((await second).ok, true);
    assert.equal(opens, 1);
    assert.deepEqual(edits.map((edit) => [edit.seq, edit.heldForOpen]), [[1, true], [2, true]]);

    assert.equal((await type("c")).ok, true);
    assert.equal(edits[2].heldForOpen, undefined, "typed after the open: an ordinary keystroke");

    // A push that opens nothing holds edits as well; they were not typed during an open.
    const resynced = service.push({ workspaceRoot: dir, rootFile: "book.tex", activePath: "book.tex", buffers: [], sync: 4 });
    const behindResync = service.edit({ sync: 4, edits: [{ path: "book.tex", changes: [{ offset: 0, length: 0, text: "d" }] }] });
    assert.equal((await resynced).ok, true);
    assert.equal((await behindResync).ok, true);
    assert.equal(opens, 1);
    assert.equal(edits.at(-1).heldForOpen, undefined);
  } finally {
    service.stop();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
