"use strict";

/**
 * Realtime preview is offered up to a realistic document length.
 *
 * Measured on the packaged app (16 GB Mac): 49–72 pages put a keystroke on
 * the paper in 81–149 ms; a 389-page book needs 213–270 ms, about 15 minutes
 * to settle after its first open, and its preamble alone holds 1.5 GB per
 * checkpoint. Past the limit the renderer follows a chapter if possible,
 * otherwise it requests a PDF preview without retaining resident checkpoints.
 *
 * The length is known from two places:
 *  - the paper of the last Build (beside the root, or the copy the project's
 *    Build cache keeps when the output goes to another directory), before
 *    the engine is started at all;
 *  - the engine itself, for a document that has no Build yet or that grew
 *    past the limit while Live was running. (A book in chapters that has no
 *    Build is told by its sources first: live-preview-window.cjs isLong.)
 * An engine reading stays in force until a newer Build says otherwise.
 *
 * Past 200 pages a document in chapter files is followed by the chapter,
 * which opens in seconds where the whole takes minutes however much memory
 * there is; up to them it is opened whole. One in a single file has no
 * chapter to fall back to: past its limit there is no Live at all. Its limit
 * is therefore no fixed length, at either end, but what the memory free at
 * that moment has room for, read when the question is asked:
 *  - to open: the document may take three quarters of what is free. Over the
 *    app as it stands with the document in the editor, single files of 43 to
 *    195 pages took 1.2 to 2.0 GB (plain English), 1.7 to 3.2 GB (Japanese)
 *    and 5.7 to 5.9 GB (56 and 98 pages under a heavy preamble): 0.9 GB, 6.5
 *    MB a page, and five times what one copy of TeX's state takes (0.05, 0.21
 *    and 1.0 GB in these). Files of 300 to 800 pages measured before lie
 *    within 0.7 GB of the same line.
 *  - the state is known only to the engine. A document is let in as the
 *    lightest seen: 2 GB free is 56 pages, 3 GB 174, 4 GB 292, 8 GB 764; under
 *    1.6 GB there is no Live. When the engine tells the state, the limit is
 *    what it would have been with it (3 GB: 47 pages at 0.21 GB a copy); a
 *    document then past it is stopped, and is measured with its weight from
 *    then on: in later runs of the app too (the weights are kept in a file of
 *    the user's data), until the text before \begin{document} is another.
 *  - the document Live holds has already taken its share of that reading, so
 *    it stays under the limit it was let in by; grown past it, the pages it
 *    adds may take three quarters of what is free then.
 *  - a document with no Build is opened before its length is known. When the
 *    engine tells it, the document is measured as one being opened, by the
 *    memory that was free when it was asked for.
 *  - a document Live holds for another root is closed as this one opens: the
 *    least such a document was seen to hold (1 GB and 1 MB a page) is counted
 *    as free.
 *  - an answer is for the open that follows it: it stands while that open
 *    runs, however long, and for a minute for the same question asked again.
 *    A document asked about and not opened is asked anew; the document the
 *    engine holds keeps its own record while others are asked about.
 *  - with no reading of the memory at all, it is the 200 pages.
 * "Free" is what can be handed out without pushing anything to swap: see
 * readAvailableMemory.
 * What grows with the length is the wait: a typed letter shows at once in all
 * of them, its final page after 6 s at 200 pages, 12 s at 400, 25 s at 800.
 */

const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { rootUnits } = require("./live-preview-window.cjs");

const LIVE_PREVIEW_PAGE_LIMIT = 200;
const GIB = 2 ** 30;
const MIB = 2 ** 20;
const SHARE = 0.75;
// What a document takes to be opened, over the app as it stands with the
// document in the editor: the panes and the engine's server, each page, and
// TeX's state as often as the engine holds it at the least.
const OPEN_BYTES = 0.9 * GIB;
const PAGE_BYTES = 6.5 * MIB;
const STATE_COPIES = 5;
// The state of a document before the engine has told it: the least seen.
const LIGHT_STATE_BYTES = 50 * MIB;
const HELD_BYTES = 1 * GIB;
const HELD_PAGE_BYTES = 1 * MIB;
const READING_FOR_MS = 3_000;
// An engine that went down comes back for the same document within this:
// the panes still hold its pages, which the reading counts as taken.
const RELEASED_FOR_MS = 60_000;

