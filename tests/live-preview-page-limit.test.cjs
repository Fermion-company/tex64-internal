"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { LivePreviewPageLimit, LIVE_PREVIEW_PAGE_LIMIT, wholeDocumentPageLimit, availableFromVmStat } = require("../electron/services/live-preview-page-limit.cjs");
const { TdomEngineService } = require("../electron/services/tdom-engine.cjs");

const papers = (files) => {
  let counted = 0;
  const limit = new LivePreviewPageLimit({
    countPages: async (pdfPath) => { counted += 1; return files.get(pdfPath).pages; },
    stat: async (pdfPath) => {
      const file = files.get(pdfPath);
      if (!file) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return { isFile: () => true, size: file.size ?? 1000, mtimeMs: file.mtimeMs };
    },
  });
  return { limit, counted: () => counted };
};

test("the limit is 200 pages: a 200-page Build is live, a 201-page one is not", async () => {
  assert.equal(LIVE_PREVIEW_PAGE_LIMIT, 200);
  const files = new Map([["/p/a.pdf", { pages: 200, mtimeMs: 1 }], ["/p/b.pdf", { pages: 201, mtimeMs: 1 }]]);
  const { limit } = papers(files);
  assert.deepEqual(await limit.check("/p/a.tex"), { limited: false, pages: 200 });
  assert.deepEqual(await limit.check("/p/b.tex"), { limited: true, pages: 201 });
  assert.deepEqual(await limit.check("/p/never-built.tex"), { limited: false, pages: null });
});

test("a Build paper is counted once until it changes", async () => {
  const files = new Map([["/p/a.pdf", { pages: 389, mtimeMs: 1 }]]);
  const { limit, counted } = papers(files);
  await limit.check("/p/a.tex");
  await limit.check("/p/a.tex");
  assert.equal(counted(), 1);
  files.set("/p/a.pdf", { pages: 120, mtimeMs: 2 });
  assert.deepEqual(await limit.check("/p/a.tex"), { limited: false, pages: 120 });
  assert.equal(counted(), 2);
});

test("what the engine reports outranks an older Build, and a newer Build outranks the report", async () => {
  const files = new Map([["/p/a.pdf", { pages: 150, mtimeMs: 1_000 }]]);
  const { limit } = papers(files);
  assert.equal(await limit.observe("/p/a.tex", 180, 2_000), false);
  assert.equal((await limit.check("/p/a.tex")).limited, false);
  assert.equal(await limit.observe("/p/a.tex", 230, 2_000), true);
  assert.deepEqual(await limit.check("/p/a.tex"), { limited: true, pages: 230 });
  files.set("/p/a.pdf", { pages: 190, mtimeMs: 3_000 });
  assert.deepEqual(await limit.check("/p/a.tex"), { limited: false, pages: 190 });
});

test("a Build whose output goes elsewhere is counted from the project's Build cache", async () => {
  const files = new Map([["/p/.tex64/cache/gen/paper.bin", { pages: 389, mtimeMs: 5 }]]);
  const service = new TdomEngineService({
    pageLimit: papers(files).limit,
    loadBuildCache: async ({ rootPath, mainFileName }) => {
      assert.deepEqual([rootPath, mainFileName], ["/p", "book.tex"]);
      return { hit: true, artifacts: { pdf: { filePath: "/p/.tex64/cache/gen/paper.bin" } } };
    },
  });
  assert.deepEqual(await service.checkPageLimit("/p/book.tex", "/p"), { limited: true, pages: 389 });
  files.set("/p/book.pdf", { pages: 90, mtimeMs: 9 });
  assert.deepEqual(await service.checkPageLimit("/p/book.tex", "/p"), { limited: false, pages: 90 });
});

