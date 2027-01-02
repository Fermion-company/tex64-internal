"use strict";

// Real-time preview engine host (beta). Spawns the TDOM engine's server.js
// (a resident, incremental LuaLaTeX runtime — sibling repo `tdom-engine`) as a
// child Node process and proxies document pushes to it over local HTTP. TDOM
// owns compilation only; TeX64 reads canonical PDF bytes back into its normal
// PDF viewers instead of embedding the engine's preview UI.
//
// Use the engine bundled with this app when available. Development can
// explicitly select a live checkout with TDOM_ENGINE_DIR; an unrelated old
// checkout in the user's home must not replace the bundled engine.

const fs = require("node:fs");
const crypto = require("node:crypto");

// The ceiling of resident checkpoints an engine is started with (see
// buildSpawnEnv): as many as a quarter of the memory free at that moment
// carries, at the 150 MB a dormant checkpoint comes to hold (100–200 MB each
// on a 316-page book). Never under the 8 every machine has had, nor over the
// 48 the largest were given. With no reading at all it is the least.
// (By installed memory it was 12, 24 and 48 from 12, 24 and 48 GB: what this
// gives when a little under half of such a machine is free. With 2.5 GB
// free, 12 of them and the 2 GB of the active roots were more than there was.)
const CHECKPOINT_SHARE = 1 / 4;
const CHECKPOINT_BYTES = 150 * 2 ** 20;
const MIN_CHECKPOINT_CEILING = 8;
const MAX_CHECKPOINT_CEILING = 48;
const checkpointCeilingFor = (availableBytes) => {
  const free = Number(availableBytes);
  if (availableBytes === null || availableBytes === undefined || !Number.isFinite(free) || free < 0) {
    return String(MIN_CHECKPOINT_CEILING);
  }
  return String(Math.max(MIN_CHECKPOINT_CEILING,
    Math.min(MAX_CHECKPOINT_CEILING, Math.floor(free * CHECKPOINT_SHARE / CHECKPOINT_BYTES))));
};
const path = require("node:path");
const http = require("node:http");
const net = require("node:net");
const { spawn } = require("node:child_process");
const { NO_FILE_ACCESS } = require("./engine-dir.cjs");
const { extendTexlivePath, findCommandInDirs } = require("./texlive-paths.cjs");
const { getPopplerRuntime } = require("./poppler-runtime.cjs");
const { loadPersistedCanonicalBuild } = require("./build/canonical-build-candidate.cjs");
const { loadPreviewCacheCandidate } = require("./build/preview-cache.cjs");
const { LivePreviewPageLimit, weightsFile } = require("./live-preview-page-limit.cjs");
const { firstPaper, keptPaper, awaitFinishedPaper, OpeningPaper } = require("./tdom-opening-paper.cjs");
const { LivePreviewWindow } = require("./live-preview-window.cjs");

// Off the tdom dev default (4633) so a manually run `npm start` in the
// checkout and the embedded engine don't race for the same port.
const DEFAULT_PORT = 4646;
// First boot compiles the fork shim with cc and boots a resident lualatex —
// noticeably slower than a plain HTTP server coming up.
const DEFAULT_START_TIMEOUT_MS = 90_000;
// Opening a real document includes its first canonical LuaLaTeX build. Large
// projects legitimately take several minutes, independently of process boot.
const DEFAULT_DOCUMENT_OPEN_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_BUILD_LEASE_TTL_MS = 11 * 60 * 1000;
const CANONICAL_BUILD_ADOPTION_TTL_MS = 15 * 60 * 1000;
const BUILD_LEASE_ACQUIRE_TIMEOUT_MS = 1_500;
const BUILD_LEASE_PROBE_TTL_MS = 5_000;
const BUILD_IMPORT_LEASE_WAIT_MS = 5 * 60 * 1000;
const BUILD_LEASE_REQUEST_TIMEOUT_MS = 2_000;
const MARKER = "server.js";

const beforeBuildDeadline = async (pending, deadline) => {
  let timer;
  try {
    return await Promise.race([pending, new Promise(resolve => {
      timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()));
    })]);
  } finally { clearTimeout(timer); }
};

const isPortAvailable = (port) => new Promise((resolve) => {
  const server = net.createServer();
  server.unref();
  server.once("error", () => resolve(false));
  server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
});

const findAvailablePort = async (preferred = DEFAULT_PORT) => {
  if (preferred !== 0 && await isPortAvailable(preferred)) return preferred;
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => port ? resolve(port) : reject(new Error("could not allocate a TDOM port")));
    });
  });
};

const requestJson = (url, { method = "GET", body, timeoutMs = 5_000, agent } = {}) =>
  new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request(url, {
      method,
      ...(agent ? { agent } : {}),
      headers: payload ? { "Content-Type": "application/json", "Content-Length": payload.length } : {},
    }, (res) => {
      const chunks = [];
      // A peer can disappear after sending headers but before a complete JSON
      // body. Surface that as an uncertain transport failure so an /open
      // retry can reuse its logical request id.
      res.on("error", reject);
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        if ((res.statusCode || 500) >= 400) {
          const error = new Error(`tdom request failed (${res.statusCode}): ${text}`);
          error.code = "TDOM_HTTP_ERROR";
          error.statusCode = res.statusCode || 500;
          try { error.response = JSON.parse(text); } catch { error.response = null; }
          return reject(error);
        }
        try { resolve(JSON.parse(text)); } catch {
          const error = new Error("tdom returned invalid JSON");
          error.code = "TDOM_INVALID_JSON";
          reject(error);
        }
      });
    });
    const timer = setTimeout(() => {
      const error = new Error("tdom request timed out");
      error.code = "TDOM_REQUEST_TIMEOUT";
      req.destroy(error);
    }, timeoutMs);
    req.once("close", () => clearTimeout(timer));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });

// Stream requests (/edit with the stream the last /open began) go out one
// at a time in the order they were made: the engine applies each range to
// the text the one before left. The engine answers on accepting them, not on
// typesetting them, so one at a time costs a local round trip per request.
// A fresh connection each: a reused one the engine closed while idle would
// drop a request whose arrival is then unknown.
const createEditAgent = () => new http.Agent({ keepAlive: false, maxSockets: 1 });
const EDIT_ACCEPT_TIMEOUT_MS = 120_000;

const isWithin = (root, candidate) => {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel));
};

const openSnapshotSignature = (snapshot) => {
  const hash = crypto.createHash("sha256");
  const add = (value) => {
    const text = value == null ? "" : String(value);
    hash.update(String(Buffer.byteLength(text, "utf8")));
    hash.update(":");
    hash.update(text);
    hash.update(";");
  };
  add(snapshot.source);
  add(snapshot.filePath);
  add(snapshot.projectRoot);
  const overlays = [...snapshot.overlays].sort(([left], [right]) => left.localeCompare(right));
  add(overlays.length);
  for (const [filePath, text] of overlays) {
    add(filePath);
    add(text);
  }
  return hash.digest("hex");
};

const openFailureIsDefinitive = (error) =>
  error?.code === "TDOM_HTTP_ERROR" || error?.code === "TDOM_INVALID_JSON";

class TdomEngineService {
  constructor(options = {}) {
    const envDir = typeof process.env.TDOM_ENGINE_DIR === "string" && process.env.TDOM_ENGINE_DIR.trim()
      ? process.env.TDOM_ENGINE_DIR.trim()
      : typeof process.env.TEX64_TDOM_ENGINE_DIR === "string"
        ? process.env.TEX64_TDOM_ENGINE_DIR.trim()
        : "";
    const pathExists = options.existsSync || fs.existsSync;
    this.fileAccess = options.fileAccess || NO_FILE_ACCESS;
    this.resourcesPath = options.resourcesPath || null;
    this.envEngineDir = envDir;
    this.explicitEngineDir = options.engineDir;
    const unpackedVendoredDir = options.resourcesPath
      ? path.join(options.resourcesPath, "app.asar.unpacked", "Resources", "tdom-engine")
      : null;
    this.vendoredDir = options.vendoredDir
      || (unpackedVendoredDir && pathExists(path.join(unpackedVendoredDir, MARKER))
        ? unpackedVendoredDir
        : options.resourcesPath ? path.join(options.resourcesPath, "tdom-engine") : null);
    const directHostWebRoot = options.resourcesPath
      ? path.join(options.resourcesPath, "web")
      : null;
    const unpackedHostWebRoot = options.resourcesPath
      ? path.join(options.resourcesPath, "app.asar.unpacked", "Resources", "web")
      : null;
    // The engine is an external process and cannot read Electron's virtual
    // app.asar. Packaged builds expose only the MathLive/WYSIWYG files needed
    // by the formula editor; development uses Resources/web directly.
    this.hostWebRoot = options.hostWebRoot ||
      (unpackedHostWebRoot && pathExists(unpackedHostWebRoot)
        ? unpackedHostWebRoot
        : directHostWebRoot);
    this.workDir = options.workDir
      || (options.userDataPath ? path.join(options.userDataPath, "tdom-work") : null);
    this.preferredPort = options.port ?? DEFAULT_PORT;
    this.startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
    this.documentOpenTimeoutMs = options.documentOpenTimeoutMs ?? DEFAULT_DOCUMENT_OPEN_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? 150;
    this.spawnImpl = options.spawnImpl || spawn;
    this.existsSync = pathExists;
    const resolved = this.resolveDirectory();
    this.engineDir = resolved.dir;
    this.needsAccess = resolved.needsAccess;
    this.proc = null;
    this.startPromise = null;
    this.lifecycleGeneration = 0;
    this.port = null;
    this.state = "stopped";
    this.lastError = null;
    this.stderrTail = [];
    this.opened = false;
    this.lastPath = null;
    this.lastProjectRoot = null;
    this.lastSessionKey = null;
    this.diskRoot = null;
    // { id, seq }: the engine's edit stream for the open document
    this.stream = null;
    this.editAgent = null;
    // The renderer's last full push; edits made before it are in its snapshot.
    this.syncId = 0;
    // Pushes and edits that are still to reach the stream, in call order.
    this.streamOps = 0;
    // Completed /open requests: an edit queued behind one was typed while
    // the document was opening.
    this.openCount = 0;
    // The chapters a window hands the engine emptied. The engine's text of
    // those files is not the editor's, so the editor's ranges into them are
    // not sent; every other file of a windowed document is typed into as usual.
    this.windowHollow = null;
    this.onEngineExit = options.onEngineExit || null;
    // Exact queued snapshot objects only. A source/hash key could outlive its
    // original push and incorrectly acknowledge a later identical root after
    // an unrecorded child input changed.
    this.fulfilledBuildOpenAcks = new WeakMap();
    this.pushQueue = Promise.resolve();
    this.pendingOpenRequest = null;
    this.activeBuildLease = null;
    this.pendingCanonicalBuilds = new Map();
    // Realtime preview stops past a realistic length (live-preview-page-limit.cjs).
    this.pageLimit = options.pageLimit || new LivePreviewPageLimit({
      weights: options.userDataPath ? weightsFile(path.join(options.userDataPath, "tex64-live-weights.json")) : null,
    });
    // Past it, a book that reads its chapters from files keeps Live for the
    // chapter being edited (live-preview-window.cjs).
    this.liveWindow = options.liveWindow || new LivePreviewWindow({
      env: () => ({ ...process.env, PATH: this.buildSpawnEnv().PATH }),
    });
    this.probeRoot = null;
    this.windowedPath = null;
    this.windowUnbuilt = false; // the window's numbers are no Build's; "built": there is one now
    // The Build paper's sheets the engine's viewer shows around the chapter,
    // and the ones it was last told of.
    this.windowOuter = null;
    this.sentOuterKey = null;
    this.loadBuildCache = options.loadBuildCache || loadPreviewCacheCandidate;
    this.pageWatchIntervalMs = options.pageWatchIntervalMs ?? 5_000;
    this.pageWatchTimer = null;
    this.pageLimited = false;
  }