// Weights kept from one run of the app to the next, the newest of them; a
// weight within 2% of the one kept is not written again.
// One that no engine has told again for a week is weighed anew: a document
// kept out by its weight is never run, so nothing else would correct it.
// The file is written again once a day for a weight the engine goes on telling.
const KEPT_STATES = 200;
const SAME_STATE = 0.02;
const KEPT_FOR_MS = 7 * 24 * 3600 * 1000;
const KEPT_AGAIN_MS = 24 * 3600 * 1000;
// Documents asked about and not opened, remembered at most.
const ASKED_ROOTS = 16;

const stateOf = (bytes) => Number.isFinite(bytes) && bytes > 0 ? bytes : LIGHT_STATE_BYTES;

/** What the weight of a document goes with: its text up to \begin{document}. */
const preambleOf = (text) => {
  const end = text.indexOf("\\begin{document}");
  return crypto.createHash("sha1").update(end < 0 ? text : text.slice(0, end)).digest("hex").slice(0, 16);
};

/** The weights in a file: written beside it first, so a stopped write leaves the old ones. */
const weightsFile = (filePath) => ({
  read: async () => JSON.parse(await fs.promises.readFile(filePath, "utf8")),
  write: async (value) => {
    const beside = `${filePath}.${process.pid}.tmp`;
    await fs.promises.writeFile(beside, JSON.stringify(value));
    await fs.promises.rename(beside, filePath);
  },
});

/**
 * The most pages Live opens of a single file when `availableBytes` are free
 * now: none when not even its first page has room. With no reading of the
 * memory it is the 200 pages.
 * `heldPages`: what Live holds at this moment, of this document (`same`) or
 * of the one this document takes the place of.
 * `stateBytes`: what the engine said one copy of TeX's state takes, if it has.
 */
const wholeDocumentPageLimit = (availableBytes, { heldPages = null, same = false, stateBytes = null } = {}) => {
  const free = Number(availableBytes);
  if (availableBytes === null || !Number.isFinite(free) || free < 0) return LIVE_PREVIEW_PAGE_LIMIT;
  const held = Number.isFinite(heldPages) && heldPages >= 0 ? heldPages : null;
  const pages = same && held !== null
    ? held + Math.floor(free * SHARE / PAGE_BYTES)
    : Math.floor(((free + (held === null ? 0 : HELD_BYTES + HELD_PAGE_BYTES * held)) * SHARE -
      OPEN_BYTES - STATE_COPIES * stateOf(stateBytes)) / PAGE_BYTES);
  return Math.max(0, pages);
};

// The memory the system can hand out now without pushing anything to swap,
// or null: the pages nothing uses and the file cache. Linux and Windows report
// that. macOS reports as free only the pages nothing has touched (0.1 GB of
// 16), and its own share of "free" memory (`memory_pressure`) also counts
// what idle programs hold and it would have to compress or swap: on a 16 GB
// Mac with 7.5 GB in swap that said 10 GB where 3.3 GB were free, and a
// document and another program that took 5.5 GB grew the swap by 1.9 GB. So
// there the pages are added up, as Activity Monitor does: the free ones, the
// file cache and what programs have marked as purgeable. (The pages read ahead
// of a file, "speculative", are among the file-backed: active + inactive +
// speculative is anonymous + file-backed. Added again they said up to 0.2 GB
// too much.)
const AVAILABLE_PAGES = ["Pages free", "Pages purgeable", "File-backed pages"];
const availableFromVmStat = (text) => {
  const size = Number(/page size of (\d+) bytes/.exec(text)?.[1]);
  const counts = AVAILABLE_PAGES.map((name) => Number(new RegExp(`^"?${name}"?:\\s+(\\d+)`, "m").exec(text)?.[1]));
  return size > 0 && counts.every(Number.isFinite) ? counts.reduce((sum, count) => sum + count, 0) * size : null;
};

const readAvailableMemory = async () => {
  try {
    if (process.platform === "darwin") {
      return availableFromVmStat(await new Promise((resolve, reject) => {
        execFile("/usr/bin/vm_stat", [], { timeout: 2_000 }, (error, stdout) => error ? reject(error) : resolve(String(stdout)));
      }));
    }
    if (process.platform === "linux") {
      const kib = /^MemAvailable:\s+(\d+)/m.exec(await fs.promises.readFile("/proc/meminfo", "utf8"))?.[1];
      return kib ? Number(kib) * 1024 : null;
    }
    return os.freemem();
  } catch {
    return null;
  }
};

