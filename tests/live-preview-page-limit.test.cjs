"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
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
const limitOver = (memory, pages = 389, options = {}) => new LivePreviewPageLimit({
  available: async () => memory.free === null ? null : memory.free * GIB, now: () => memory.at,
  countPages: async () => pages,
  stat: async (file) => ({ isFile: () => true, size: 1000, mtimeMs: file.length }),
  readText: async (file) => { if (!texts[file]) throw new Error("missing"); return texts[file]; },
  ...options,
});
const later = (memory, free, ms = 5_000) => { memory.free = free; memory.at += ms; };

const MIB = 2 ** 20;

test("the length a single file is opened to follows the memory that is free, down to none", () => {
  assert.deepEqual([1, 1.5, 2, 3, 4, 8, 16].map((gib) => wholeDocumentPageLimit(gib * GIB)), [0, 0, 56, 174, 292, 764, 1710]);
  for (const unknown of [null, NaN, -1, undefined]) assert.equal(wholeDocumentPageLimit(unknown), 200);
});

test("the heavier one copy of TeX's state, the fewer pages: the engine holds five of them", () => {
  const limits = (state) => [3, 4, 8, 16].map((gib) => wholeDocumentPageLimit(gib * GIB, { stateBytes: state }));
  assert.deepEqual(limits(50 * MIB), [174, 292, 764, 1710], "the least seen is what is counted before the engine tells");
  assert.deepEqual(limits(215 * MIB), [47, 165, 638, 1583]);
  assert.deepEqual(limits(GIB), [0, 0, 15, 960]);
  for (const unknown of [null, NaN, 0, -1]) assert.equal(wholeDocumentPageLimit(4 * GIB, { stateBytes: unknown }), 292);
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
  assert.equal(await limited(4, "/p/one.tex"), true);
  assert.equal(await limited(5, "/p/one.tex"), false);
  assert.equal(await limited(null, "/p/one.tex"), true); // no reading: the 200 pages every machine has had
  assert.equal(await limited(64, "/p/book.tex"), true);
  assert.equal(await limited(64, "/p/unreadable.tex"), true);
  assert.equal(await limitOver({ free: 64, at: 0 }).observe("/p/book.tex", 201), true);
});

test("a short single file is live when there is memory for it now; one in chapters is whole up to the 200 pages", async () => {
  const limited = async (free, root, pages = 120) => (await limitOver({ free, at: 0 }, pages).check(root)).limited;
  assert.equal(await limited(2, "/p/one.tex"), true);
  assert.equal(await limited(3, "/p/one.tex"), false);
  assert.equal(await limited(1, "/p/one.tex", 1), true, "not even the first page has room");
  assert.equal(await limited(null, "/p/one.tex"), false); // no reading: the 200 pages every machine has had
  assert.equal(await limited(1, "/p/book.tex"), false);
  assert.equal(await limited(1, "/p/book.tex", 200), false);
  assert.equal(await limited(1, "/p/unreadable.tex"), false);
  assert.equal(await limitOver({ free: 2, at: 0 }).observe("/p/one.tex", 57), true);
  assert.equal(await limitOver({ free: 2, at: 0 }).observe("/p/one.tex", 56), false);
  assert.equal(await limitOver({ free: 1, at: 0 }).observe("/p/book.tex", 200), false);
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
  assert.equal(await limit.observe("/p/one.tex", 1001), false);
  assert.equal(await unbuilt({ free: 8, at: 0 }).observe("/p/one.tex", 765), true, "never asked for: by what is left");
  assert.equal(await unbuilt({ free: null, at: 0 }).observe("/p/one.tex", 201), true);
  const short = unbuilt(memory);
  await short.check("/p/one.tex");
  assert.equal(await short.observe("/p/one.tex", 765), true);
  // the engine has no page yet: nothing is measured, and nothing taken for let in
  const early = unbuilt({ free: 2, at: 0 });
  await early.check("/p/one.tex");
  assert.equal(await early.observe("/p/one.tex", 0), false);
  assert.equal(await early.observe("/p/one.tex", 57), true);
  // found short at first, it grows from the pages it was seen with
  later(memory, 3);
  const grown = unbuilt(memory);
  assert.equal(await grown.observe("/p/one.tex", 170), false);
  later(memory, 1);
  assert.equal(await grown.observe("/p/one.tex", 288), false);
  later(memory, 0);
  assert.equal(await grown.observe("/p/one.tex", 289), true);
});

