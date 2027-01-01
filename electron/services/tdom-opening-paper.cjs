"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

// What the open of a document may hold of one text and of one paper: a share
// of the memory free when it was asked for (`free`, bytes: tdom-engine.cjs
// availableMemory), not of what the machine has. (By installed memory they
// were a 2048th and a 64th: what these give when about half of the machine is
// free.) With no reading at all, 1 GB is taken to be free: a paper of 32 MB
// and a text of half a million characters are held, which ordinary documents
// are within. (What Node calls free is no stand-in: on macOS it is the pages
// nothing has touched, some tens of MB, and a paper of 4 MB was refused.)
const UNREAD_FREE_BYTES = 2 ** 30;
const freeBytes = free => (typeof free === "number" && Number.isFinite(free) && free >= 0 ? free : UNREAD_FREE_BYTES);
// (a text goes to the engine whole up to this, in UTF-16; past it, its changed span)
const textLimit = free => Math.floor(freeBytes(free) / 1024);
const digest = source => crypto.createHash("sha256").update(source).digest("hex");

// The engine keeps, in its work directory, the paper it last made of each
// root file and the record that replays it (tdom-engine
// checkpoint/reopen-state.js). `paper.json` there names that paper for the
// host, which can show it before the engine has opened anything.
const SCHEMA = 2;
const HASH = /^[0-9a-f]{64}$/;
// (a paper is held whole, twice, on its way to the viewer: a 16th of what is free)
const paperLimit = free => Math.floor(freeBytes(free) / 32);

async function boundedRead(file, max) {
  const handle = await fs.promises.open(file, "r");
  try {
    const { size } = await handle.stat();
    if (!size || size > max) return null;
    const bytes = Buffer.alloc(size);
    return (await handle.read(bytes, 0, size, 0)).bytesRead === size ? bytes : null;
  } finally { await handle.close(); }
}

// The paper kept for the root file `rootPath`: { sha256, file, canon } of
// its PDF. `canon`: the name its source map (paper.synctex.gz beside it) has
// for the root file, null when it has the file's own.
async function keptPaper(workDir, rootPath) {
  try {
    if (!workDir || !rootPath) return null;
    const real = await fs.promises.realpath(rootPath);
    const dir = path.join(await fs.promises.realpath(workDir), "reopen-state", "v" + SCHEMA, digest(real));
    const named = JSON.parse((await boundedRead(path.join(dir, "paper.json"), 65536)).toString("utf8"));
    if (named?.schema !== SCHEMA || named.file !== real || !HASH.test(named.pdf ?? "")) return null;
    const canon = typeof named.sync?.file === "string" && path.isAbsolute(named.sync.file) ? named.sync.file : null;
    return { sha256: named.pdf, file: path.join(dir, "paper.pdf"), canon };
  } catch { return null; }
}

// A PDF's bytes with their hash, or null (absent, unreadable, too large for
// the memory `free` now).
async function paperBytes(file, free) {
  try {
    const bytes = await boundedRead(file, paperLimit(free));
    return bytes && { bytes, sha256: digest(bytes) };
  } catch { return null; }
}

// The first paper of a document whose Live is starting: the one the engine
// kept, unless the PDF beside the root is that same paper (a Build nothing
// was typed after), which is then shown as the file it is.
//   { kept: { bytes, sha256 } | null, shown: sha256 | null }
// `shown` is the paper the viewer starts on, by this rule: the engine makes
// the first changes on that paper only (the viewer checks the bytes it has).
// `free`: the memory free at this moment (bytes).
async function firstPaper(workDir, rootPath, { preferSaved = false, free = null } = {}) {
  const pdfPath = rootPath.replace(/\.tex$/i, ".pdf");
  const [named, saved] = await Promise.all([
    preferSaved ? null : keptPaper(workDir, rootPath),
    pdfPath !== rootPath ? paperBytes(pdfPath, free) : null,
  ]);
  if (named && named.sha256 !== saved?.sha256) {
    const kept = await paperBytes(named.file, free);
    // (a save replaced it in between: the next open shows the new one)
    if (kept?.sha256 === named.sha256) return { kept, shown: kept.sha256 };
  }
  return { kept: null, shown: saved?.sha256 ?? null };
}