const readTextFile = (filePath) => fs.promises.readFile(filePath, "utf8");
const MAX_PDF_BYTES = 100 * 1024 * 1024;

const COUNT_TIMEOUT_MS = 10_000;

const readPageCount = async (pdfPath) => {
  const pdfjsPath = require.resolve("pdfjs-dist/legacy/build/pdf.mjs");
  const { getDocument } = await import(pathToFileURL(pdfjsPath).href);
  const loading = getDocument({
    url: pathToFileURL(pdfPath).href,
    disableStream: true,
    disableAutoFetch: true,
    isEvalSupported: false,
    useSystemFonts: true,
  });
  try {
    return (await loading.promise).numPages;
  } finally {
    await loading.destroy();
  }
};

// pdf.js does not come up on Electron's main thread (the open never
// settles); it runs in a worker, as the other PDF readers do. A count that
// does not arrive in time is "unknown": the engine's own report decides then.
const countPdfPages = (pdfPath) => new Promise((resolve, reject) => {
  const worker = new Worker(__filename, { workerData: { livePreviewPageCount: pdfPath } });
  let done = false;
  const finish = (error, pages) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    void worker.terminate();
    error ? reject(error) : resolve(pages);
  };
  const timer = setTimeout(() => finish(new Error("PDF page count timed out")), COUNT_TIMEOUT_MS);
  worker.once("message", (value) => value?.error ? finish(new Error(value.error)) : finish(null, value?.pages));
  worker.once("error", (error) => finish(error));
  worker.once("exit", () => finish(new Error("PDF page count worker exited")));
});

if (!isMainThread && typeof workerData?.livePreviewPageCount === "string") {
  readPageCount(workerData.livePreviewPageCount).then(
    (pages) => parentPort.postMessage({ pages }),
    (error) => parentPort.postMessage({ error: error?.message || String(error) }),
  );
}

class LivePreviewPageLimit {
  constructor({ limit = LIVE_PREVIEW_PAGE_LIMIT, available = readAvailableMemory, now = Date.now,
    countPages = countPdfPages, stat = fs.promises.stat, readText = readTextFile, weights = null } = {}) {
    this.limit = limit;
    this.available = available;
    this.now = now;
    this.reading = null; // { atMs, bytes }: the last reading of the free memory
    // The document the engine has, or had until `releasedMs`: { root, limit,
    // limit0, state0, pages, told, releasedMs }. `limit0` and `state0`: the
    // limit it was let in by and the state that limit counts (null when the
    // limit is not one of memory: no reading, chapter files). `told`: the
    // engine itself has told `pages` under the limit.
    this.held = null;
    // rootPath -> { limit, limit0, state0, pages, told, atMs }: a document
    // that was asked about and may be opened. The engine holds one document
    // and is asked about others meanwhile (a Build of another main file, the
    // document being switched to): their answers are not its record.
    this.answers = new Map();
    // What the engine said one copy of TeX's state takes: rootPath -> bytes.
    this.states = new Map(); // rootPath -> { bytes, preamble, atMs, kept }
    this.preambles = new Map(); // rootPath -> preambleOf its text, as last read
    this.weights = weights; // { read, write }: the states of earlier runs of the app, or null
    this.weightsRead = null;
    this.weightsKept = Promise.resolve();
    // rootPath -> the memory free (a promise) as a document with no Build to
    // tell its length was asked about.
    this.asked = new Map();
    this.readText = readText;
    this.countPages = countPages;
    this.stat = stat;
    this.builds = new Map(); // pdfPath -> { mtimeMs, size, pages }
    this.counting = new Map();
    this.observed = new Map(); // rootPath -> { pages, atMs }
  }

  /** Pages of the newest Build paper known for `rootPath`, or null. */
  async buildPages(rootPath, cachedPaper = null) {
    const papers = [/\.tex$/i.test(rootPath) ? rootPath.replace(/\.tex$/i, ".pdf") : null, cachedPaper]
      .filter((pdfPath) => typeof pdfPath === "string" && pdfPath);
    // Prefer the newest readable paper. Loading pdf.js in a second
    // worker to count an older copy blocks the opening preview.
    const candidates = await Promise.all(papers.map(async file => {
      try { return { file, time: (await this.stat(file)).mtimeMs }; }
      catch { return { file, time: -Infinity }; }
    }));
    candidates.sort((a, b) => b.time - a.time);
    for (const { file } of candidates) {
      const entry = await this.paperPages(file);
      if (entry) return entry;
    }
    return null;
  }