  resolveDirectory() {
    const selected = this.envEngineDir || this.explicitEngineDir;
    if (selected) return { dir: selected, needsAccess: null };
    return { dir: this.vendoredDir, needsAccess: null };
  }

  refreshDirectory() {
    const resolved = this.resolveDirectory();
    this.engineDir = resolved.dir;
    this.needsAccess = resolved.needsAccess;
  }

  isAvailable() {
    if (!this.engineDir) return false;
    return this.fileAccess.probeIfAllowed(this.engineDir,
      () => this.existsSync(path.join(this.engineDir, MARKER))) === true;
  }

  isRunning() { return Boolean(this.proc && this.proc.exitCode === null && !this.proc.killed); }
  get url() { return this.port ? `http://127.0.0.1:${this.port}` : null; }

  getStatus() {
    return { available: this.isAvailable(), running: this.isRunning(), state: this.state,
      url: this.url, engineDir: this.engineDir, needsAccess: this.needsAccess,
      error: this.lastError, pageLimited: this.pageLimited };
  }

  // Whether `rootPath` is past the length Live is offered for, from the
  // paper of its last Build: beside the root, or the copy in the project's
  // Build cache (the output may go to another directory).
  async checkPageLimit(rootPath, projectRoot = null) {
    if (!rootPath) return { limited: false, pages: null };
    let cachedPaper = null;
    if (projectRoot && isWithin(projectRoot, rootPath)) {
      try {
        const cached = await this.loadBuildCache({
          rootPath: projectRoot,
          mainFileName: path.relative(projectRoot, rootPath),
        });
        const paper = cached?.hit ? cached.artifacts?.pdf?.filePath : null;
        if (typeof paper === "string" && paper) cachedPaper = paper;
      } catch { /* no usable cache: the paper beside the root still counts */ }
    }
    return this.pageLimit.check(rootPath, cachedPaper);
  }

  // The same for a document the engine would have to open. One no Build has
  // left a paper of (`unbuilt`) is measured by the text of its chapters: the
  // engine finds the length only at the end of a whole open, minutes later.
  async documentLength(snapshot) {
    const length = await this.checkPageLimit(snapshot.filePath, snapshot.projectRoot);
    if (length.limited || length.pages !== null || !snapshot.projectRoot) return length;
    return this.liveWindow.isLong?.({ rootPath: snapshot.filePath, rootText: snapshot.source, pages: this.pageLimit.limit })
      ? { limited: true, pages: null, unbuilt: true } : length;
  }

  // Whether the document Live follows one chapter of is short after all, by
  // the paper a Build has left since.
  async fitsWhole(snapshot) {
    const paper = await this.pageLimit.paperPages(snapshot.filePath.replace(/\.tex$/i, ".pdf"));
    return Boolean(paper) && !(await this.pageLimit.exceeds(snapshot.filePath, paper.pages)) &&
      !(await this.checkPageLimit(snapshot.filePath, snapshot.projectRoot)).limited;
  }

  // The paper a document starts on while its Live opens (tdom-opening-paper
  // firstPaper). TEX64_REOPEN_PAPER=saved: always the PDF beside the root.
  // Past the page limit Live follows one chapter, and the paper it kept is
  // that chapter alone, under page numbers of its own: such a document starts
  // on its Build's PDF, whose sheets Live puts around the chapter.
  async firstPaper(rootPath) {
    const preferSaved = process.env.TEX64_REOPEN_PAPER === "saved" || !!await keptPaper(this.workDir, rootPath) &&
      await this.pageLimit.exceeds(rootPath, (await this.pageLimit.paperPages(rootPath.replace(/\.tex$/i, ".pdf")))?.pages);
    return firstPaper(this.workDir, rootPath, { preferSaved, free: await this.availableMemory() });
  }

  // The memory free at this moment, or null when it cannot be read: the
  // reading the page limit goes by (live-preview-page-limit.cjs), a few
  // seconds old at most.
  async memoryNow() {
    let free = null;
    try { free = await this.pageLimit.availableNow?.() ?? null; }
    catch { /* null */ }
    if (!(typeof free === "number" && Number.isFinite(free) && free >= 0)) return null;
    this.lastAvailable = free;
    return free;
  }

  // The same for the open of a document: a reading that fails is the last
  // one that did not (the next open is measured again); null when there has
  // been none.
  async availableMemory() {
    return await this.memoryNow() ?? this.lastAvailable ?? null;
  }

  // For the renderer: the kept paper's bytes when that is the one to show.
  async keptFirstPaper(payload = {}) {
    const workspaceRoot = typeof payload.workspaceRoot === "string" && path.isAbsolute(payload.workspaceRoot)
      ? path.resolve(payload.workspaceRoot) : null;
    const pdfPath = typeof payload.pdfPath === "string" ? payload.pdfPath : "";
    if (!workspaceRoot || !/\.pdf$/i.test(pdfPath)) return { ok: true };
    const rootPath = path.resolve(workspaceRoot, pdfPath.replace(/\.pdf$/i, ".tex"));
    if (!isWithin(workspaceRoot, rootPath)) return { ok: true };
    const { kept } = await this.firstPaper(rootPath);
    // (the paper a click on that viewer is on: keptSourceMap)
    this.keptShown = kept ? { rootPath, sha256: kept.sha256 } : null;
    // (the viewer starts over: the paper of an earlier open is not on it)
    if (this.openingShown?.rootPath === rootPath) this.openingShown = null;
    return kept ? { ok: true, data: kept.bytes.toString("base64"), sha256: kept.sha256 } : { ok: true };
  }

  // The source map of the kept paper a viewer was given for `pdfPath` (the
  // PDF beside the root, absolute), for a click on it: the last Build's map
  // is of another paper. Null once another paper was kept in its place.
  //   { pdf, canon, root }: the kept PDF (its map lies beside it), the name
  //   that map has for the root file (null: the file's own), the root file
  async keptSourceMap(pdfPath) {
    const shown = this.keptShown;
    if (!shown || typeof pdfPath !== "string" || shown.rootPath !== pdfPath.replace(/\.pdf$/i, ".tex")) return null;
    const named = await keptPaper(this.workDir, shown.rootPath);
    return named?.sha256 === shown.sha256 ? { pdf: named.file, canon: named.canon, root: shown.rootPath } : null;
  }

  // The paper a viewer has for `pdfPath` is the one the engine finished while
  // it still opened the document (push: snapshot.finished). No source map
  // answers for it: the engine's own is asked through Live, once Live stands
  // there. A click on it is left unanswered rather than reported as a failure.
  showsOpeningPaper(pdfPath) {
    const shown = this.openingShown;
    return !!shown && typeof pdfPath === "string" && shown.rootPath === pdfPath.replace(/\.pdf$/i, ".tex");
  }

  // The chapter of a document past the limit that Live can still follow: the
  // other chapter files are handed to the engine empty, as overlays, and the
  // user's own unsaved buffers of those files are left out with them.
  // `unbuilt`: also when there is no paper beside the root.
  async applyLiveWindow(snapshot, payload, generation, unbuilt = false) {
    const rootPath = snapshot.filePath;
    if (!rootPath || !snapshot.projectRoot || !/\.tex$/i.test(rootPath)) return null;
    // the window is cut to the paper beside the root: its auxiliary files are what the probe reads
    const paper = await this.pageLimit.paperPages(rootPath.replace(/\.tex$/i, ".pdf"));
    this.assertLifecycle(generation);
    if (paper ? paper.pages <= this.pageLimit.limit : !unbuilt) return null;
    // The chapter in front now, which a push still waiting in the queue may
    // have named: opening a book in the chapter the user has left costs the
    // whole start of the chapter they are in. That push brings the texts.
    const inFront = this.fileInFront(snapshot, payload);
    const files = [...new Set([inFront, payload.activePath]
      .filter((file) => typeof file === "string" && file)
      .map((file) => path.resolve(snapshot.projectRoot, file)))];
    const activePath = files.length > 1 ? files : files[0] ?? null;
    // (asked again when it changed before the open: from the push's own texts)
    snapshot.own ??= { source: snapshot.source, overlays: new Map(snapshot.overlays) };
    snapshot.source = snapshot.own.source;
    snapshot.overlays = new Map(snapshot.own.overlays);
    snapshot.windowedFor = inFront;
    this.probeRoot = rootPath;
    const plan = await this.liveWindow.plan({
      rootPath, rootText: snapshot.source, projectRoot: snapshot.projectRoot, activePath, paper, unbuilt: !paper,
      // one whole-document TeX run at a time
      mayProbe: !this.activeBuildLease || this.activeBuildLease.released,
    });
    if (plan?.overlays) {
      for (const [filePath, text] of plan.overlays) snapshot.overlays.set(filePath, text);
      if (typeof plan.rootText === "string") snapshot.source = plan.rootText;
    }
    return plan;
  }

  // Another file came to the front while push `sync` waits for its answer.
  moveInFront({ sync, activePath } = {}) {
    if (this.inFront && sync === this.syncId && typeof activePath === "string") {
      Object.assign(this.inFront, { path: activePath, offset: 0 });
      this.leaveChapter();
    }
  }

  // The engine is opening one chapter and a file of another came to the
  // front: it need not lay the first one out as far as the reader's page
  // (3.5 s for one of two pages) before it hears of the other.
  leaveChapter() {
    const { snapshot } = this.inFlightOpen ?? {};
    const { sessionKey, path: file } = this.inFront ?? {};
    if (!snapshot?.reader || sessionKey !== snapshot.sessionKey || typeof file !== "string" || !file) return false;
    if (snapshot.left) return true;
    const chapter = this.liveWindow.chapterOf?.(snapshot.filePath, path.resolve(snapshot.projectRoot, file));
    if (!chapter || chapter === snapshot.reader) return false;
    snapshot.left = true;
    requestJson(`${this.url}/reader`, { method: "POST", body: { leave: true }, timeoutMs: 2_000 }).catch(() => {});
    return true;
  }

  // Where the reader is in the chapter Live is about to show (its file:
  // `snapshot.reader`): the caret, or the head of the file in front. The
  // engine lays that page out first. The root in front is not the text the
  // engine has of it, and shows no page of its own: the chapter's head.
  readerPlace(snapshot) {
    const { sessionKey, path: file, offset } = this.inFront ?? {};
    if (!snapshot.reader || sessionKey !== snapshot.sessionKey || typeof file !== "string" || !file) return null;
    const filePath = path.resolve(snapshot.projectRoot, file);
    if (filePath === snapshot.filePath) return { filePath: snapshot.reader, offset: 0 };
    return { filePath, offset: Number(offset) >= 0 ? Number(offset) : 0 };
  }