test("a document heavier than it was let in for is measured again once the engine has weighed it", async () => {
  // Let in on a Build of `built` pages with `free` GiB; the engine then tells `pages` and the state.
  const opened = async (pages, state, free = 4, built = 150) => {
    const memory = { free, at: 0 };
    const limit = limitOver(memory, built);
    assert.equal((await limit.check("/p/one.tex")).limited, false);
    later(memory, free / 2); // it is open, and holds half of what was free
    return limit.observe("/p/one.tex", pages, 100, state);
  };
  // 4 GiB: 292 pages as a light one, 165 at 215 MiB a copy
  assert.deepEqual([await opened(292, 50 * MIB), await opened(293, 50 * MIB)], [false, true]);
  assert.deepEqual([await opened(165, 215 * MIB), await opened(166, 215 * MIB)], [false, true]);
  // the Build's count was short: the pages the engine tells are the document as it was opened
  assert.equal(await opened(150, 215 * MIB, 3, 40), true);
  // told before the engine has a page: by the pages it was let in with
  assert.equal(await opened(0, GIB, 4, 56), true);
  assert.equal(await opened(0, 215 * MIB, 4, 56), false);
  // (which are the Build's, not pages the engine has told: more of them are not growth)
  const early = { free: 3, at: 0 };
  const short = limitOver(early, 40);
  assert.equal((await short.check("/p/one.tex")).limited, false);
  later(early, 1.5);
  assert.equal(await short.observe("/p/one.tex", 0, 100), false);
  assert.equal(await short.observe("/p/one.tex", 150, 100, 215 * MIB), true);

  // the state told after the pages: the document did not grow, it is heavier than it was let in for
  const late = { free: 3, at: 0 };
  const weighed = limitOver(late, 150);
  assert.equal((await weighed.check("/p/one.tex")).limited, false);
  later(late, 2);
  assert.equal(await weighed.observe("/p/one.tex", 150, 100), false);
  assert.equal(await weighed.observe("/p/one.tex", 150, 100, 215 * MIB), true);
  // much more is free by then: what it left would take the whole of it once more, and it stays
  later(late, 3);
  assert.equal(await weighed.observe("/p/one.tex", 150, 100, 215 * MIB), true);
  later(late, 4);
  assert.equal(await weighed.observe("/p/one.tex", 150, 100, 215 * MIB), false);
  assert.equal(await weighed.observe("/p/one.tex", 165, 100, 215 * MIB), false);

  // with 3 GiB free it was let in for 174 pages, and has room for 47
  const tight = { free: 3, at: 0 };
  const over = limitOver(tight, 150);
  assert.equal((await over.check("/p/one.tex")).limited, false);
  later(tight, 1);
  assert.equal(await over.observe("/p/one.tex", 150, 100, 215 * MIB), true);
  over.released(); // the engine is stopped for it
  later(tight, 3);
  assert.deepEqual(await over.check("/p/one.tex"), { limited: true, pages: 150 });
  // the weight is known from then on: asked again, it is measured with it
  later(tight, 3.8);
  assert.equal((await over.check("/p/one.tex")).limited, true);
  later(tight, 4);
  assert.equal((await over.check("/p/one.tex")).limited, false);

  // the same for a document no Build has told the length of
  const unbuilt = limitOver({ free: 3, at: 0 });
  unbuilt.stat = async () => { throw new Error("no paper"); };
  assert.deepEqual(await unbuilt.check("/p/one.tex"), { limited: false, pages: null });
  assert.equal(await unbuilt.observe("/p/one.tex", 150, 100, 215 * MIB), true);
  unbuilt.released();
  assert.deepEqual(await unbuilt.check("/p/one.tex"), { limited: true, pages: 150, unbuilt: true });

  // a document in chapter files is not measured by the memory
  const chapters = limitOver({ free: 1, at: 0 }, 150);
  assert.equal(await chapters.observe("/p/book.tex", 150, 1, GIB), false);
  // one let in with no reading of the memory keeps the 200 pages
  const unread = limitOver({ free: null, at: 0 }, 150);
  assert.equal((await unread.check("/p/one.tex")).limited, false);
  assert.equal(await unread.observe("/p/one.tex", 150, 1, GIB), false);
});

