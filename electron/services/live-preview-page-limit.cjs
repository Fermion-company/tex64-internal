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
 */

const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const LIVE_PREVIEW_PAGE_LIMIT = 200;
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
  constructor({ limit = LIVE_PREVIEW_PAGE_LIMIT, countPages = countPdfPages, stat = fs.promises.stat } = {}) {
    this.limit = limit;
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

  /** The engine reports `pages` for `rootPath`; true when that is past the limit. */
  observe(rootPath, pages, atMs = Date.now()) {
    if (!rootPath || !Number.isInteger(pages) || pages <= this.limit) return false;
    this.observed.set(path.resolve(rootPath), { pages, atMs });
    return true;
  }

  async check(rootPath, cachedPaper = null) {
    if (!rootPath) return { limited: false, pages: null };
    const key = path.resolve(rootPath);
    const build = await this.buildPages(key, cachedPaper);
    const observed = this.observed.get(key);
    if (observed && build && build.mtimeMs > observed.atMs) this.observed.delete(key);
    else if (observed) return { limited: true, pages: observed.pages, ...(build ? {} : { unbuilt: true }) };
    if (build && build.pages > this.limit) return { limited: true, pages: build.pages };
    return { limited: false, pages: build?.pages ?? null };
  }
}

module.exports = { LivePreviewPageLimit, LIVE_PREVIEW_PAGE_LIMIT, countPdfPages };