  // The caret moved, or something was typed, while the engine opens one.
  moveReader(file, offset) {
    const { snapshot } = this.inFlightOpen ?? {};
    if (!this.inFront || typeof file !== "string" || !file || !(Number(offset) >= 0)) return;
    Object.assign(this.inFront, { path: file, offset: Number(offset) });
    if (this.leaveChapter()) return;
    const reader = snapshot ? this.readerPlace(snapshot) : null;
    if (reader) requestJson(`${this.url}/reader`, { method: "POST", body: reader, timeoutMs: 2_000 }).catch(() => {});
  }

  fileInFront(snapshot, payload) {
    return this.inFront?.sessionKey === snapshot.sessionKey ? this.inFront.path : payload.activePath;
  }

  // The document's length is only known to the engine when no Build has left
  // a paper, and it changes as the user writes. Ask now and then; past the
  // limit the engine is stopped and the next push answers `limited`.
  schedulePageWatch() {
    if (this.pageWatchTimer || !(this.pageWatchIntervalMs > 0)) return;
    this.pageWatchTimer = setTimeout(async () => {
      this.pageWatchTimer = null;
      const rootPath = this.lastPath;
      const generation = this.lifecycleGeneration;
      if (!rootPath || !this.isRunning() || this.state !== "ready") return;
      try {
        const status = await requestJson(`${this.url}/status`, { timeoutMs: 2_000 });
        const current = generation === this.lifecycleGeneration && rootPath === this.lastPath &&
          this.pendingOpenRequest === null;
        const pages = Math.max(Number(status?.canonical?.pageCount) || 0, Number(status?.residentPages) || 0);
        // (what one copy of TeX's state takes, once the engine has measured it)
        const state = Number(status?.memory?.heapKb) * 1024 || null;
        if (current && await this.pageLimit.observe(rootPath, pages, undefined, state) &&
            generation === this.lifecycleGeneration && rootPath === this.lastPath && this.pendingOpenRequest === null) {
          this.stop();
          this.pageLimited = true;
          this.onEngineExit?.({ pageLimited: true });
          return;
        }
      } catch { /* a busy engine answers the next round */ }
      if (generation === this.lifecycleGeneration) this.schedulePageWatch();
    }, this.pageWatchIntervalMs);
    this.pageWatchTimer.unref?.();
  }

  async applyActiveBuildLease({ timeoutMs = BUILD_LEASE_REQUEST_TIMEOUT_MS, ttlMs = null } = {}) {
    const lease = this.activeBuildLease;
    if (
      !lease ||
      lease.released ||
      lease.token ||
      !this.isRunning() ||
      this.state !== "ready" ||
      !this.url
    ) {
      return lease?.response ?? null;
    }
    if (lease.applyPromise) return lease.applyPromise;
    const remainingMs = lease.expiresAt
      ? Math.max(1_000, lease.expiresAt - Date.now())
      : lease.ttlMs;
    const pending = requestJson(`${this.url}/canonical/build-lease/acquire`, {
      method: "POST",
      body: {
        requestId: lease.requestId,
        projectRoot: lease.projectRoot,
        mainFile: lease.mainFile,
        ttlMs: Math.min(ttlMs ?? (lease.compatibility === false ? lease.ttlMs : BUILD_LEASE_PROBE_TTL_MS), remainingMs),
      },
      timeoutMs,
    }).then((response) => {
      // Keep a token even if release began while this request was in flight;
      // releaseBuildLease awaits the same promise and must return that remote
      // lease instead of leaving authority paused until its watchdog fires.
      lease.response = response;
      if (response?.ok === true && typeof response.token === "string" && response.token) {
        lease.token = response.token;
      }
      return response;
    }).catch((error) => {
      const response = error?.response && typeof error.response === "object"
        ? { ...error.response, statusCode: error.statusCode }
        : {
            ok: false,
            statusCode: error?.statusCode ?? null,
            transportCode: error?.code ?? "TDOM_REQUEST_FAILED",
          };
      if (
        response.statusCode === 503 &&
        response.reason === "preview-work-settling" &&
        response.requestId === lease.requestId &&
        typeof response.token === "string" &&
        /^[0-9a-f-]{36}$/i.test(response.token)
      ) {
        // This token proves the remote gate is already active, but Build may
        // start only after a later 200 response. Retain it solely so cancel
        // can release a lease whose settling response arrived in flight.
        lease.cleanupToken = response.token;
      }
      lease.response = response;
      return response;
    }).finally(() => {
      if (lease.applyPromise === pending) lease.applyPromise = null;
    });
    lease.applyPromise = pending;
    return pending;
  }

  async runOutsideBuildLease(action, generation = this.lifecycleGeneration) {
    // Keep the final lease check and the request/start call in one JavaScript
    // turn. A Build cannot slip between them and launch a cold canonical job.
    while (this.activeBuildLease && !this.activeBuildLease.released) {
      const lease = this.activeBuildLease;
      lease.previewWait ??= Promise.race([
        lease.releasePromise,
        new Promise(resolve => { lease.wakePreview = resolve; }),
      ]);
      await lease.previewWait;
      this.assertLifecycle(generation);
    }
    this.assertLifecycle(generation);
    return action();
  }

  async acquireBuildLease(payload = {}) {
    // The import of an earlier Build holds the same reservation while the
    // engine opens the document with it (minutes for a book). A Build the
    // user starts meanwhile outranks it, its own result replaces that one:
    // refusing it here showed "Build could not reserve the TeX engine" right
    // after reopening a project whose saved Build was being taken over.
    if (this.activeBuildLease && !this.activeBuildLease.released &&
        this.activeBuildLease.deferredImport === true && payload.deferredImport !== true) {
      await this.releaseBuildLease(this.activeBuildLease);
    }
    if (this.activeBuildLease && !this.activeBuildLease.released) {
      const error = new Error("TDOM heavy work is already reserved by another Build.");
      error.code = "TDOM_BUILD_LEASE_UNAVAILABLE";
      throw error;
    }
    const ttlMs = DEFAULT_BUILD_LEASE_TTL_MS;
    let resolveRelease;
    const lease = {
      requestId: crypto.randomUUID(),
      projectRoot: typeof payload.projectRoot === "string" ? path.resolve(payload.projectRoot) : "",
      mainFile: typeof payload.mainFile === "string" ? payload.mainFile : "",
      ttlMs,
      expiresAt: null,
      token: null,
      cleanupToken: null,
      response: null,
      applyPromise: null,
      released: false,
      releasePromise: new Promise((resolve) => { resolveRelease = resolve; }),
      resolveRelease,
      expiryTimer: null,
      bootstrapOpen: this.inFlightOpen ?? null,
    };
    this.activeBuildLease = lease;

    // Do not start TDOM just to reserve CPU. If it is already ready, pause its
    // canonical authority now; otherwise push() inherits this local gate.
    const acquireDeadline = Date.now() + BUILD_LEASE_ACQUIRE_TIMEOUT_MS;
    while (!lease.released) {
      if (payload.isCancelled?.()) {
        await this.releaseBuildLease(lease);
        break;
      }
      if (Date.now() >= acquireDeadline) {
        // Build already stages PDF/SyncTeX and aux in its private output
        // directory. Keep the local open gate, but give up CPU exclusivity
        // rather than waiting for a whole resident document to bootstrap.
        break;
      }
      if (this.state === "starting") {
        await new Promise((resolve) => setTimeout(resolve, 50));
        continue;
      }
      const response = await beforeBuildDeadline(this.applyActiveBuildLease({
        timeoutMs: Math.max(1, acquireDeadline - Date.now()),
        // A lost HTTP reply must not leave authority paused for 11 minutes.
        ttlMs: BUILD_LEASE_PROBE_TTL_MS,
      }), acquireDeadline);
      if (lease.token) {
        const renewed = await beforeBuildDeadline(this.renewCanonicalBuildLease(lease, {
          timeoutMs: Math.max(1, acquireDeadline - Date.now()),
        }), acquireDeadline);
        if (renewed?.renewed !== true) {
          lease.cleanupToken = lease.token;
          lease.token = null;
          lease.response = null;
        }
        break;
      }
      if (!this.isRunning() || this.state !== "ready") break;
      // A current engine can report a bootstrap or another resource lease
      // synchronously. Retry the same request id: its idempotency prevents an
      // uncertain HTTP timeout from creating an orphan lease.
      const reason = typeof response?.reason === "string" ? response.reason : "";
      const retryable =
        response?.retryable === true ||
        response?.statusCode === 409 ||
        response?.statusCode === 503 ||
        (typeof response?.transportCode === "string" &&
          response.transportCode !== "TDOM_HTTP_ERROR") ||
        reason === "resident-bootstrap-active" ||
        reason === "bootstrap-busy" ||
        reason === "lease-busy";
      if (!retryable) {
        // A 404 is the expected compatibility path for an installed app that
        // still has an older optional Live engine.
        if (response?.statusCode === 404) {
          console.warn("[tdom] Build lease is unsupported by this Live engine.");
          break;
        }
        break;
      }
      const retryAfterMs = Math.max(
        50,
        Math.min(1_000, Number(response?.retryAfterMs) || 250)
      );
      await new Promise((resolve) => setTimeout(resolve,
        Math.min(retryAfterMs, Math.max(0, acquireDeadline - Date.now()))));
    }
    lease.compatibility = !lease.token;
    if (!lease.released) {
      lease.expiresAt = Date.now() + ttlMs;
      lease.expiryTimer = setTimeout(() => {
        void this.releaseBuildLease(lease);
      }, ttlMs);
      lease.expiryTimer.unref?.();
    }
    let released = false;
    return {
      requestId: lease.requestId,
      bound: Boolean(lease.token && lease.response?.bound === true),
      adopt: (candidate, snapshot = null) => {
        if (snapshot) lease.pendingSnapshot = snapshot;
        return this.adoptCanonicalBuild(lease, candidate);
      },
      release: async () => {
        if (released) return;
        released = true;
        await this.releaseBuildLease(lease);
      },
    };
  }

  canonicalBuildKey(projectRoot, mainFile) {
    if (typeof projectRoot !== "string" || !path.isAbsolute(projectRoot) ||
        typeof mainFile !== "string" || !mainFile.trim()) return null;
    return `${path.resolve(projectRoot)}\0${mainFile.trim().split(path.sep).join("/")}`;
  }

  rememberCanonicalBuild(lease, candidate) {
    const key = this.canonicalBuildKey(lease?.projectRoot, lease?.mainFile);
    if (key && candidate?.schemaVersion === 1) this.pendingCanonicalBuilds.set(key, candidate);
    return key;
  }

  loadRememberedCanonicalBuild(projectRoot, mainFile) {
    const key = this.canonicalBuildKey(projectRoot, mainFile);
    if (!key) return null;
    return this.pendingCanonicalBuilds.get(key) ?? null;
  }