test("the engine's figure for its state creeps up by kilobytes: no reading costs a page of its own", async () => {
  const memory = { free: 4, at: 0 };
  const limit = limitOver(memory, 150);
  await limit.check("/p/one.tex");
  later(memory, 2);
  for (let kib = 0; kib <= 500; kib += 1) {
    assert.equal(await limit.observe("/p/one.tex", 160, 100, 215 * MIB + kib * 1024), false, `${kib} KiB heavier`);
  }
  assert.equal(limit.held.limit, 164); // half a megabyte a copy: 0.4 of a page
  assert.equal(await limit.observe("/p/one.tex", 160, 100, 50 * MIB), false);
  assert.equal(limit.held.limit, 292, "and a lighter reading gives the pages back");
});

test("an answer no open followed stands for a minute; one the engine took stands until it lets go", async () => {
  // a Build asked about with Live off, at 8 GiB: hours later there is 1 GiB
  const memory = { free: 8, at: 0 };
  const limit = limitOver(memory, 150);
  assert.equal((await limit.check("/p/one.tex")).limited, false);
  later(memory, 1, 30_000);
  assert.equal((await limit.check("/p/one.tex")).limited, false, "within the minute: the same answer");
  later(memory, 1, 4 * 3600_000);
  assert.equal((await limit.check("/p/one.tex")).limited, true);
  // the engine opens the document on the answer, however long the open takes
  later(memory, 8);
  assert.equal((await limit.check("/p/one.tex")).limited, false);
  later(memory, 1, 600_000);
  limit.holding("/p/one.tex");
  assert.equal(await limit.observe("/p/one.tex", 150), false);
  later(memory, 1, 4 * 3600_000);
  assert.equal((await limit.check("/p/one.tex")).limited, false, "Live holds it: what is free now is what it left");
  // let go of, and asked about hours later
  limit.released();
  later(memory, 1, 4 * 3600_000);
  assert.equal((await limit.check("/p/one.tex")).limited, true);

  // the engine restarts: asked about again within the minute, and the open takes ten
  later(memory, 8);
  assert.equal((await limit.check("/p/one.tex")).limited, false);
  limit.holding("/p/one.tex");
  assert.equal(await limit.observe("/p/one.tex", 150), false);
  limit.released();
  later(memory, 1, 30_000);
  assert.equal((await limit.check("/p/one.tex")).limited, false);
  later(memory, 1, 600_000);
  assert.equal(await limit.observe("/p/one.tex", 150), false, "opened on the answer it was given");
  // asked about while it opens, minutes in: the engine was given it, and it is not measured by what it has taken
  const slow = { free: 4, at: 0 };
  const opening = limitOver(slow, 150);
  assert.equal((await opening.check("/p/one.tex")).limited, false);
  opening.holding("/p/one.tex");
  later(slow, 1, 120_000);
  assert.equal((await opening.check("/p/one.tex")).limited, false);
  const unopened = limitOver({ free: 4, at: 0 }, 150);
  await unopened.check("/p/one.tex");
  unopened.now = () => 120_000;
  unopened.available = async () => 1 * GIB;
  assert.equal((await unopened.check("/p/one.tex")).limited, true, "never given to the engine: asked again");

  // a document with no Build, opened again two hours after Live let go of it
  const again = { free: 8, at: 0 };
  const unbuilt = limitOver(again, 150);
  unbuilt.stat = async () => { throw new Error("no paper"); };
  await unbuilt.check("/p/one.tex");
  assert.equal(await unbuilt.observe("/p/one.tex", 150), false);
  unbuilt.released();
  later(again, 1, 2 * 3600_000);
  assert.deepEqual(await unbuilt.check("/p/one.tex"), { limited: false, pages: null });
  unbuilt.holding("/p/one.tex");
  assert.equal(await unbuilt.observe("/p/one.tex", 150), true, "by the memory free as it was opened this time");
});

