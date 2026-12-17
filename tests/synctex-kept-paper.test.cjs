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