  // A Build from an earlier app lifetime, from the project's preview cache.
  // The engine assumes TeX-system inputs stable only within one lifetime, so
  // the cache carries a toolchain fingerprint and a changed one keeps the
  // paper last-good (canonical-build-candidate.cjs). Without it the first
  // open of a large document waits for a full canonical compile
  // (tex64-internal #83: 3 passes, about 4 minutes on 316 pages).
  async loadPersistedCanonicalBuild(projectRoot, mainFile) {
    if (!this.canonicalBuildKey(projectRoot, mainFile)) return null;
    try {
      const { candidate, reason } = await loadPersistedCanonicalBuild({
        rootPath: projectRoot,
        mainFileName: mainFile,
      });
      if (!candidate && reason && reason !== "cache-missing" && reason !== "cache-empty") {
        console.info("[tdom] Cached Build not used as canonical:", reason);
      }
      return candidate?.schemaVersion === 1 ? candidate : null;
    } catch (error) {
      console.warn("[tdom] Cached Build could not be read:", error?.message ?? error);
      return null;
    }
  }

  async renewCanonicalBuildLease(lease, { timeoutMs = BUILD_LEASE_REQUEST_TIMEOUT_MS } = {}) {
    if (!lease?.token || !this.isRunning() || this.state !== "ready" || !this.url) {
      return { ok: false, renewed: false, reason: "build-lease-unavailable" };
    }
    try {
      return await requestJson(`${this.url}/canonical/build-lease/renew`, {
        method: "POST",
        body: { requestId: lease.requestId, token: lease.token, ttlMs: 900_000 },
        timeoutMs,
      });
    } catch (error) {
      return {
        ok: false,
        renewed: false,
        reason: error?.response?.reason || error?.code || "build-lease-renew-failed",
      };
    }
  }

  extendLocalBuildLeaseForAdoption(lease) {
    if (!lease || lease.released || this.activeBuildLease !== lease) return false;
    clearTimeout(lease.expiryTimer);
    lease.expiresAt = Date.now() + CANONICAL_BUILD_ADOPTION_TTL_MS;
    lease.expiryTimer = setTimeout(() => {
      void this.releaseBuildLease(lease);
    }, CANONICAL_BUILD_ADOPTION_TTL_MS);
    lease.expiryTimer.unref?.();
    return true;
  }

  // Tell the engine which sheets of the Build paper stand around the
  // document it holds, or that none do. An engine without the endpoint
  // simply shows the chapter alone.
  async syncOuterPaper() {
    const outer = this.windowOuter;
    const key = outer ? JSON.stringify(outer) : "";
    if (key === (this.sentOuterKey ?? "") || !this.isRunning() || this.state !== "ready") return;
    try {
      await requestJson(`${this.url}/outer`, { method: "POST", body: outer ?? { clear: true }, timeoutMs: 5_000 });
      this.sentOuterKey = key;
    } catch (error) {
      console.info("[tdom] outer paper not set:", error?.message ?? error);
    }
  }

  rememberOpenedSnapshot(snapshot) {
    // an open of another document drops the engine's outer paper
    this.sentOuterKey = null;
    this.opened = true;
    this.lastPath = snapshot.filePath;
    this.pageLimit.holding?.(snapshot.filePath);
    this.lastProjectRoot = snapshot.projectRoot;
    this.lastSessionKey = snapshot.sessionKey;
  }

  consumeFulfilledBuildOpen(snapshot) {
    if (!this.fulfilledBuildOpenAcks.has(snapshot)) return null;
    const srcRev = this.fulfilledBuildOpenAcks.get(snapshot);
    this.fulfilledBuildOpenAcks.delete(snapshot);
    return { fulfilled: true, srcRev };
  }

  async openAfterBuildLease(snapshot) {
    return this.runOutsideBuildLease(async () => {
      // Waiting for the lease may itself have opened this exact snapshot with
      // the successful Build candidate. Acknowledge that one operation rather
      // than starting a second /open which would replace the adopted paper.
      const fulfilled = this.consumeFulfilledBuildOpen(snapshot);
      if (fulfilled) return fulfilled;
      const opened = await this.openDocument(snapshot);
      return { fulfilled: false, opened, srcRev: opened?.report?.srcRev };
    });
  }

  async adoptCanonicalBuild(lease, candidate) {
    const generation = this.lifecycleGeneration;
    const key = this.rememberCanonicalBuild(lease, candidate);
    if (!key || lease?.released || this.activeBuildLease !== lease) {
      return { adopted: false, reason: "build-lease-unavailable" };
    }
    // A successful Build can finish near the original 11-minute watchdog.
    // Give a cold process enough local ownership to boot, acquire its remote
    // lease and perform the required 15-minute renewal before /open.
    const builtRoot = path.resolve(lease.projectRoot, lease.mainFile);
    // Live follows one chapter by guessed numbers, and this Build has the
    // real ones (or the whole document is short): the next edit asks for them.
    const guessed = this.windowedPath === builtRoot && this.windowUnbuilt;
    if (guessed) this.windowUnbuilt = "built";
    if (guessed || (await this.checkPageLimit(builtRoot, lease.projectRoot)).limited) {
      return { adopted: false, deferred: true, reason: "live-preview-page-limit" };
    }
    if (lease.released || this.activeBuildLease !== lease) {
      return { adopted: false, reason: "build-lease-unavailable" };
    }
    this.extendLocalBuildLeaseForAdoption(lease);
    const bootstrapOpen = lease.bootstrapOpen;
    const openingSnapshot = bootstrapOpen?.snapshot;
    const matchingOpen = openingSnapshot?.projectRoot === lease.projectRoot &&
      openingSnapshot?.filePath === path.resolve(lease.projectRoot, lease.mainFile);
    const snapshot = lease.pendingSnapshot ?? (matchingOpen ? openingSnapshot : null);
    this.assertLifecycle(generation);
    const liveRequested = snapshot || (this.lastProjectRoot === lease.projectRoot &&
      this.lastPath === path.resolve(lease.projectRoot, lease.mainFile));
    if (!liveRequested) return { adopted: false, deferred: true, reason: "live-preview-not-requested" };
    if (bootstrapOpen) {
      // This /open started before Build's local gate. Let it finish once;
      // reopening here would repeat the entire book bootstrap.
      // It may still be waiting at the server's lease gate if acquire won
      // the HTTP race. Keep our local gate but free that remote bootstrap.
      await this.releaseRemoteBuildLease(lease);
      await Promise.race([bootstrapOpen.promise.catch(() => {}), lease.releasePromise]);
      if (lease.released) return { adopted: false, reason: "build-lease-unavailable" };
    }
    if (lease.compatibility) {
      if (lease.applyPromise) await Promise.race([lease.applyPromise, lease.releasePromise]);
      if (lease.released) return { adopted: false, reason: "build-lease-unavailable" };
      // A short probe may have granted after our HTTP deadline, then expired.
      // Reacquire its idempotent request before trusting an adoption identity.
      lease.cleanupToken = lease.token || lease.cleanupToken;
      lease.token = null;
      lease.response = null;
    }
    if (liveRequested && this.isRunning() && this.state === "ready") {
      // Deadline fallback has no authority identity. Reacquire after Build,
      // while bootstrap continues normally, before validating any PDF.
      while (!lease.released && !lease.token) {
        const response = await this.applyActiveBuildLease();
        if (lease.token || response?.statusCode === 404 || !this.isRunning()) break;
        if (response?.statusCode !== 409 && response?.statusCode !== 503) break;
        await Promise.race([
          new Promise(resolve => setTimeout(resolve, 250)), lease.releasePromise,
        ]);
      }
      if (lease.released) return { adopted: false, reason: "build-lease-unavailable" };
    }
    const sameActiveDocument = this.isRunning() && this.state === "ready" &&
      lease.response?.bound === true && lease.response?.identity &&
      this.lastProjectRoot === lease.projectRoot &&
      this.lastPath === path.resolve(lease.projectRoot, lease.mainFile);
    // Realtime is off when there is neither a resident document nor a queued
    // cold open. Keep the immutable candidate for a later push without
    // starting TeX merely because manual Build completed.
    this.assertLifecycle(generation);
    if (!sameActiveDocument && !snapshot) {
      return { adopted: false, deferred: true, reason: "live-preview-not-requested" };
    }
    if (!this.isRunning() || this.state !== "ready") {
      await this.start(lease);
    }
    await this.applyActiveBuildLease();
    // An engine that has just started is still settling its first document
    // and answers 409/503 for a moment. Giving up at once lost the Build
    // saved by the session before: reopening a book showed no paper until
    // the whole Build had run again ("build-lease-not-supported" 9 s after
    // launch). Ask again while that answer lasts, as the Build's own
    // reservation does.
    const acquireUntil = Date.now() + BUILD_IMPORT_LEASE_WAIT_MS;
    while (!lease.released && !lease.token && this.isRunning() && this.state === "ready" &&
        Date.now() < acquireUntil) {
      const status = lease.response?.statusCode;
      if (status !== 409 && status !== 503) break;
      await Promise.race([new Promise((resolve) => setTimeout(resolve, 500)), lease.releasePromise]);
      if (lease.released) break;
      await this.applyActiveBuildLease();
    }
    if (lease.released) return { adopted: false, reason: "build-lease-unavailable" };
    if (!lease.token) {
      return { adopted: false, reason: lease.response?.reason
        ? `build-lease-not-granted:${lease.response.reason}` : "build-lease-not-supported" };
    }
    const renewed = await this.renewCanonicalBuildLease(lease);
    if (renewed?.ok !== true || renewed?.renewed !== true) {
      return { adopted: false, reason: renewed?.reason || "build-lease-renew-failed" };
    }
    if (lease.released) return { adopted: false, reason: "build-lease-unavailable" };
    const canonicalBuild = {
      ...candidate,
      requestId: lease.requestId,
      token: lease.token,
    };
    let response;
    if (sameActiveDocument) {
      try {
        response = await requestJson(`${this.url}/canonical/build-import`, {
          method: "POST",
          body: { identity: lease.response.identity, canonicalBuild },
          timeoutMs: this.documentOpenTimeoutMs,
        });
      } catch (error) {
        response = error?.response ?? {
          ok: false,
          adopted: false,
          reason: error?.code || "build-import-failed",
        };
      }
    } else {
      try {
        const opened = await this.openDocument(snapshot, { canonicalBuild });
        this.assertLifecycle(generation);
        const acceptedSrcRev = Number.isInteger(opened?.report?.srcRev)
          ? opened.report.srcRev
          : Number.isInteger(opened?.canonicalBuild?.rev) ? opened.canonicalBuild.rev : null;
        this.rememberOpenedSnapshot(snapshot);
        this.fulfilledBuildOpenAcks.set(snapshot, acceptedSrcRev);
        response = { opened: true,
          ...(Number.isInteger(acceptedSrcRev) ? { srcRev: acceptedSrcRev } : {}),
          ...(opened?.canonicalBuild ?? {
          adopted: false,
          reason: "build-import-status-missing",
        }) };
      } catch (error) {
        response = error?.response ?? {
          ok: false,
          adopted: false,
          reason: error?.code || "build-open-import-failed",
        };
      }
    }
    this.pendingCanonicalBuilds.delete(key);
    return response;
  }