  async paperPages(pdfPath) {
    let stats;
    try { stats = await this.stat(pdfPath); } catch { stats = null; }
    if (!stats?.isFile() || stats.size <= 0 || stats.size > MAX_PDF_BYTES) {
      this.builds.delete(pdfPath);
      this.counting.delete(pdfPath);
      return null;
    }
    const sameFile = (item) => item && item.mtimeMs === stats.mtimeMs && item.size === stats.size;
    const known = this.builds.get(pdfPath);
    if (sameFile(known)) return known;
    const pending = this.counting.get(pdfPath);
    if (sameFile(pending)) return pending.promise;

    const count = { mtimeMs: stats.mtimeMs, size: stats.size };
    this.builds.delete(pdfPath);
    this.counting.set(pdfPath, count);
    count.promise = (async () => {
      try {
        const pages = await this.countPages(pdfPath);
        if (this.counting.get(pdfPath) !== count) return this.builds.get(pdfPath) ?? null;
        if (!Number.isInteger(pages) || pages <= 0) return null;
        const current = await this.stat(pdfPath);
        if (this.counting.get(pdfPath) !== count || !sameFile(current)) return null;
        const entry = { mtimeMs: stats.mtimeMs, size: stats.size, pages };
        this.builds.set(pdfPath, entry);
        return entry;
      } catch {
        return null;
      } finally {
        if (this.counting.get(pdfPath) === count) this.counting.delete(pdfPath);
      }
    })();
    return count.promise;
  }

  /** Whether `pages` are too many for `rootPath` to be opened as a whole. */
  async exceeds(rootPath, pages, opened = null) {
    if (!(pages > 0)) return false;
    // A document in chapter files is whole up to the 200 pages and followed
    // by the chapter past them. A root that cannot be read is taken for one.
    let chapters = true;
    let preamble = null;
    try {
      const text = await this.readText(rootPath);
      chapters = rootUnits(rootPath, text).length > 0;
      preamble = preambleOf(text);
    } catch { /* unreadable */ }
    if (chapters) return pages > this.limit;
    await this.knownStates();
    this.preambles.set(rootPath, preamble);
    const known = this.states.get(rootPath);
    if (known && !(Math.abs(this.now() - known.atMs) <= KEPT_FOR_MS) || known && known.preamble !== null && known.preamble !== preamble) {
      // Weighed long ago, or under another preamble: it is let in as the lightest, and weighed again.
      this.states.delete(rootPath);
      this.keepStates();
    } else if (known && known.preamble === null && preamble !== null) {
      // told before its text was read here: this is the text it goes with
      known.preamble = preamble;
      this.keepStates();
    }
    return pages > await this.wholeLimit(rootPath, pages, opened);
  }

  /** The weights kept by earlier runs of the app, read once. One told in this run stands. */
  knownStates() {
    this.weightsRead ??= (async () => {
      if (!this.weights) return;
      try {
        const kept = (await this.weights.read())?.states;
        for (const [root, entry] of Object.entries(kept && typeof kept === "object" ? kept : {})) {
          if (!(Number.isFinite(entry?.bytes) && entry.bytes > 0) || this.states.has(root)) continue;
          const atMs = Number(entry.atMs) || 0;
          this.states.set(root, { bytes: entry.bytes, kept: entry.bytes, keptAtMs: atMs, atMs,
            preamble: typeof entry.preamble === "string" ? entry.preamble : null });
        }
      } catch { /* none kept, or unreadable: every document is weighed again */ }
    })();
    return this.weightsRead;
  }

  /** Writes the weights for the next run of the app; a write that fails is only a weight not kept. */
  keepStates() {
    if (!this.weights) return;
    this.weightsKept = this.weightsKept.then(async () => {
      await this.knownStates();
      const newest = [...this.states].sort((a, b) => b[1].atMs - a[1].atMs).slice(0, KEPT_STATES);
      await this.weights.write({ version: 1, states: Object.fromEntries(newest.map(([root, { bytes, preamble, atMs }]) =>
        [root, { bytes, preamble, atMs }])) });
      for (const [, entry] of newest) Object.assign(entry, { kept: entry.bytes, keptAtMs: entry.atMs });
    }).catch(() => {});
  }