test("the engine holds one document while another is asked about: each is measured by its own answer", async () => {
  const memory = { free: 4, at: 0 };
  const limit = limitOver(memory, 150);
  assert.equal((await limit.check("/p/one.tex")).limited, false);
  limit.holding("/p/one.tex");
  later(memory, 1.8); // it is open
  assert.equal(await limit.observe("/p/one.tex", 150), false);
  // a Build of another main file ends, or the other document is about to be switched to
  assert.equal((await limit.check("/p/other.tex")).limited, false);
  assert.equal(await limit.observe("/p/one.tex", 150), false, "the one the engine holds is not measured by what it has taken");
  assert.equal((await limit.check("/p/one.tex")).limited, false);
  // the other is opened on its answer, two minutes later, and the first is the one let go of
  limit.holding("/p/other.tex");
  later(memory, 1.5, 120_000);
  assert.equal(await limit.observe("/p/other.tex", 150), false);
  assert.equal((await limit.check("/p/one.tex")).limited, true, "closed: asked anew, with what the other holds counted as free");

  // two documents with no Build: each by the memory free when it was asked about
  const free = { free: 8, at: 0 };
  let readings = 0;
  const unbuilt = limitOver(free, 150, { available: async () => { readings += 1; return free.free * GIB; } });
  unbuilt.stat = async () => { throw new Error("no paper"); };
  await unbuilt.check("/p/one.tex");
  later(free, 1.5);
  await unbuilt.check("/p/other.tex");
  assert.equal(await unbuilt.observe("/p/one.tex", 700), false);
  // (the one the engine holds is not read the memory for again)
  const read = readings;
  later(free, 1.5);
  await unbuilt.check("/p/one.tex");
  assert.equal(readings, read);
  assert.equal(await unbuilt.observe("/p/other.tex", 700), true);
});

// The weights of earlier runs of the app: `saved` is the file's text, null when there is none.
const kept = (saved = null) => {
  const store = { saved, writes: 0,
    read: async () => { if (store.saved === null) throw new Error("no file"); return JSON.parse(store.saved); },
    write: async (value) => { store.writes += 1; store.saved = JSON.stringify(value); } };
  return store;
};

test("what the engine told of a document is kept for the next run of the app, until its preamble is another or a week has passed", async () => {
  const store = kept();
  const memory = { free: 3, at: 1_000_000 };
  const first = limitOver(memory, 150, { weights: store });
  assert.equal((await first.check("/p/one.tex")).limited, false);
  assert.equal(await first.observe("/p/one.tex", 150, 100, 215 * MIB), true);
  await first.weightsKept;
  assert.equal(JSON.parse(store.saved).states["/p/one.tex"].bytes, 215 * MIB);
  // the figure creeping up is not written again; a copy 5 MiB heavier is
  await first.observe("/p/one.tex", 150, 100, 215 * MIB + 4096);
  await first.weightsKept;
  assert.equal(store.writes, 1);
  await first.observe("/p/one.tex", 150, 100, 220 * MIB);
  await first.weightsKept;
  assert.deepEqual([store.writes, JSON.parse(store.saved).states["/p/one.tex"].bytes], [2, 220 * MIB]);

  // the next run of the app: kept out before any engine is started, let in when there is room for its weight
  const next = (free, options = {}, at = memory.at) => limitOver({ free, at }, 150, { weights: store, ...options });
  assert.equal((await next(3).check("/p/one.tex")).limited, true);
  assert.equal((await next(4.1).check("/p/one.tex")).limited, false);
  // other text under the same preamble weighs the same
  assert.equal((await next(3, { readText: async () => one.replace("text", "more text") }).check("/p/one.tex")).limited, true);
  // a week after the engine last told it, it is weighed again
  assert.equal((await next(3, {}, memory.at + 6 * 24 * 3600_000).check("/p/one.tex")).limited, true);
  const old = next(3, {}, memory.at + 8 * 24 * 3600_000);
  assert.equal((await old.check("/p/one.tex")).limited, false);
  // (the file still has it for a run whose clock is earlier: only this run forgot)
  await old.weightsKept;
  assert.equal(JSON.parse(store.saved).states["/p/one.tex"], undefined);

  // told again on the sixth day: the file has that day, and a run on the eighth still knows it
  const day = 24 * 3600_000;
  const daily = { free: 3, at: 50 * day };
  const told = limitOver(daily, 150, { weights: store });
  await told.check("/p/one.tex");
  await told.observe("/p/one.tex", 150, 100, 215 * MIB);
  await told.weightsKept;
  const writes = store.writes;
  later(daily, 3, 3600_000);
  await told.observe("/p/one.tex", 150, 100, 215 * MIB);
  await told.weightsKept;
  assert.equal(store.writes, writes, "not every time it is told");
  later(daily, 3, 6 * day);
  await told.observe("/p/one.tex", 150, 100, 215 * MIB);
  await told.weightsKept;
  assert.equal(store.writes, writes + 1);
  const sixth = store.saved;
  assert.equal((await next(3, {}, daily.at + 2 * day).check("/p/one.tex")).limited, true);
  for (const [days, why] of [[8, "a week after it was last told"], [-8, "a clock set back does not keep it for good"]]) {
    store.saved = sixth;
    const run = next(3, {}, daily.at + days * day);
    assert.equal((await run.check("/p/one.tex")).limited, false, why);
    await run.weightsKept;
  }

  // another preamble: let in as the lightest, and forgotten until the engine weighs it
  store.saved = JSON.stringify({ version: 1, states: { "/p/one.tex": { bytes: 215 * MIB, preamble: "0123456789abcdef", atMs: memory.at } } });
  const edited = next(3);
  assert.equal((await edited.check("/p/one.tex")).limited, false);
  await edited.weightsKept;
  assert.equal(JSON.parse(store.saved).states["/p/one.tex"], undefined);
  // one kept without its preamble (told before its text was read) goes with the text it is first asked about under
  store.saved = JSON.stringify({ version: 1, states: { "/p/one.tex": { bytes: 215 * MIB, atMs: memory.at } } });
  const filled = next(3);
  assert.equal((await filled.check("/p/one.tex")).limited, true);
  await filled.weightsKept;
  assert.match(JSON.parse(store.saved).states["/p/one.tex"].preamble, /^[0-9a-f]{16}$/);
  assert.equal((await next(3, { readText: async () => one.replace("{book}", "{article}") }).check("/p/one.tex")).limited, false);
});