  async releaseRemoteBuildLease(lease) {
    if (lease.applyPromise) await lease.applyPromise;
    const releaseToken = lease.token || lease.cleanupToken;
    if (releaseToken && this.isRunning() && this.state === "ready" && this.url) {
      const body = { requestId: lease.requestId, token: releaseToken };
      let releasedRemotely = false;
      let lastError = null;
      for (let attempt = 0; attempt < 2 && !releasedRemotely; attempt += 1) {
        try {
          const response = await requestJson(`${this.url}/canonical/build-lease/release`, {
            method: "POST",
            body,
            timeoutMs: BUILD_LEASE_REQUEST_TIMEOUT_MS,
          });
          releasedRemotely = response?.ok === true;
          if (!releasedRemotely) {
            lastError = new Error(response?.reason || "TDOM rejected the Build lease release.");
          }
        } catch (error) {
          lastError = error;
        }
      }
      if (!releasedRemotely) {
        console.warn(
          "[tdom] Could not release Build lease:",
          lastError?.code || "request rejected"
        );
      }
    }
    lease.token = null;
    lease.cleanupToken = null;
    lease.response = null;
  }

  async releaseBuildLease(lease) {
    if (!lease || lease.released) return;
    lease.released = true;
    clearTimeout(lease.expiryTimer);
    await this.releaseRemoteBuildLease(lease);
    if (this.activeBuildLease === lease) this.activeBuildLease = null;
    lease.resolveRelease();
  }

  assertLifecycle(generation) {
    if (generation !== this.lifecycleGeneration) {
      throw Object.assign(new Error("Live preview startup was cancelled."), { code: "TDOM_CANCELLED" });
    }
  }

  async start(buildLeaseOwner = null) {
    if (this.isRunning() && this.state === "ready") {
      return { ok: true, url: this.url, ...(this.openingPreview ? { reopenPreview: 1 } : {}) };
    }
    if (this.activeBuildLease && !this.activeBuildLease.released &&
        this.activeBuildLease !== buildLeaseOwner) {
      return this.runOutsideBuildLease(() => this.start());
    }
    if (this.startPromise) return this.startPromise;
    const generation = this.lifecycleGeneration;
    // Mark the whole permission/directory/process startup interval. A Build
    // that begins during an await below must wait instead of assuming no
    // engine process can still appear behind it.
    this.state = "starting";
    const pending = (async () => {
      if (!this.engineDir) {
        const error = new Error("The live preview engine was not bundled. Run npm run tdom:sync or set TDOM_ENGINE_DIR for local development.");
        this.state = "unavailable";
        this.lastError = error.message;
        throw error;
      }
      const allowed = await this.fileAccess.ensureAccess(this.engineDir, { reason: "tdom" });
      this.assertLifecycle(generation);
      if (!allowed) {
        const root = this.fileAccess.classify(this.engineDir)?.root || this.engineDir;
        const error = new Error(`TeX64 cannot start the real-time preview engine because it has no permission to access ${root}.`);
        this.state = "unavailable";
        this.lastError = error.message;
        throw error;
      }
      this.refreshDirectory();
      if (!this.isAvailable()) {
        const error = new Error(`The live preview engine was not found at ${this.engineDir}. Run npm run tdom:sync or set TDOM_ENGINE_DIR for local development.`);
        this.state = "unavailable";
        this.lastError = error.message;
        throw error;
      }
      this.lastError = null;
      return this.startProcess(generation);
    })();
    this.startPromise = pending;
    try { return await pending; }
    catch (error) {
      if (this.lifecycleGeneration === generation && !this.isRunning() && this.state === "starting") {
        this.state = "stopped";
        this.lastError = error?.message || String(error);
      }
      throw error;
    }
    finally { if (this.startPromise === pending) this.startPromise = null; }
  }

  // The engine refuses to boot when TDOM_SAMPLE names a file that is not in
  // <engineDir>/samples, and the sample set is the engine repo's business —
  // pick a small one that actually exists instead of hardcoding a name.
  pickBootSample() {
    const samplesDir = path.join(this.engineDir, "samples");
    const preferred = ["demo-lua.tex", "minimal.tex", "demo.tex"];
    for (const name of preferred) {
      if (this.existsSync(path.join(samplesDir, name))) return name;
    }
    try {
      const candidates = fs.readdirSync(samplesDir)
        .filter((name) => name.endsWith(".tex"))
        .map((name) => {
          let size = Infinity;
          try { size = fs.statSync(path.join(samplesDir, name)).size; } catch {}
          return { name, size };
        })
        .sort((a, b) => a.size - b.size);
      if (candidates.length) return candidates[0].name;
    } catch { /* no samples dir — let the engine report it */ }
    return "demo-lua.tex";
  }

  // The commands the engine starts that it cannot find. Only TeX Live's
  // lualatex is the user's: macOS and Windows builds bundle Poppler
  // (poppler-runtime.cjs). A checkout without `npm run poppler:fetch` looks
  // for Poppler on PATH.
  missingEngineTools() {
    const required = getPopplerRuntime({ resourcesPath: this.resourcesPath })
      ? ["lualatex"] : ["lualatex", "pdftocairo", "pdftotext", "pdfinfo"];
    // (Windows PATH entries may be quoted)
    const dirs = this.buildSpawnEnv().PATH.split(path.delimiter).map(dir => dir.replace(/^"(.*)"$/, "$1"));
    return required.filter(name => !findCommandInDirs(name, dirs));
  }

  // `available`: the memory free as the engine is started (its ceiling of
  // checkpoints); the callers that only want the PATH leave it out.
  buildSpawnEnv(available = null) {
    const poppler = getPopplerRuntime({ resourcesPath: this.resourcesPath });
    // A Finder-launched app may inherit only the system PATH.
    const inherited = [process.env.PATH,
      ...(process.platform === "win32" ? [] : ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"])]
      .filter(Boolean).join(path.delimiter);
    const env = {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      TDOM_REOPEN_PREVIEW: "1",
      PORT: String(this.port),
      // The bundled Poppler bin comes first, so the engine's pdftocairo is
      // always TeX64's own: never a Homebrew or MacPorts copy, nor the xpdf
      // tools of the same names that TeX Live for Windows carries.
      PATH: [poppler?.binDir, extendTexlivePath(inherited)].filter(Boolean).join(path.delimiter),
      ...(poppler ? poppler.env : {}),
      // Boot on the small demo sample (the same one the engine's own tests
      // boot); the real document arrives via POST /open right after.
      TDOM_SAMPLE: process.env.TDOM_SAMPLE || this.pickBootSample(),
      // The engine keeps min(ceiling, blocks + 1) resident checkpoints, so a
      // short document keeps every boundary and a long one keeps as many as
      // this ceiling allows. The ceiling follows the memory free as the
      // engine is started (checkpointCeilingFor): a dormant fork ends up
      // holding the pages the active root dirtied since it was taken,
      // 100–200 MB each on a 316-page book (32 of them pushed a 16 GB Mac
      // 7 GB into swap), next to ~2 GB active roots. The engine takes it with
      // its environment, once: it is not read again for a later document.
      TDOM_MAX_CHECKPOINTS: process.env.TDOM_MAX_CHECKPOINTS || checkpointCeilingFor(available),
      // Real output-routine shipping is the fast exact-page successor to
      // glyph overlays. It runs off the keystroke path and fails closed to
      // the ordinary canonical compile for unsupported preambles.
      TDOM_SHIP: process.env.TDOM_SHIP ?? "1",
      TDOM_SHIP_PRIVATE_PDF: process.env.TDOM_SHIP_PRIVATE_PDF ?? "1",
      // Certified plain-text anchoring maps resident LuaLaTeX line output
      // onto the last canonical PDF. Unsupported rules, graphics, callbacks
      // and ambiguous SyncTeX locations fail closed to ordinary shipping.
      TDOM_CANONICAL_ANCHOR: process.env.TDOM_CANONICAL_ANCHOR ?? "1",
      // Real-output rescue root: splitting environments (multicols,
      // longtable, mdframed, breakable tcolorbox) are rescued in a fork of
      // a pre-dormant sibling of checkpoint 0 instead of a cold lualatex
      // (5 s → ~1 s on the 316-page book; the root idles at ~10 MB). With
      // it the boot walk also measures a document's first-ever rescues
      // inline, so the resident pages match the canonical page count from
      // the start instead of after ~4 minutes of placeholders (tex64-internal
      // #61). The engine keeps it opt-in; the app turns it on.
      TDOM_ISO_REAL_FORK: process.env.TDOM_ISO_REAL_FORK ?? "1",
    };
    // Reuse TeX64's packaged pdf.js in the external TDOM process. The engine
    // is intentionally dependency-free when used standalone, so pass the
    // exact resolved module instead of making its Application Support clone
    // install another copy.
    try {
      env.TDOM_PDFJS_PATH = require.resolve("pdfjs-dist/legacy/build/pdf.mjs");
    } catch {
      // No pdf.js means only the certified fast-anchor path is unavailable;
      // canonical LuaLaTeX rendering remains fully functional.
    }
    if (this.workDir) env.TDOM_WORKDIR = this.workDir;
    if (this.hostWebRoot) env.TDOM_HOST_WEB_ROOT = this.hostWebRoot;
    return env;
  }

  async startProcess(generation = this.lifecycleGeneration) {
    const port = await findAvailablePort(this.preferredPort);
    this.assertLifecycle(generation);
    // (a ceiling named by hand needs no reading; one that fails is none, not
    // an older one: the engine keeps its ceiling for as long as it runs)
    const available = process.env.TDOM_MAX_CHECKPOINTS ? null : await this.memoryNow();
    this.assertLifecycle(generation);
    this.port = port;
    this.stderrTail = [];
    let proc;
    try {
      const preload = path.join(__dirname, "tdom-host-lifetime.cjs").replace(
        `${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`,
      );
      proc = this.spawnImpl(process.execPath, ["--require", preload, path.join(this.engineDir, MARKER)], {
        cwd: this.engineDir,
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        env: this.buildSpawnEnv(available),
        // (Windows: no console window for the engine or the TeX it starts)
        windowsHide: true,
      });
      this.proc = proc;
    } catch (error) {
      this.handleEnd(proc, error);
      throw error;
    }
    proc.stdout.on("data", (chunk) => { const text = chunk.toString("utf8").trim(); if (text) console.log("[tdom]", text); });
    proc.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8").trim();
      if (!text) return;
      console.warn("[tdom]", text);
      this.stderrTail = [...this.stderrTail, ...text.split("\n")].slice(-8);
    });
    proc.on("error", (error) => this.handleEnd(proc, error));
    proc.on("exit", (code, signal) => this.handleEnd(proc, new Error(`tdom engine exited (code=${code} signal=${signal})`)));

    // A wall clock jump across sleep must not exhaust the child's startup budget.
    const deadline = performance.now() + this.startTimeoutMs;
    let lastError;
    while (this.proc === proc && performance.now() < deadline) {
      try {
        const status = await requestJson(`${this.url}/status`, { timeoutMs: 1_000 });
        this.assertLifecycle(generation);
        if (this.proc !== proc) throw new Error("Live preview process changed during startup.");
        this.state = "ready";
        this.forgetDocument();
        this.openingPreview = status?.reopenPreview === 2 && status?.reopenState === 2;
        // (it names the paper of a document it is still opening: openDocument)
        this.finishedPapers = status?.openingPaper === 1;
        this.editAgent = createEditAgent();
        // A Build may have begun while the child was starting. Apply its
        // resource lease before start() lets any pending /open proceed.
        await this.applyActiveBuildLease();
        return { ok: true, url: this.url, ...(this.openingPreview ? { reopenPreview: 1 } : {}) };
      } catch (error) {
        this.assertLifecycle(generation);
        lastError = error;
      }
      await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
    }
    this.assertLifecycle(generation);
    const detail = this.stderrTail.length ? ` — ${this.stderrTail.join(" / ")}` : "";
    const error = this.proc === proc
      ? new Error(`tdom engine did not become ready within ${this.startTimeoutMs}ms${lastError ? `: ${lastError.message}` : ""}${detail}`)
      : new Error(`tdom engine failed to start${detail || (this.lastError ? ` — ${this.lastError}` : "")}`);
    if (this.proc === proc) { try { proc.kill("SIGTERM"); } catch {} }
    this.handleEnd(proc, error);
    throw error;
  }