  availableNow() {
    const atMs = this.now();
    if (!this.reading || !(atMs - this.reading.atMs <= READING_FOR_MS)) {
      this.reading = { atMs, bytes: Promise.resolve().then(() => this.available()).catch(() => null) };
    }
    return this.reading.bytes;
  }

  // The limit of a single file at this moment; a document within it is
  // remembered as the one let in, so that the memory it then takes does not
  // count against it.
  // `opened`: the engine holds it already, opened when `opened.free` was free.
  async wholeLimit(rootPath, pages, opened = null) {
    const stateBytes = this.states.get(rootPath)?.bytes ?? null;
    // What `pages` are let in by, when `free` was read.
    const letIn = (limit, free, held = pages, told = false) => ({ limit, limit0: limit,
      state0: free === null ? null : stateOf(stateBytes), pages: held, told });
    if (opened) {
      // The engine has it, and nothing was answered for it.
      const now = await this.availableNow();
      const readings = [now, opened.free].filter((bytes) => bytes !== null && Number.isFinite(bytes));
      const free = readings.length ? Math.max(...readings) : null;
      const limit = wholeDocumentPageLimit(free, { stateBytes });
      if (pages <= limit) this.held = { root: rootPath, ...letIn(limit, free, pages, true), releasedMs: null };
      return limit;
    }
    const quick = this.record(rootPath);
    const free = quick && pages <= quick.limit ? null : await this.availableNow();
    const known = this.record(rootPath);
    const live = known !== null && known === this.held && known.releasedMs === null;
    if (known && pages <= known.limit) {
      // Let go of a moment ago and asked about again: it is on its way back.
      if (known === this.held && !live) this.answer(rootPath, { ...known, releasedMs: undefined }, known.releasedMs);
      return known.limit;
    }
    // Past its limit. Pages the engine told under it have grown; pages it never
    // told under it (the Build's count was short, or the state is heavier than
    // the document was let in for) are the document as it was opened, and stay
    // only if what they left free would take the whole of it once more.
    const within = known !== null && known.told && known.pages <= known.limit;
    const other = this.held && this.held.root !== rootPath && this.held.releasedMs === null ? this.held : null;
    const limit = wholeDocumentPageLimit(free, { heldPages: within ? known.pages : other ? other.pages : null, same: within, stateBytes });
    if (pages <= limit) {
      const given = letIn(limit, free, within ? known.pages : pages, within);
      if (live) Object.assign(this.held, given);
      else this.answer(rootPath, given);
    }
    return limit;
  }

  /**
   * What stands for `rootPath`: the engine's record while it has the document
   * and for a minute after it let go, else an answer given within the last
   * minute. An older answer is dropped: it is asked again.
   */
  record(rootPath) {
    const held = this.held;
    if (held?.root === rootPath && (held.releasedMs === null || this.now() - held.releasedMs <= RELEASED_FOR_MS)) return held;
    const answer = this.answers.get(rootPath);
    if (answer && this.now() - answer.atMs <= RELEASED_FOR_MS) return answer;
    this.answers.delete(rootPath);
    return null;
  }

  answer(rootPath, { limit, limit0, state0, pages, told }, atMs = this.now()) {
    this.answers.delete(rootPath);
    this.answers.set(rootPath, { limit, limit0, state0, pages, told, atMs });
    for (const root of this.answers.keys()) {
      if (this.answers.size <= ASKED_ROOTS) break;
      this.answers.delete(root);
    }
  }

  /**
   * The engine has `rootPath`, or is being given it. The answer it is opened
   * on stands however long the open takes; a document let go of longer ago
   * than a minute, with no answer since, is measured as one being opened.
   */
  taken(rootPath) {
    const held = this.held;
    if (held?.root === rootPath && held.releasedMs === null) {
      this.answers.delete(rootPath);
      return true;
    }
    const answer = this.answers.get(rootPath);
    if (answer) {
      this.answers.delete(rootPath);
      const { atMs, ...record } = answer;
      this.held = { root: rootPath, ...record, releasedMs: null };
      return true;
    }
    if (held?.root !== rootPath) return false;
    if (this.now() - held.releasedMs > RELEASED_FOR_MS) {
      this.held = null;
      return false;
    }
    held.releasedMs = null;
    return true;
  }

