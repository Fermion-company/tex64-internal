"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { gunzipSync, gzipSync } = require("node:zlib");
const { SynctexService } = require("../electron/services/synctex/service.cjs");
const { createBuildPathResolvers } = require("../electron/handlers/build/path-resolvers.cjs");
const { createSynctexForwardHandler } = require("../electron/handlers/build/synctex-forward.cjs");
const { createSynctexReverseHandler } = require("../electron/handlers/build/synctex-reverse.cjs");

// A click on the paper the live preview kept of a document's last session is
// answered by that paper's own source map, which names the root file as the
// engine compiled it, and never by the last Build's map beside the source.
const fixture = path.join(__dirname, "fixtures", "synctex-host-r2", "r02");

const setup = (t, { canonName }) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tex64-kept-map-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, "project"), kept = path.join(base, "kept"), work = path.join(base, "work");
  for (const dir of [root, kept, work]) fs.mkdirSync(dir);
  fs.copyFileSync(path.join(fixture, "main.tex"), path.join(root, "main.tex"));
  // (no Build beside the source: only the kept paper can answer)
  fs.copyFileSync(path.join(fixture, "main.pdf"), path.join(kept, "paper.pdf"));
  const canon = canonName ? path.join(work, canonName) : null;
  const map = gunzipSync(fs.readFileSync(path.join(fixture, "main.synctex.gz"))).toString("latin1")
    .replace("Input:1:main.tex", "Input:1:" + (canon ? path.join(work, ".", canonName) : path.join(root, "main.tex")));
  fs.writeFileSync(path.join(kept, "paper.synctex.gz"), gzipSync(Buffer.from(map, "latin1")));
  const service = new SynctexService();
  service.findSynctex = () => "synctex";
  let reply;
  let map_ = { pdf: path.join(kept, "paper.pdf"), canon, root: path.join(root, "main.tex") };
  const asked = [];
  const deps = {
    fs, synctexService: service, state: { lastBuildPdfPath: null }, delay: async () => {},
    ensureWorkspace: () => root, sendToRenderer: (_type, result) => { reply = result; },
    getLiveEngine: () => ({ keptSourceMap: async (pdfPath) => { asked.push(pdfPath); return map_; } }),
  };
  const { handleSynctexReverse } = createSynctexReverseHandler(deps, createBuildPathResolvers({ fs, path }));
  return {
    root, asked,
    forget: () => { map_ = null; },
    reverse: async (page, x, y, kept = true) => {
      reply = undefined;
      await handleSynctexReverse({ type: "synctex:reverse", pdfPath: "main.pdf", page, x, y, ...(kept ? { kept: true } : {}) });
      return reply;
    },
  };
};

// Where the fixture's own Build puts each line, and what a click there answers.
const truth = async () => {
  const service = new SynctexService();
  service.findSynctex = () => "synctex";
  service.forward = async () => ({ ok: false, error: "Use the index" });
  let reply;
  const pdfPath = path.join(fixture, "main.pdf");
  const deps = {
    fs, synctexService: service, state: { lastBuildPdfPath: pdfPath }, delay: async () => {},
    ensureWorkspace: () => fixture, sendToRenderer: (_type, result) => { reply = result; },
    resolveJumpDocument: async () => ({ targetFile: "main.tex", pdfPath, built: true }),
    pdfWindowManager: { show() {}, queueSync() {} }, getLiveEngine: () => null,
  };
  const resolvers = createBuildPathResolvers({ fs, path });
  const { handleSynctexForward } = createSynctexForwardHandler(deps, resolvers);
  const { handleSynctexReverse } = createSynctexReverseHandler(deps, resolvers);
  const points = [];
  const lines = fs.readFileSync(path.join(fixture, "main.tex"), "utf8").split("\n").length;
  for (let line = 1; line <= lines && points.length < 6; line++) {
    reply = undefined;
    await handleSynctexForward({ type: "synctex:forward", requestId: "f" + line, source: "manual", path: "main.tex",
      line, column: 1, fallbackToTop: false, pdfViewerMode: "tab", livePaper: false });
    if (!reply?.ok || reply.fallback) continue;
    const box = reply.blocks?.[0] ?? { x: reply.blockX, y: reply.blockY, width: reply.blockWidth, height: reply.blockHeight };
    if (!(box.width > 0 && box.height > 0)) continue;
    const point = { page: reply.page, x: box.x + box.width / 2, y: box.y + box.height / 2 };
    reply = undefined;
    await handleSynctexReverse({ type: "synctex:reverse", pdfPath: "main.pdf", ...point });
    if (reply?.ok) points.push({ ...point, line: reply.line });
  }
  return points;
};