  // What the engine holds of the document; nothing once it is gone or restarted.
  forgetDocument() {
    this.openingPaper?.stop();
    this.openingPaper = null;
    this.openingPreview = false;
    this.finishedPapers = false;
    this.opened = false;
    this.lastPath = null;
    this.lastProjectRoot = null;
    this.lastSessionKey = null;
    this.diskRoot = null;
    this.stream = null;
    this.windowHollow = null;
  }

  handleEnd(proc, error) {
    if (proc && this.proc !== proc) return;
    const unexpected = Boolean(proc);
    this.proc = null;
    this.port = null;
    this.state = "stopped";
    this.pageLimit.released?.();
    this.forgetDocument();
    this.editAgent?.destroy();
    this.editAgent = null;
    this.fulfilledBuildOpenAcks = new WeakMap();
    this.pendingCanonicalBuilds.clear();
    this.pendingOpenRequest = null;
    this.lastError = error?.message || null;
    // The renderer restarts the engine at once instead of finding out on its next poll.
    if (unexpected) this.onEngineExit?.({ error: this.lastError });
  }

  async openDocument(snapshot, { canonicalBuild = null } = {}) {
    const signature = openSnapshotSignature(snapshot) + (canonicalBuild
      ? `:${canonicalBuild.requestId}:${canonicalBuild.artifacts?.pdf?.sha256 ?? ""}`
      : "");
    let pending = this.pendingOpenRequest;
    if (!pending || pending.signature !== signature) {
      pending = { signature, requestId: crypto.randomUUID() };
      this.pendingOpenRequest = pending;
    }
    const fullOverlays = [...snapshot.overlays].map(([filePath, text]) => ({ filePath, text }));
    // the open ends the engine's stream whether it succeeds or not
    this.stream = null;
    // From here the document takes its memory: what it was let in by stands
    // while it opens, however long, and is not asked of the memory again.
    if (snapshot.filePath) this.pageLimit.holding?.(snapshot.filePath);
    try {
      const paper = snapshot.paper;
      const preview = paper && paper === this.openingPaper && !paper.stopped;
      const reader = this.readerPlace(snapshot);
      const promise = requestJson(`${this.url}/open`, {
        method: "POST",
        body: {
          text: snapshot.source,
          ...(snapshot.filePath ? { filePath: snapshot.filePath } : {}),
          ...(snapshot.projectRoot ? { projectRoot: snapshot.projectRoot } : {}),
          ...(fullOverlays.length ? { overlays: fullOverlays } : {}),
          ...(canonicalBuild ? { canonicalBuild } : {}),
          openRequestId: pending.requestId,
          ...(preview ? { reopen: paper.stream, reopenState: 2 } : {}),
          ...(snapshot.book ? { book: snapshot.book } : {}),
          ...(reader ? { reader } : {}),
          // The viewer fetches /doc separately. Older engines still return the full document.
          compactResponse: true,
        },
        timeoutMs: this.documentOpenTimeoutMs,
      });
      if (preview) {
        const url = this.url;
        paper.post = body => requestJson(`${url}/reopen`, { method: "POST", body });
        paper.schedule();
      }
      // A document nothing can be shown of (push): the paper the engine
      // finishes before it has opened the document is its first.
      const finished = !canonicalBuild && this.finishedPapers && snapshot.finished
        ? awaitFinishedPaper(this.url, pending.requestId, snapshot.finished, undefined, snapshot.free ?? null) : null;
      const opening = { snapshot, promise };
      this.inFlightOpen = opening;
      let opened;
      try { opened = await promise; }
      finally {
        finished?.();
        if (!opened) paper?.withdraw?.(true);
        paper?.stop();
        if (this.inFlightOpen === opening) this.inFlightOpen = null;
      }
      if (this.pendingOpenRequest === pending) this.pendingOpenRequest = null;
      this.openCount += 1;
      // Every later change of this document goes to the engine as ranges in this stream.
      this.stream = typeof opened?.editStream === "string" ? { id: opened.editStream, seq: 0 } : null;
      if (!this.stream) console.warn("[tdom] The engine opened the document without an edit stream.");
      return opened;
    } catch (error) {
      // A timeout/socket failure does not prove the server abandoned the
      // request. Keep its id so an identical retry joins that exact open.
      // Completed HTTP errors and malformed responses are definitive; a later
      // attempt is a new logical operation.
      if (this.pendingOpenRequest === pending && openFailureIsDefinitive(error)) {
        this.pendingOpenRequest = null;
      }
      throw error;
    }
  }

  // The configured root plus the renderer's buffers: opened as a document,
  // or, while the engine holds it, sent whole into its edit stream (the
  // engine keeps only what differs). Keystrokes do not come this way (edit).
  resolvePushSnapshot(payload = {}) {
    const workspaceRoot = typeof payload.workspaceRoot === "string" && path.isAbsolute(payload.workspaceRoot)
      ? path.resolve(payload.workspaceRoot) : null;
    const rootFile = typeof payload.rootFile === "string" ? payload.rootFile.trim() : "";
    if (!workspaceRoot || !rootFile) {
      if (typeof payload.source !== "string") throw new Error("tdom push requires source text");
      const filePath = typeof payload.path === "string" && payload.path ? path.resolve(payload.path) : null;
      return {
        source: payload.source,
        filePath,
        projectRoot: null,
        sessionKey: filePath || "legacy",
        overlays: new Map(),
        fresh: Boolean(payload.fresh),
      };
    }

    const rootPath = path.resolve(workspaceRoot, rootFile);
    if (!isWithin(workspaceRoot, rootPath)) throw new Error("tdom root file escapes the workspace");
    const buffers = new Map();
    for (const item of Array.isArray(payload.buffers) ? payload.buffers : []) {
      const rel = typeof item?.path === "string" ? item.path.trim() : "";
      const text = typeof item?.text === "string" ? item.text : typeof item?.source === "string" ? item.source : null;
      if (!rel || text === null) continue;
      const absolute = path.resolve(workspaceRoot, rel);
      if (!isWithin(workspaceRoot, absolute)) continue;
      buffers.set(absolute, text);
    }
    if (this.diskRoot && this.diskRoot.path !== rootPath) this.diskRoot = null;
    let source = buffers.get(rootPath);
    if (source === undefined) {
      // Only disk reads can establish which bytes this file version contains.
      // An editor overlay may be discarded without ever reaching the disk.
      const stat = fs.statSync(rootPath, { bigint: true });
      const version = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
      if (this.diskRoot?.version !== version) {
        this.diskRoot = { path: rootPath, version, source: fs.readFileSync(rootPath, "utf8") };
      }
      source = this.diskRoot.source;
    }
    buffers.delete(rootPath);
    return {
      source,
      filePath: rootPath,
      projectRoot: workspaceRoot,
      sessionKey: `${workspaceRoot}\0${rootPath}`,
      overlays: buffers,
      fresh: Boolean(payload.fresh),
    };
  }