  /**
   * The engine told what one copy of TeX's state takes for `rootPath`: its
   * limit is what it would have been let in by with that state.
   */
  weigh(rootPath, stateBytes) {
    if (!(Number.isFinite(stateBytes) && stateBytes > 0)) return;
    const known = this.states.get(rootPath);
    const entry = { bytes: stateBytes, preamble: this.preambles.get(rootPath) ?? known?.preamble ?? null,
      atMs: this.now(), kept: known?.kept ?? null, keptAtMs: known?.keptAtMs ?? null };
    this.states.set(rootPath, entry);
    if (entry.kept === null || Math.abs(stateBytes - entry.kept) > entry.kept * SAME_STATE ||
        entry.preamble !== (known?.preamble ?? null) || !(Math.abs(entry.atMs - entry.keptAtMs) <= KEPT_AGAIN_MS)) this.keepStates();
    // From the limit and the state it was let in by, each time: the engine's
    // figure creeps up by kilobytes, and no reading may cost a page of its own.
    for (const given of [this.held?.root === rootPath ? this.held : null, this.answers.get(rootPath)]) {
      if (!given || given.state0 === null || given.state0 === undefined) continue;
      given.limit = Math.max(0, Math.floor(given.limit0 + STATE_COPIES * (given.state0 - stateBytes) / PAGE_BYTES));
    }
  }

  /** Live let go of its document: the engine stopped. */
  released() {
    if (this.held && this.held.releasedMs === null) this.held.releasedMs = this.now();
  }

  /** The engine is given `rootPath` to open, or has opened it. */
  holding(rootPath) {
    this.taken(path.resolve(rootPath));
  }

  /**
   * The engine reports `pages` for `rootPath`, and what one copy of TeX's
   * state takes (`stateBytes`) once it knows; true when that is past the limit.
   */
  async observe(rootPath, pages, atMs = Date.now(), stateBytes = null) {
    if (!rootPath || !Number.isInteger(pages)) return false;
    const key = path.resolve(rootPath);
    await this.knownStates();
    this.weigh(key, stateBytes);
    // A document nothing was asked about, or let go of long ago, is one being
    // opened: measured by the memory free when it was asked for, if that is known.
    const opened = this.taken(key) ? null : { free: await (this.asked.get(key) ?? null) };
    this.asked.delete(key);
    // No page yet: the pages it was let in with are the ones the state is counted for.
    const counted = pages > 0 ? pages : this.held?.root === key ? this.held.pages : 0;
    if (!(counted > 0)) return false;
    if (await this.exceeds(key, counted, opened)) {
      this.observed.set(key, { pages: counted, atMs });
      return true;
    }
    // The engine has this document, whatever it had before.
    if (this.held?.root !== key) this.held = { root: key, limit: this.limit, limit0: this.limit, state0: null, pages: counted, told: false };
    Object.assign(this.held, { pages: counted, told: this.held.told || pages > 0, releasedMs: null });
    return false;
  }

  async check(rootPath, cachedPaper = null) {
    if (!rootPath) return { limited: false, pages: null };
    const key = path.resolve(rootPath);
    const build = await this.buildPages(key, cachedPaper);
    // No Build tells its length: it is opened, and measured by this reading when the engine knows.
    if (!build && !this.record(key)) {
      this.asked.delete(key);
      this.asked.set(key, this.availableNow());
      for (const root of this.asked.keys()) {
        if (this.asked.size <= ASKED_ROOTS) break;
        this.asked.delete(root);
      }
    }
    const observed = this.observed.get(key);
    if (observed && build && build.mtimeMs > observed.atMs) this.observed.delete(key);
    else if (observed && await this.exceeds(key, observed.pages)) {
      return { limited: true, pages: observed.pages, ...(build ? {} : { unbuilt: true }) };
    }
    if (build && await this.exceeds(key, build.pages)) return { limited: true, pages: build.pages };
    return { limited: false, pages: build?.pages ?? null };
  }
}

module.exports = { LivePreviewPageLimit, LIVE_PREVIEW_PAGE_LIMIT, wholeDocumentPageLimit, readAvailableMemory, availableFromVmStat, countPdfPages, weightsFile };