// The paper the engine has finished of the document it is still opening
// under the name `id` (tdom-engine GET /canonical.pdf?opening=<id>): the
// first paper of a document that has none of the above. The engine names
// the open with its answer. One that does not know the question answers
// with the paper it has, of whatever document, and without that name.
//   the PDF's bytes; null: none yet; false: there is none to take
// `free`: the memory that was free when the open was asked for (bytes).
function finishedPaper(url, id, free = null, timeoutMs = 5_000) {
  const max = paperLimit(free);
  return new Promise(resolve => {
    const req = http.get(`${url}/canonical.pdf?opening=${encodeURIComponent(id)}&max=${max}`, res => {
      const size = Number(res.headers["content-length"]);
      if (res.statusCode !== 200 || res.headers["x-tdom-opening"] !== id || !(size > 0 && size <= max)) {
        resolve(res.statusCode === 404 ? null : false);
        return void req.destroy();
      }
      const chunks = [];
      let read = 0;
      res.on("data", chunk => {
        if ((read += chunk.length) > size) req.destroy();
        else chunks.push(chunk);
      });
      res.on("end", () => resolve(read === size ? Buffer.concat(chunks) : null));
    });
    req.setTimeout(timeoutMs, () => req.destroy());
    // (an engine that is gone or slow: the open it was asked about fails too)
    req.on("error", () => resolve(null));
    req.on("close", () => resolve(null));
  });
}