  push(payload = {}, onPaper = null) {
    // TEX64_TRACE_PUSH=1: where a keystroke's time goes on its way to the engine
    const trace = process.env.TEX64_TRACE_PUSH && Number.isFinite(Number(payload.clientEditAtEpochMs))
      ? { at: Number(payload.clientEditAtEpochMs), marks: [["ipc", Date.now()]] } : null;
    const generation = this.lifecycleGeneration;
    const snapshot = this.resolvePushSnapshot(payload);
    trace?.marks.push(["snapshot", Date.now()]);
    // Edits the renderer makes after this push are ranges into its snapshot:
    // they wait for it, and earlier ones are in it.
    this.syncId = payload.sync;
    this.streamOps += 1;
    const normalizedPath = snapshot.filePath;
    this.inFront = { sessionKey: snapshot.sessionKey, path: payload.activePath, offset: payload.activeOffset };
    this.leaveChapter();
    const requiresOpen = this.needsOpen(snapshot);
    this.openingPaper?.invalidate();
    this.openingPaper = null;
    if (requiresOpen && this.openingPreview && onPaper && snapshot.projectRoot) {
      // (it goes by the last reading of the free memory until this open has its own: run)
      const paper = this.openingPaper = new OpeningPaper(snapshot, payload.sync, withdrawn => {
        if (this.openingPaper === paper && generation === this.lifecycleGeneration && this.syncId === payload.sync) {
          onPaper({ sync: payload.sync, url: this.url, withdrawn: !!withdrawn });
        }
      }, null, this.lastAvailable ?? null);
      snapshot.paper = paper;
    }
    const mainFile = snapshot.projectRoot && snapshot.filePath
      ? path.relative(snapshot.projectRoot, snapshot.filePath).split(path.sep).join("/")
      : null;
    const candidateKey = this.canonicalBuildKey(snapshot.projectRoot, mainFile);
    const activeLease = this.activeBuildLease;
    if (requiresOpen && activeLease && !activeLease.released &&
        this.canonicalBuildKey(activeLease.projectRoot, activeLease.mainFile) === candidateKey) {
      // pushQueue preserves invocation order. Let Build satisfy the first
      // blocked /open; later queued snapshots then advance from that exact
      // state instead of leapfrogging and being overwritten by an older push.
      activeLease.pendingSnapshot ??= snapshot;
    }
    const run = async () => {
      this.assertLifecycle(generation);
      if (this.probeRoot && this.probeRoot !== normalizedPath) {
        this.liveWindow.stop();
        this.probeRoot = null;
      }
      trace?.marks.push(["queue", Date.now()]);
      // Asked when the engine would have to open the document; while it
      // holds it, the page watch follows its length.
      let opens = this.needsOpen(snapshot);
      if (!opens && this.windowedPath === normalizedPath && await this.fitsWhole(snapshot)) snapshot.fresh = opens = true;
      const [length, first, free] = opens ? await Promise.all([
        this.documentLength(snapshot),
        snapshot.paper ? this.firstPaper(snapshot.filePath).catch(() => null) : null,
        this.availableMemory(),
      ]) : [{ limited: false }, null, null];
      // What the open may hold of a text or a paper goes by the memory that
      // was free when it was asked for (tdom-opening-paper.cjs).
      if (opens) {
        snapshot.free = free;
        if (snapshot.paper) snapshot.paper.free = free;
      }
      snapshot.paper?.prepare(first?.shown);
      this.assertLifecycle(generation);
      const windowed = length.limited || (!opens && this.windowedPath === normalizedPath);
      const unbuilt = opens ? length.unbuilt === true : windowed;
      let window = windowed ? await this.applyLiveWindow(snapshot, payload, generation, unbuilt) : null;
      this.assertLifecycle(generation);
      if (windowed && !window?.overlays) {
        if (this.proc || this.state !== "stopped") this.stop({ keepLiveWindow: true });
        this.pageLimited = true;
        return { ok: true, limited: true, ...(length.pages ? { pages: length.pages } : {}),
          ...(window?.pending ? { pending: true } : {}) };
      }
      // (the chapter's own sheets of the Build: what is typed while it opens is shown on them)
      if (window?.outer) snapshot.paper?.windowed();
      else if (window) snapshot.paper?.stop();
      // Nothing of the document can be shown while it opens: the renderer
      // has no paper of it on screen (`noPaper`), and there is neither a kept
      // one nor a PDF beside the root. The paper the engine finishes first is
      // sent (openDocument), unless the editor has moved on or a Build, whose
      // paper is the newer one, has the engine.
      if (payload.noPaper === true && first && !first.kept && first.shown === null && (!window || window.unbuilt)) {
        snapshot.finished = bytes => {
          if (generation === this.lifecycleGeneration && this.syncId === payload.sync &&
              !(this.activeBuildLease && !this.activeBuildLease.released)) {
            // (a click on that paper: showsOpeningPaper)
            this.openingShown = { rootPath: normalizedPath };
            onPaper({ sync: payload.sync, data: bytes.toString("base64") });
          }
        };
      }
      const showWindow = () => {
        this.windowedPath = window ? normalizedPath : null;
        this.windowHollow = window?.overlays ? new Set(window.overlays.keys()) : null;
        this.windowOuter = window?.outer ?? null;
        this.windowUnbuilt = window?.unbuilt === true;
      };
      showWindow();
      this.pageLimited = false;
      const requiresOpenNow = this.needsOpen(snapshot);
      // A Build completed while Realtime was off. On the first later open,
      // reacquire the same resource lease and let the engine validate the
      // persisted-in-process candidate. Rejection still performs a normal
      // open and never claims the cached paper current.
      // (a windowed document is not the document the Build typeset)
      const remembered = requiresOpenNow && candidateKey && !window
        ? this.loadRememberedCanonicalBuild(snapshot.projectRoot, mainFile) ??
          await this.loadPersistedCanonicalBuild(snapshot.projectRoot, mainFile)
        : null;
      this.assertLifecycle(generation);
      // An autosave can race cache validation. If the editor already
      // disproves the root hash, taking the import lease would only
      // postpone the real canonical compile until the end of the walk.
      const rootHash = this.openingPreview && remembered?.inputs?.find(input => input.path === normalizedPath)?.sha256;
      const staleRoot = rootHash && crypto.createHash("sha256").update(snapshot.source).digest("hex") !== rootHash;
      if (remembered && !staleRoot && (!this.activeBuildLease || this.activeBuildLease.released)) {
        let importLease = null;
        try {
          importLease = await this.acquireBuildLease({
            projectRoot: snapshot.projectRoot,
            mainFile,
            deferredImport: true,
          });
          this.assertLifecycle(generation);
          if (this.activeBuildLease && !this.activeBuildLease.released) this.activeBuildLease.deferredImport = true;
          const imported = await importLease.adopt(remembered, snapshot);
          this.assertLifecycle(generation);
          if (imported?.adopted !== true) {
            console.info("[tdom] Build import not adopted:", imported?.reason ?? "unknown");
          }
          if (imported?.opened) {
            return { ok: true, url: this.url, ...this.pushFacts(),
              ...(Number.isInteger(imported?.srcRev) ? { srcRev: imported.srcRev } : {}) };
          }
        } catch (error) {
          console.warn("[tdom] Deferred Build import was not used:", error?.message ?? error);
        } finally {
          await importLease?.release?.();
        }
      }
      // Cold start can create resident and canonical TeX work. Keep it behind
      // Build, while an already-ready resident remains available for fast,
      // same-document keystroke updates.
      this.assertLifecycle(generation);
      if (!this.isRunning() || this.state !== "ready") {
        await this.runOutsideBuildLease(() => this.start(), generation);
      } else {
        await this.start();
      }
      this.assertLifecycle(generation);
      // start()/lease waiting can take long enough for Build adoption to
      // update the resident bookkeeping. Re-evaluate every decision which
      // controls /open only after that wait has finished.
      // Source revision the engine accepted for this snapshot; the renderer
      // keeps a Build-owned PDF until Live presents at least this revision.
      let acceptedSrcRev = null;
      let synced = null;
      snapshot.reader = window?.unitPath ?? null;
      if (!this.needsOpen(snapshot)) {
        trace?.marks.push(["post", Date.now()]);
        const reader = this.readerPlace(snapshot);
        synced = await this.dispatchStream({
          resync: true,
          ...(reader ? { reader } : {}),
          replaceOverlays: true,
          edits: [{ full: snapshot.source },
            ...[...snapshot.overlays].map(([file, text]) => ({ file, full: text }))],
          ...(Number.isFinite(Number(payload.clientEditAtEpochMs))
            ? { clientEditAtEpochMs: Number(payload.clientEditAtEpochMs) } : {}),
        });
        this.assertLifecycle(generation);
        if (trace) {
          trace.marks.push(["answered", Date.now()]);
          console.info("[tdom] push trace", trace.marks.map(([name, at]) => `${name} +${at - trace.at}`).join(" "));
        }
        // An engine that no longer holds this text in its stream opens it again.
        if (!synced.ok) this.stream = null;
        else acceptedSrcRev = synced.srcRev;
      }
      if (!synced?.ok) {
        // The engine took a while to start: another chapter may be in front.
        if (window && this.fileInFront(snapshot, payload) !== snapshot.windowedFor) {
          const now = await this.applyLiveWindow(snapshot, payload, generation, unbuilt);
          this.assertLifecycle(generation);
          if (now?.overlays) {
            window = now;
            snapshot.reader = now.unitPath ?? null;
          } else {
            snapshot.source = window.rootText ?? snapshot.source;
            for (const [filePath, text] of window.overlays) snapshot.overlays.set(filePath, text);
          }
          showWindow();
        }
        // /open may bootstrap a full document. Incremental /edit below stays
        // live during Build; the engine lease suppresses only its heavy
        // canonical fallback work.
        snapshot.book = window?.outer
          ? { ...window.outer, chapters: this.liveWindow.chapterSheets(snapshot.filePath, window.outer) } : null;
        const opened = await this.openAfterBuildLease(snapshot);
        this.assertLifecycle(generation);
        acceptedSrcRev = opened?.srcRev;
        if (opened?.fulfilled) {
          return { ok: true, url: this.url, ...this.pushFacts(),
            ...(Number.isInteger(acceptedSrcRev) ? { srcRev: acceptedSrcRev } : {}) };
        }
        this.rememberOpenedSnapshot(snapshot);
      }
      return { ok: true, url: this.url, ...this.pushFacts(),
        ...(Number.isInteger(acceptedSrcRev) ? { srcRev: acceptedSrcRev } : {}) };
    };
    const watched = () => run().then(async (answer) => {
      if (answer?.ok && !answer.limited) {
        await this.syncOuterPaper();
        this.assertLifecycle(generation);
        this.schedulePageWatch();
      }
      return answer;
    });
    const result = this.pushQueue.then(watched, watched);
    this.pushQueue = result.then(() => undefined, () => undefined);
    void result.finally(() => {
      this.streamOps -= 1;
      snapshot.paper?.stop();
      if (this.openingPaper === snapshot.paper) this.openingPaper = null;
    }).catch(() => {});
    return result;
  }

  needsOpen(snapshot) {
    return snapshot.fresh || snapshot.filePath !== this.lastPath || snapshot.sessionKey !== this.lastSessionKey ||
      !this.opened || !this.stream || this.pendingOpenRequest !== null;
  }

  // What the renderer needs to know to send its edits as ranges.
  pushFacts() {
    return { windowed: Boolean(this.windowedPath) };
  }

  // One request into the engine's edit stream, sent now: requests leave in
  // the order of these calls. Answers { ok, srcRev? } or { ok: false, resync }.
  dispatchStream(fields) {
    const stream = this.stream;
    if (!stream || !this.editAgent || !this.url || !this.isRunning()) return Promise.resolve({ ok: false, resync: true });
    stream.seq += 1;
    return requestJson(`${this.url}/edit`, {
      method: "POST",
      agent: this.editAgent,
      body: { stream: stream.id, seq: stream.seq, ...fields },
      timeoutMs: EDIT_ACCEPT_TIMEOUT_MS,
    }).then((answer) => ({ ok: true, ...(Number.isInteger(answer?.minSrcRev) ? { srcRev: answer.minSrcRev } : {}) }),
      (error) => {
        // "resync": the engine keeps the stream and waits for the whole text.
        // Anything else leaves its text unknown, and the document is opened again.
        if (!(error?.statusCode === 409 && error.response?.reason === "resync") && this.stream === stream) this.stream = null;
        if (!(error?.statusCode === 409)) console.warn("[tdom] edit stream request failed:", error?.message ?? error);
        return { ok: false, resync: true };
      });
  }

  // The renderer's edits since its last push, as its editor reported them:
  // [{ path, changes: [{ offset, length, text }] | full | closed }]. Nothing
  // here reads or compares a whole file; that is done once per file per push,
  // when the renderer sends it whole.
  edit(payload = {}) {
    if (payload.sync !== this.syncId) return Promise.resolve({ ok: true, stale: true });
    if (this.streamOps === 0) return this.sendEdits(payload);
    const paper = this.openingPaper;
    paper?.edit(payload);
    const typed = Array.isArray(payload.edits) ? payload.edits.at(-1) : null;
    this.moveReader(typed?.path, typed?.changes?.at?.(-1)?.offset);
    const opening = paper && !paper.stopped ? { stream: paper.stream, seq: paper.seq } : null;
    const opens = this.openCount;
    this.streamOps += 1;
    let answer;
    const step = this.pushQueue.then(() => {
      this.streamOps -= 1;
      // The engine starts the paper of what was typed during an open sooner
      // (tdom-engine canonical.openingCatchup); a later edit says nothing.
      answer = payload.sync === this.syncId
        ? this.sendEdits(payload, opening, this.openCount !== opens)
        : Promise.resolve({ ok: true, stale: true });
    });
    this.pushQueue = step.then(() => undefined, () => undefined);
    return step.then(() => answer);
  }