test("a push for a document past the limit answers limited, starts nothing and stops a running engine", async () => {
  const files = new Map([["/p/book.pdf", { pages: 389, mtimeMs: 1 }]]);
  const service = new TdomEngineService({ pageLimit: papers(files).limit, loadBuildCache: async () => ({ hit: false }) });
  let killed = 0, started = 0;
  service.start = async () => { started += 1; };
  Object.assign(service, { proc: { exitCode: null, killed: false, kill() { killed += 1; } }, state: "ready", port: 1234 });
  const answer = await service.push({ source: "x", path: "/p/book.tex", fresh: true });
  assert.deepEqual(answer, { ok: true, limited: true, pages: 389 });
  assert.equal(killed, 1);
  assert.equal(started, 0);
  assert.equal(service.getStatus().pageLimited, true);
  assert.equal(service.pageWatchTimer, null);
  service.stop();
  assert.equal(service.getStatus().pageLimited, false);
});

test("a Build of a document past the limit is not opened in the engine", async () => {
  const files = new Map([["/p/book.pdf", { pages: 389, mtimeMs: 1 }]]);
  const service = new TdomEngineService({ pageLimit: papers(files).limit, loadBuildCache: async () => ({ hit: false }) });
  const lease = { projectRoot: "/p", mainFile: "book.tex", released: false, pendingSnapshot: { filePath: "/p/book.tex" } };
  service.activeBuildLease = lease;
  service.start = async () => { throw new Error("must not start"); };
  const answer = await service.adoptCanonicalBuild(lease, { schemaVersion: 1 });
  assert.deepEqual(answer, { adopted: false, deferred: true, reason: "live-preview-page-limit" });
});

const GIB = 2 ** 30;
const one = "\\documentclass{book}\n\\begin{document}\ntext\n\\end{document}\n";
const book = one.replace("text", "\\include{a}\n\\include{b}");
const texts = { "/p/one.tex": one, "/p/other.tex": one, "/p/book.tex": book };
// A limit that reads `memory.free` (GiB) at the time `memory.at` (ms), over Builds of `pages` pages.
const limitOver = (memory, pages = 389) => new LivePreviewPageLimit({
  available: async () => memory.free === null ? null : memory.free * GIB, now: () => memory.at,
  countPages: async () => pages,
  stat: async (file) => ({ isFile: () => true, size: 1000, mtimeMs: file.length }),
  readText: async (file) => { if (!texts[file]) throw new Error("missing"); return texts[file]; },
});
const later = (memory, free, ms = 5_000) => { memory.free = free; memory.at += ms; };

test("the length a single file is opened to follows the memory that is free", () => {
  assert.deepEqual([4, 7, 8, 10, 16, 32].map((gib) => wholeDocumentPageLimit(gib * GIB)), [200, 200, 315, 551, 1260, 3150]);
  for (const unknown of [null, NaN, -1, undefined]) assert.equal(wholeDocumentPageLimit(unknown), 200);
});

test("on macOS the free memory is the pages nothing uses and the file cache", () => {
  const report = [
    "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
    "Pages free:                               65536.",
    "Pages active:                            290000.",
    "Pages inactive:                          284000.",
    "Pages speculative:                         6000.",
    "Pages wired down:                        171000.",
    "Pages purgeable:                           3000.",
    "Anonymous pages:                         445000.",
    "File-backed pages:                       135000.",
    "Pages occupied by compressor:            185000.",
  ].join("\n");
  // (the pages read ahead of a file are among the file-backed, and not added again)
  assert.equal(availableFromVmStat(report), (65536 + 3000 + 135000) * 16384);
  assert.equal(availableFromVmStat(report.replace(/^File-backed.*$/m, "")), null);
  assert.equal(availableFromVmStat(""), null);
});

test("a long single file is live when there is memory for it now; a book in chapters is followed by the chapter", async () => {
  const limited = async (free, root) => (await limitOver({ free, at: 0 }).check(root)).limited;
  assert.equal(await limited(8, "/p/one.tex"), true);
  assert.equal(await limited(10, "/p/one.tex"), false);
  assert.equal(await limited(null, "/p/one.tex"), true); // no reading: the 200 pages every machine has had
  assert.equal(await limited(64, "/p/book.tex"), true);
  assert.equal(await limited(64, "/p/unreadable.tex"), true);
  assert.equal(await limitOver({ free: 64, at: 0 }).observe("/p/book.tex", 201), true);
});