for (const canonName of ["canon.tex", null]) {
  test(`a click on the kept paper is answered by its own map (${canonName ? "the engine's name for the root" : "the root's own name"})`, async (t) => {
    const points = await truth();
    assert.ok(points.length >= 3, "the fixture answers");
    const { reverse, asked, root } = setup(t, { canonName });
    for (const { page, x, y, line } of points) {
      const hit = await reverse(page, x, y);
      assert.equal(hit.ok, true, JSON.stringify(hit));
      assert.equal(hit.path, "main.tex");
      assert.equal(hit.line, line);
    }
    assert.deepEqual([...new Set(asked)], [path.join(root, "main.pdf")]);
  });
}

test("a kept paper that was replaced answers nothing, and a click that names none is not asked of it", async (t) => {
  const [point] = await truth();
  const { reverse, asked, forget } = setup(t, { canonName: "canon.tex" });
  // (no Build beside the source, and the click does not say the paper is the kept one)
  const plain = await reverse(point.page, point.x, point.y, false);
  assert.equal(plain.ok, false);
  assert.deepEqual(asked, []);
  forget();
  const gone = await reverse(point.page, point.x, point.y);
  assert.equal(gone.ok, false);
  assert.equal(asked.length, 1);
});

// The paper the engine finished while it still opened the document (tdom-engine
// showsOpeningPaper) has no map to ask: a click on it is answered, by its
// request's name, without an error, and the renderer shows none.
test("a click on the paper shown while the document still opens is answered, and not as a failure", async (t) => {
  const [point] = await truth();
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tex64-opening-map-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.copyFileSync(path.join(fixture, "main.tex"), path.join(root, "main.tex"));
  const service = new SynctexService();
  service.findSynctex = () => "synctex";
  let opening = true;
  const replies = [], asked = [];
  const deps = {
    fs, synctexService: service, state: { lastBuildPdfPath: null }, delay: async () => {},
    ensureWorkspace: () => root, sendToRenderer: (type, result) => { replies.push([type, result]); },
    getLiveEngine: () => ({ keptSourceMap: async () => null, showsOpeningPaper: (pdfPath) => { asked.push(pdfPath); return opening; } }),
  };
  const { handleSynctexReverse } = createSynctexReverseHandler(deps, createBuildPathResolvers({ fs, path }));
  const click = { type: "synctex:reverse", pdfPath: "main.pdf", ...point, kept: true };
  await handleSynctexReverse({ ...click, requestId: "r1" });
  assert.deepEqual(replies, [["synctex:reverseResult", { ok: false, opening: true, requestId: "r1" }]]);
  assert.deepEqual(asked, [path.join(root, "main.pdf")]);
  // any other paper whose map is gone is a failure, as before
  opening = false;
  await handleSynctexReverse({ ...click, requestId: "r2" });
  assert.deepEqual(replies[1][1], { ok: false, error: "SyncTeX could not resolve that spot.", requestId: "r2" });
  // an engine that does not tell such papers apart
  deps.getLiveEngine = () => ({ keptSourceMap: async () => null });
  await handleSynctexReverse({ ...click, requestId: "r3" });
  assert.equal(replies[2][1].error, "SyncTeX could not resolve that spot.");
  // a click that does not say its paper is a kept one is never asked about it
  opening = true;
  deps.getLiveEngine = () => ({ keptSourceMap: async () => null, showsOpeningPaper: (pdfPath) => { asked.push(pdfPath); return opening; } });
  const { kept: _kept, ...plain } = click;
  await handleSynctexReverse({ ...plain, requestId: "r4" });
  assert.equal(replies[3][1].ok, false);
  assert.equal(replies[3][1].opening, undefined);
  assert.equal(asked.length, 2);
});

test("the renderer drops that answer: no jump, no issue; every other answer goes on as it did", () => {
  const ts = require("typescript");
  const compiled = ts.transpileModule(fs.readFileSync(path.join(__dirname, "..", "web-src", "app", "bridge-handlers.ts"), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
  const module_ = { exports: {} };
  // (what the file imports is not reached by this message)
  const stub = new Proxy({}, { get: () => () => null });
  new Function("require", "module", "exports", compiled)(() => stub, module_, module_.exports);
  let receive;
  const build = [], asks = [];
  module_.exports.initBridgeHandlers({
    bridgeWindow: { tex64Bridge: { onMessage: (callback) => { receive = callback; } } },
    build: { handleSynctexReverseResult: (payload) => build.push(payload) },
    agent: { handlePdfReverseResult: (payload) => asks.push(payload) },
  });
  receive({ type: "synctex:reverseResult", payload: { ok: false, opening: true, requestId: "r1" } });
  assert.deepEqual([build, asks], [[], []]);
  const failed = { ok: false, error: "SyncTeX could not resolve that spot." };
  const found = { ok: true, path: "main.tex", line: 3 };
  receive({ type: "synctex:reverseResult", payload: failed });
  receive({ type: "synctex:reverseResult", payload: found });
  assert.deepEqual(build, [failed, found]);
  // a question the assistant put is answered to it, whatever the answer says
  const asked = { ok: false, opening: true, requestId: "ask-axiom:1" };
  receive({ type: "synctex:reverseResult", payload: asked });
  assert.deepEqual(asks, [asked]);
  assert.equal(build.length, 2);
});