  sendEdits(payload, opening = null, heldForOpen = false) {
    const rootPath = this.lastPath;
    const projectRoot = this.lastProjectRoot;
    const failed = () => {
      // Later edits are ranges into a text the engine no longer gets; the
      // renderer's next push carries it whole.
      if (payload.sync === this.syncId) this.syncId = -1;
      return Promise.resolve({ ok: false, resync: true });
    };
    if (!this.stream || !rootPath) return failed();
    const edits = [];
    for (const item of Array.isArray(payload.edits) ? payload.edits : []) {
      if (typeof item?.path !== "string" || !item.path) continue;
      const file = projectRoot ? path.resolve(projectRoot, item.path) : path.resolve(item.path);
      if (projectRoot && !isWithin(projectRoot, file)) continue;
      const isRoot = file === rootPath;
      // a single file's session reads nothing else from the editor
      if (!isRoot && !projectRoot) continue;
      if (this.windowedPath) {
        // The window rewrites the root and empties every chapter but one.
        // What the live chapter reads (a section file it \inputs) is the
        // same text in the engine as in the editor.
        if (isRoot || this.windowUnbuilt === "built") return failed();
        if (this.windowHollow?.has(file)) continue;
      }
      const target = isRoot ? {} : { file };
      if (item.closed === true) {
        if (!isRoot) {
          edits.push({ file, remove: true });
          continue;
        }
        let text;
        try { text = fs.readFileSync(rootPath, "utf8"); } catch { return failed(); }
        edits.push({ full: text });
      } else if (typeof item.full === "string") {
        edits.push({ ...target, full: item.full });
      } else {
        for (const change of Array.isArray(item.changes) ? item.changes : []) {
          if (!Number.isSafeInteger(change?.offset) || !Number.isSafeInteger(change?.length) || typeof change?.text !== "string") {
            return failed();
          }
          edits.push({ ...target, start: change.offset, end: change.offset + change.length, text: change.text });
        }
      }
    }
    if (!edits.length) return Promise.resolve({ ok: true });
    return this.dispatchStream({
      edits,
      ...(opening ? { opening } : {}),
      ...(heldForOpen ? { heldForOpen: true } : {}),
      ...(Number.isFinite(Number(payload.clientEditAtEpochMs))
        ? { clientEditAtEpochMs: Number(payload.clientEditAtEpochMs) } : {}),
    }).then((answer) => answer.ok ? answer : failed());
  }

  async focus(payload = {}) {
    // While the document opens, the caret goes to the opening paper: the
    // engine prepares the paragraph it stands in.
    const paper = this.openingPaper;
    if (paper && !paper.stopped && Number.isSafeInteger(Number(payload.offset))) {
      const { projectRoot, filePath } = paper.snapshot;
      const file = typeof payload.filePath === "string" && payload.filePath
        ? path.resolve(projectRoot, payload.filePath) : filePath;
      paper.caret(Number(payload.offset), file === filePath ? null : file);
      return { ok: true, opening: true };
    }
    this.moveReader(payload.filePath, payload.offset);
    if (!this.isRunning() || this.state !== "ready" || !this.opened) {
      return { ok: false, error: "live preview engine is not ready" };
    }
    const offset = Number(payload.offset);
    if (!Number.isFinite(offset)) return { ok: false, error: "focus requires a finite offset" };
    const response = await requestJson(`${this.url}/warm`, {
      method: "POST",
      body: { offset, ...(typeof payload.filePath === "string" ? { filePath: payload.filePath } : {}) },
      timeoutMs: 2_000,
    });
    return { ok: true, ...response };
  }

  // Where the paper Live shows puts a source line, for a Jump the last Build
  // cannot answer (no Build yet, or a file or line it does not have). It is
  // the lookup the viewer itself refines a Jump with (server /synctex/jump:
  // the canonical pass of the current source revision), and it is current
  // whenever the status mark is green. `page` is in the numbering a Jump's
  // goto-sync uses: the Build's sheets around a chapter window.
  // A pass that failed for the current source, or one of an older source, is
  // never asked: its lines are numbered as another text was (the mark is red
  // or orange then, and the caller answers from the Build instead).
  //   { status: "hit", page, livePage?, boxes, rootPath, revision }
  //       revision: { documentEpoch, srcRev, canonicalId } the answer is of
  //   { status: "miss", rootPath, notTypeset? }
  //                                   that pass is current and has nothing for the
  //                                   line (`notTypeset`: the engine says it typeset
  //                                   nothing for it, server reason "no-ink")
  //   { status: "failed", rootPath }  that pass failed for the current source
  //   { status: "pending", rootPath } that pass was still behind the source at `waitMs`
  //   null                            no live document of this project (or not
  //                                   `documentPath`) to ask, or no answer within
  //                                   `answerWithinMs`
  async jumpToSource({ projectRoot = null, filePath, line, waitMs = 0, answerWithinMs = null, documentPath = null,
    statusOnly = false, isCurrent = () => true } = {}) {
    if (!this.isRunning() || this.state !== "ready" || !this.url || !this.lastPath || this.pageLimited) return null;
    if (typeof filePath !== "string" || !filePath || !Number.isSafeInteger(line) || line < 1) return null;
    const rootPath = this.lastPath;
    const samePath = (left, right) => {
      if (path.resolve(left) === path.resolve(right)) return true;
      try { return fs.realpathSync(left) === fs.realpathSync(right); } catch { return false; }
    };
    const sameProject = this.lastProjectRoot
      ? typeof projectRoot === "string" && samePath(projectRoot, this.lastProjectRoot)
      : samePath(filePath, rootPath);
    if (!sameProject) return null;
    if (typeof documentPath === "string" && documentPath && !samePath(documentPath, rootPath)) return null;
    const answerBy = Number.isFinite(answerWithinMs) && answerWithinMs > 0 ? Date.now() + answerWithinMs : Infinity;
    const within = (ms) => Math.max(1, Math.min(ms, answerBy - Date.now()));
    // As the viewer names it: relative to the project the engine opened.
    const relative = this.lastProjectRoot ? path.relative(path.resolve(projectRoot), path.resolve(filePath)) : "";
    const file = relative && !relative.startsWith("..") && !path.isAbsolute(relative)
      ? relative.split(path.sep).join("/")
      : path.resolve(filePath);
    const deadline = Date.now() + Math.max(0, Number(waitMs) || 0);
    for (;;) {
      let status;
      let answer;
      try {
        status = await requestJson(`${this.url}/status`, { timeoutMs: within(2_000) });
        if (!isCurrent() || this.lastPath !== rootPath || !this.isRunning()) return null;
        if (status?.up === false || !Number.isSafeInteger(status?.srcRev) ||
            !Number.isSafeInteger(status?.documentEpoch)) return null;
        if (status.canonical?.error && Number(status.canonical.errorRev) === status.srcRev) {
          return { status: "failed", rootPath };
        }
        if (statusOnly) return null;
        const canonicalRev = Number(status.canonical?.rev);
        const behind = Number.isFinite(canonicalRev) && canonicalRev < status.srcRev;
        if (behind && Date.now() + 200 > deadline) return { status: "pending", rootPath };
        answer = behind ? { pending: true } : await requestJson(`${this.url}/synctex/jump`, {
          method: "POST",
          body: { file, line, documentEpoch: status.documentEpoch, srcRev: status.srcRev },
          // the first lookup of a canonical pass reads its whole PDF's text
          timeoutMs: within(15_000),
        });
      } catch {
        return null;
      }
      if (!isCurrent() || this.lastPath !== rootPath || !this.isRunning()) return null;
      const boxes = Array.isArray(answer?.boxes)
        ? answer.boxes.filter((box) => box && ["left", "top", "right", "bottom"].every((key) => Number.isFinite(box[key])) &&
            box.right >= box.left && box.bottom >= box.top)
        : [];
      const page = Number(answer?.page);
      // An edit between the two requests: the answer is for an older source.
      const sameRevision = answer?.documentEpoch === status.documentEpoch &&
        (answer?.srcRev === undefined || answer.srcRev === status.srcRev);
      if (boxes.length > 0 && Number.isSafeInteger(page) && page >= 1 && sameRevision) {
        const outer = status.outer && Number.isSafeInteger(status.outer.before) && status.outer.before >= 0
          ? status.outer : null;
        return {
          status: "hit",
          page: outer ? outer.before + page : page,
          ...(outer ? { livePage: page } : {}),
          boxes: boxes.map(({ left, top, right, bottom }) => ({ left, top, right, bottom })),
          // (vertical writing: the engine's boxes are columns)
          ...(answer?.direction === "tate" ? { direction: "tate" } : {}),
          rootPath,
          revision: {
            documentEpoch: status.documentEpoch,
            srcRev: status.srcRev,
            ...(Number.isSafeInteger(answer?.id) ? { canonicalId: answer.id } : {}),
          },
        };
      }
      // `found: false` is a file the engine could not read: nothing to say.
      if (answer?.found === false) return null;
      // Why there is no answer (server /synctex/jump `reason`; engines
      // before it say only `pending`).
      const reason = typeof answer?.reason === "string" ? answer.reason : null;
      if (reason === "failed" && sameRevision) return { status: "failed", rootPath };
      // the pass did not read this file as it is, or could not be read: cannot tell
      if (reason === "not-an-input" || reason === "unreadable") return null;
      const pending = answer?.pending === true || reason === "pending" || reason === "failed" || boxes.length > 0;
      if (!pending) return { status: "miss", rootPath, ...(reason === "no-ink" ? { notTypeset: true } : {}) };
      if (Date.now() + 200 > Math.min(deadline, answerBy)) return { status: "pending", rootPath };
      await new Promise((resolve) => setTimeout(resolve, 200));
      if (!isCurrent()) return null;
    }
  }

  stop({ keepLiveWindow = false } = {}) {
    if (!keepLiveWindow) {
      this.liveWindow.stop();
      this.probeRoot = null;
    }
    if (this.activeBuildLease) {
      this.activeBuildLease.wakePreview?.();
      this.activeBuildLease.wakePreview = null;
      this.activeBuildLease.previewWait = null;
      this.activeBuildLease.pendingSnapshot = null;
      this.activeBuildLease.bootstrapOpen = null;
    }
    // Invalidate startup even before a child exists (permission / port awaits).
    this.lifecycleGeneration += 1;
    this.startPromise = null;
    const proc = this.proc;
    this.proc = null;
    this.port = null;
    this.state = "stopped";
    this.pageLimit.released?.();
    this.forgetDocument();
    this.editAgent?.destroy();
    this.editAgent = null;
    this.fulfilledBuildOpenAcks = new WeakMap();
    this.pendingCanonicalBuilds.clear();
    this.pendingOpenRequest = null;
    this.pageLimited = false;
    this.windowedPath = null;
    this.windowUnbuilt = false;
    this.windowOuter = null;
    this.sentOuterKey = null;
    if (this.pageWatchTimer) clearTimeout(this.pageWatchTimer);
    this.pageWatchTimer = null;
    if (proc) { try { proc.kill("SIGTERM"); } catch {} }
    return { ok: true };
  }

  shutdown() {
    return this.stop();
  }
}

module.exports = {
  TdomEngineService,
  checkpointCeilingFor,
  DEFAULT_PORT,
  DEFAULT_DOCUMENT_OPEN_TIMEOUT_MS,
};