test("with no weights kept, or a file that cannot be read or written, every document is weighed again and Live goes on", async () => {
  for (const weights of [null, kept("not json"), kept(JSON.stringify({ states: { "/p/one.tex": { bytes: "heavy" } } })),
    { read: async () => { throw new Error("denied"); }, write: async () => { throw new Error("denied"); } }]) {
    const limit = limitOver({ free: 3, at: 0 }, 150, { weights });
    assert.equal((await limit.check("/p/one.tex")).limited, false);
    assert.equal(await limit.observe("/p/one.tex", 150, 100, 215 * MIB), true);
    await limit.weightsKept;
  }
  // one told in this run stands over the one the file has
  const store = kept(JSON.stringify({ version: 1, states: { "/p/one.tex": { bytes: GIB, atMs: 0 } } }));
  const limit = limitOver({ free: 4, at: 0 }, 150, { weights: store });
  limit.weigh("/p/one.tex", 215 * MIB);
  assert.equal((await limit.check("/p/one.tex")).limited, false);
});

test("the app keeps the weights in a file of the user's data, written whole", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tex64-weights-test-"));
  try {
    const weights = new TdomEngineService({ userDataPath: dir }).pageLimit.weights;
    await assert.rejects(weights.read());
    await weights.write({ version: 1, states: { "/p/one.tex": { bytes: 1, preamble: null, atMs: 2 } } });
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.startsWith("tex64-live-weights")), ["tex64-live-weights.json"]);
    assert.deepEqual((await weights.read()).states["/p/one.tex"], { bytes: 1, preamble: null, atMs: 2 });
    assert.equal(new TdomEngineService({}).pageLimit.weights, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the limit is told as an open starts: before the engine has taken any memory for the document", async (t) => {
  const http = require("node:http");
  const order = [];
  const server = http.createServer((request, response) => {
    order.push(request.url);
    request.resume();
    request.on("end", () => response.end(JSON.stringify({ editStream: "stream", srcRev: 1 })));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const service = new TdomEngineService({ pageLimit: { holding: (root) => order.push(`holding ${root}`), released() {} } });
  Object.assign(service, { proc: { exitCode: null, killed: false, kill() {} }, state: "ready", port: server.address().port });
  await service.openDocument({ source: one, filePath: "/p/one.tex", projectRoot: "/p", sessionKey: "key", overlays: new Map() });
  assert.deepEqual(order, ["holding /p/one.tex", "/open"]);
  service.stop();
});

test("a push for a short single file there is no memory for answers limited and starts nothing", async () => {
  const memory = { free: 1.5, at: 0 };
  const service = new TdomEngineService({ pageLimit: limitOver(memory, 120), loadBuildCache: async () => ({ hit: false }) });
  let started = 0;
  service.start = async () => { started += 1; };
  assert.deepEqual(await service.push({ source: one, path: "/p/one.tex", fresh: true }), { ok: true, limited: true, pages: 120 });
  assert.equal(started, 0);
  assert.equal(service.getStatus().pageLimited, true);
  assert.equal(service.pageWatchTimer, null);
  service.stop();
});

test("the memory a document took by opening is not counted against it", async () => {
  const memory = { free: 5, at: 0 };
  const limit = limitOver(memory);
  assert.equal((await limit.check("/p/one.tex")).limited, false);
  later(memory, 2.5); // it is open, and holds half of what was free
  assert.equal(await limit.observe("/p/one.tex", 389), false);
  assert.equal((await limit.check("/p/one.tex")).limited, false);
  // grown past what it was let in for (410): the new pages may take three quarters of what is free now
  later(memory, 2);
  assert.equal(await limit.observe("/p/one.tex", 600), false);
  later(memory, 0);
  assert.equal(await limit.observe("/p/one.tex", 625), false);
  assert.equal(await limit.observe("/p/one.tex", 626), true);
});

test("a document opened again after Live let go of it is measured anew", async () => {
  const memory = { free: 10, at: 0 };
  const limit = limitOver(memory);
  assert.equal((await limit.check("/p/one.tex")).limited, false);
  limit.released();
  later(memory, 4, 30_000); // the engine restarts: the panes still hold its pages
  assert.equal((await limit.check("/p/one.tex")).limited, false);
  limit.released();
  later(memory, 4, 61_000);
  assert.equal((await limit.check("/p/one.tex")).limited, true);
  later(memory, 12);
  assert.equal((await limit.check("/p/one.tex")).limited, false);
  // one the engine is given again holds it, however long the open takes
  limit.released();
  limit.holding("/p/one.tex");
  later(memory, 4, 600_000);
  assert.equal(await limit.observe("/p/one.tex", 389), false);
});

test("what the document being closed holds counts as free for the one that takes its place", async () => {
  const memory = { free: 3, at: 0 };
  assert.equal((await limitOver(memory, 180).check("/p/one.tex")).limited, true);
  const limit = limitOver(memory, 180);
  assert.equal(await limit.observe("/p/other.tex", 150), false);
  assert.equal((await limit.check("/p/one.tex")).limited, false);
  // closed already: what it held is in the reading
  const closed = limitOver(memory, 180);
  assert.equal(await closed.observe("/p/other.tex", 150), false);
  closed.released();
  assert.equal((await closed.check("/p/one.tex")).limited, true);
});

test("the page watch tells the limit the pages and what one copy of the engine's state takes, and stops an engine past it", async (t) => {
  const http = require("node:http");
  let status = { canonical: { pageCount: 56 }, residentPages: 40, memory: { free: 1, heapKb: 2048 } };
  const server = http.createServer((request, response) => response.end(JSON.stringify(status)));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const seen = [];
  let over = false;
  const service = new TdomEngineService({ pageWatchIntervalMs: 5,
    pageLimit: { observe: async (...told) => { seen.push(told); return over; }, released() {}, holding() {} } });
  let killed = 0;
  const exits = [];
  service.onEngineExit = (why) => exits.push(why);
  Object.assign(service, { proc: { exitCode: null, killed: false, kill() { killed += 1; } }, state: "ready",
    port: server.address().port, lastPath: "/p/one.tex" });
  const until = async (done) => { for (let i = 0; i < 400 && !done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5)); };
  service.schedulePageWatch();
  await until(() => seen.length);
  assert.deepEqual(seen[0], ["/p/one.tex", 56, undefined, 2048 * 1024]);
  // not measured yet: nothing is told of it
  status = { canonical: { pageCount: 0 }, residentPages: 3, memory: { free: 1, heapKb: null } };
  const before = seen.length;
  await until(() => seen.length > before + 1);
  assert.deepEqual(seen.at(-1), ["/p/one.tex", 3, undefined, null]);
  over = true;
  await until(() => killed > 0);
  assert.equal(killed, 1);
  assert.deepEqual(exits, [{ pageLimited: true }]);
  assert.equal(service.getStatus().pageLimited, true);
  service.stop();
});

test("the engine going down, and a document given to it, are told to the limit", () => {
  const told = [];
  const service = new TdomEngineService({ pageLimit: { released: () => told.push("released"), holding: (root) => told.push(root) } });
  service.rememberOpenedSnapshot({ filePath: "/p/one.tex", projectRoot: "/p", sessionKey: "k" });
  service.stop();
  assert.deepEqual(told, ["/p/one.tex", "released"]);
});