test("a document with no Build is open by the time its length is known: it is measured by the memory free as it opened", async () => {
  const unbuilt = (memory) => {
    const limit = limitOver(memory);
    limit.stat = async () => { throw new Error("no paper"); };
    return limit;
  };
  const memory = { free: 10, at: 0 };
  const limit = unbuilt(memory);
  assert.deepEqual(await limit.check("/p/one.tex"), { limited: false, pages: null });
  later(memory, 8); // it has taken 2 of the 10
  assert.equal(await limit.observe("/p/one.tex", 551), false);
  assert.equal(await unbuilt({ free: 8, at: 0 }).observe("/p/one.tex", 393), true, "never asked for: by what is left");
  assert.equal(await unbuilt({ free: null, at: 0 }).observe("/p/one.tex", 201), true);
  const short = unbuilt(memory);
  await short.check("/p/one.tex");
  assert.equal(await short.observe("/p/one.tex", 552), true);
  // found short at first, it grows from the pages it was seen with
  later(memory, 1);
  const grown = unbuilt(memory);
  assert.equal(await grown.observe("/p/one.tex", 190), false);
  later(memory, 1);
  assert.equal(await grown.observe("/p/one.tex", 308), false);
  later(memory, 0);
  assert.equal(await grown.observe("/p/one.tex", 309), true);
});

test("the memory a document took by opening is not counted against it", async () => {
  const memory = { free: 10, at: 0 };
  const limit = limitOver(memory);
  assert.equal((await limit.check("/p/one.tex")).limited, false);
  later(memory, 5); // it is open, and holds half of what was free
  assert.equal(await limit.observe("/p/one.tex", 389), false);
  assert.equal((await limit.check("/p/one.tex")).limited, false);
  // grown past what it was let in for: the new pages may take three quarters of what is free now
  later(memory, 5);
  assert.equal(await limit.observe("/p/one.tex", 600), false);
  later(memory, 0);
  assert.equal(await limit.observe("/p/one.tex", 979), false);
  assert.equal(await limit.observe("/p/one.tex", 980), true);
});

test("a document opened again after Live let go of it is measured anew", async () => {
  const memory = { free: 10, at: 0 };
  const limit = limitOver(memory);
  assert.equal((await limit.check("/p/one.tex")).limited, false);
  limit.released();
  later(memory, 5, 30_000); // the engine restarts: the panes still hold its pages
  assert.equal((await limit.check("/p/one.tex")).limited, false);
  limit.released();
  later(memory, 5, 61_000);
  assert.equal((await limit.check("/p/one.tex")).limited, true);
  later(memory, 12);
  assert.equal((await limit.check("/p/one.tex")).limited, false);
  // one the engine is given again holds it, however long the open takes
  limit.released();
  limit.holding("/p/one.tex");
  later(memory, 5, 600_000);
  assert.equal(await limit.observe("/p/one.tex", 389), false);
});

test("what the document being closed holds counts as free for the one that takes its place", async () => {
  const memory = { free: 8, at: 0 };
  assert.equal((await limitOver(memory, 340).check("/p/one.tex")).limited, true);
  const limit = limitOver(memory, 340);
  assert.equal(await limit.observe("/p/other.tex", 150), false);
  assert.equal((await limit.check("/p/one.tex")).limited, false);
  // closed already: what it held is in the reading
  const closed = limitOver(memory, 340);
  assert.equal(await closed.observe("/p/other.tex", 150), false);
  closed.released();
  assert.equal((await closed.check("/p/one.tex")).limited, true);
});

test("the engine going down, and a document given to it, are told to the limit", () => {
  const told = [];
  const service = new TdomEngineService({ pageLimit: { released: () => told.push("released"), holding: (root) => told.push(root) } });
  service.rememberOpenedSnapshot({ filePath: "/p/one.tex", projectRoot: "/p", sessionKey: "k" });
  service.stop();
  assert.deepEqual(told, ["/p/one.tex", "released"]);
});