// Asks for that paper now and then, until it is there (`show(bytes)`, once)
// or there is none to take. Returns what ends the asking: the open was answered.
// `free`: the memory that was free when the open was asked for, or a promise of it.
function awaitFinishedPaper(url, id, show, everyMs = 400, free = null) {
  let timer = null, stopped = false;
  const reading = Promise.resolve(free).catch(() => null);
  const ask = async () => {
    const paper = await finishedPaper(url, id, await reading).catch(() => false);
    if (stopped) return;
    if (paper) {
      try { show(paper); } catch { /* the window it was for is gone */ }
    } else if (paper === null) (timer = setTimeout(ask, everyMs)).unref?.();
  };
  (timer = setTimeout(ask, everyMs)).unref?.();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

// The copy is best effort. It neither acknowledges edits nor supplies
// offsets to the engine's authoritative stream.
class OpeningPaper {
  // `saved(file)`: the text of a file as it is saved (nothing: no such file).
  // `free`: the memory that was free when the open was asked for (bytes);
  // the host sets it once it has read it (tdom-engine.cjs).
  constructor(snapshot, sync, notify, saved = null, free = null) {
    this.free = free;
    this.stream = crypto.randomUUID();
    this.snapshot = snapshot;
    this.sync = sync;
    this.notify = notify;
    this.source = snapshot.source;
    this.seq = 0;
    this.saved = saved ?? (file => savedText(file, paperLimit(this.free)));
    // The files other than the root that the editor holds a text of: path
    // to { open, text }, the text at the open (the one the engine opens
    // with: the editor's when it was not saved, else the saved one) and
    // the text now. The engine makes the first changes of a file the root
    // reads from the two, as it does of the root.
    this.others = new Map();
    for (const [file, text] of snapshot.overlays ?? []) this.others.set(path.resolve(file), { open: text, text });
  }

  // The engine is given the root of a long document without its other
  // chapters (live-preview-window.cjs): that text is what an edit is told from.
  windowed() {
    if (this.source === this.snapshot.own?.source) this.source = this.snapshot.source;
  }

  // `shown`: the hash of the PDF the viewer starts on (firstPaper).
  prepare(shown) {
    this.proof = typeof shown === "string" && HASH.test(shown) ? { pdf: shown } : null;
  }

  edit(payload) {
    if (this.stopped || this.source === null || payload.sync !== this.sync) return;
    try {
      for (const item of payload.edits) {
        const file = path.resolve(this.snapshot.projectRoot, item.path);
        if (file !== this.snapshot.filePath) {
          if (!this.other(file, item)) return this.invalidate();
          continue;
        }
        if (item.closed) return this.invalidate();
        if (typeof item.full === "string") this.source = item.full;
        else {
          const text = spliced(this.source, item.changes);
          if (text === null) return this.invalidate();
          this.source = text;
        }
      }
      this.seq++;
      this.schedule();
    } catch { this.invalidate(); }
  }

  // An edit to a file other than the root. False: its text is not known.
  other(file, item) {
    let held = this.others.get(file);
    // (a text given up: the file reads as saved again, which is not followed)
    if (item.closed) return !held;
    if (typeof item.full === "string") {
      if (!held) {
        // The editor names a file whole when it is first typed in: until
        // then it read as it is saved.
        const open = this.saved(file);
        if (typeof open !== "string") return false;
        this.others.set(file, held = { open, text: open });
      }
      held.text = item.full;
    } else {
      const text = held ? spliced(held.text, item.changes) : null;
      if (text === null) return false;
      held.text = text;
    }
    held.changed = true;
    return true;
  }

  // Where the caret stands in the root file, before anything is typed
  // there: the engine prepares that paragraph. Not an edit, and never sent
  // again once it is one (the edit names its own paragraph). A caret the
  // engine is not ready to hear of yet goes with the first text it is sent.
  // `file`: the file it stands in, when not the root.
  caret(offset, file = null) {
    if (this.stopped || this.source === null || !Number.isSafeInteger(offset) || offset < 0) return;
    this.at = offset;
    this.atFile = file ? path.resolve(file) : null;
    this.tellCaret();
  }

  // (a caret that came while a text was on its way is told once that text
  // has been heard: send)
  tellCaret() {
    const offset = this.at, file = this.atFile;
    if (this.stopped || !this.post || !this.heard || this.running || !Number.isSafeInteger(offset)) return;
    const { stream, seq } = this;
    clearTimeout(this.caretTimer);
    this.caretTimer = setTimeout(() => {
      if (this.stopped || this.seq !== seq || this.at !== offset || this.atFile !== file) return;
      this.at = null;
      this.post({ stream, caret: offset, ...(file ? { file } : {}) }).catch(() => { /* the keystroke makes its own way */ });
    }, 0);
  }

  invalidate() {
    this.source = null;
    this.seq++;
    this.schedule();
  }

  schedule() {
    if (!this.stopped && this.post && !this.running && !this.timer) {
      this.timer = setTimeout(() => this.send(), 0);
    }
  }

  // A slow book can outlive the orphan timeout. Renew only while the
  // host still owns this open, without copying the text or editing it.
  renew() {
    clearTimeout(this.heartbeat);
    this.heartbeat = setTimeout(async () => {
      if (this.stopped) return;
      try {
        const r = await this.post({ stream: this.stream, keepalive: true });
        if (r.ready && !this.stopped) this.renew();
      } catch { /* the server will expire an unreachable viewer */ }
    }, 40000);
    this.heartbeat?.unref?.();
  }

  async send() {
    this.timer = null;
    if (this.stopped) return;
    this.running = true;
    const { stream, seq, source } = this;
    try {
      // For large books reuse the authoritative open request. Only the
      // changed span crosses the wire, even on the first preview.
      const limit = textLimit(this.free);
      const pack = (text, base = this.snapshot.source) => {
        if (typeof text !== "string" || text.length * 2 <= limit) return text;
        let start = 0, a = base.length, b = text.length;
        while (start < a && start < b && base[start] === text[start]) start++;
        while (a > start && b > start && base[a - 1] === text[b - 1]) { a--; b--; }
        if ((b - start) * 2 > limit) return null;
        return { start, end: a, text: text.slice(start, b) };
      };
      const at = Number.isSafeInteger(this.at) ? this.at : undefined, atFile = this.atFile;
      // A file other than the root goes with its text at the open the first
      // time, and after that only when it has been typed in.
      const told = [];
      for (const [file, held] of this.others) {
        if (held.told && !held.changed) continue;
        told.push({ held, text: held.text,
          item: { path: file, ...(held.told ? {} : { open: held.open }), text: pack(held.text, held.open) } });
      }
      const result = await this.post({ stream, seq, source: pack(source), proof: this.proof, caret: at,
        ...(at !== undefined && atFile ? { file: atFile } : {}),
        ...(told.length ? { others: told.map(t => t.item) } : {}) });
      if (this.stopped) return;
      if (result.waiting) {
        this.timer = setTimeout(() => this.send(), 50);
        return;
      }
      for (const { held, text } of told) {
        held.told = true;
        if (held.text === text) held.changed = false;
      }
      this.proof = null;
      this.heard = true;
      if (this.at === at && this.atFile === atFile) this.at = null;
      if (!result.ready) return this.stop();
      this.renew();
      if (seq === this.seq && this.notify) {
        this.withdraw = this.notify;
        this.notify();
        this.notify = null;
      }
    } catch {
      // Delivery may have succeeded. Revoke that exact ticket even when
      // the lost request was an undo, and never retry older content.
      if (this.stopped) return;
      this.withdraw?.(true);
      this.stop();
      try { await this.post({ stream, seq: this.seq + 1, through: this.seq, source: null }); } catch {}
    }
    finally {
      this.running = false;
      if (this.seq !== seq) this.schedule();
      else this.tellCaret();
    }
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    clearTimeout(this.heartbeat);
    clearTimeout(this.caretTimer);
    this.source = this.proof = this.notify = this.withdraw = null;
    this.others.clear();
  }
}

// `text` with the editor's changes [{ offset, length, text }], or null.
function spliced(text, changes) {
  if (!Array.isArray(changes)) return null;
  for (const change of changes) {
    const { offset, length } = change ?? {};
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 ||
        offset + length > text.length || typeof change.text !== "string") return null;
    text = text.slice(0, offset) + change.text + text.slice(offset + length);
  }
  return text;
}

// A file's text as it is saved; "" when there is no such file (a text the
// editor holds that was never saved), null when it cannot be read or is
// more than `max` bytes.
function savedText(file, max) {
  try {
    if (fs.statSync(file).size > max) return null;
    return fs.readFileSync(file, "utf8");
  } catch (error) { return error?.code === "ENOENT" ? "" : null; }
}
module.exports = { firstPaper, keptPaper, awaitFinishedPaper, OpeningPaper, textLimit, paperLimit };
