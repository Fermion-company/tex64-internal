"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const limit = Math.floor(os.totalmem() / 2048);
const digest = source => crypto.createHash("sha256").update(source).digest("hex");

// A mismatched root remains ineligible for canonical adoption. Its old,
// verified bytes can still describe the ink on the stored Build PDF.
function openingProof(cached, snapshot, original, undo) {
  const check = cached?.validation;
  const root = snapshot.projectRoot, file = snapshot.filePath;
  if (!cached?.hit || !check?.artifactsVerified || !check.manifestVerified || !check.rootPathUnchanged ||
      !check.inputsRecorded || check.inputMismatchesTruncated || !cached.artifacts?.synctex ||
      !cached.artifacts.pdf || cached.provenance?.engine?.profile?.effectiveEngine !== "lualatex" ||
      cached.blockers.some(b => !["input-mismatch", "profile-unverified", "engine-unverified"].includes(b))) return null;
  const isRoot = item => item.role !== "external" && path.resolve(root, item.path) === file;
  if (check.inputMismatches.some(item => !isRoot(item) ||
      !["input-content-changed", "input-size-changed"].includes(item.reason))) return null;
  const record = cached.inputs.find(isRoot);
  if (!record) return null;
  const rootHash = record.sha256;
  let source = snapshot.source;
  if (digest(source) !== rootHash) {
    if (Array.isArray(undo) && undo.length <= limit / 64) {
      for (let i = undo.length - 1; i >= 0; i--) {
        const [offset, length] = undo[i];
        if (![offset, length].every(Number.isSafeInteger) ||
            offset < 0 || length < 0 || offset + length > source.length) return null;
        source = source.slice(0, offset) + source.slice(offset + length);
      }
    } else source = original;
    if (typeof source !== "string" || digest(source) !== rootHash) {
      if (fs.statSync(file).size > limit) return null;
      source = fs.readFileSync(file, "utf8");
      if (digest(source) !== rootHash) return null;
    }
  }
  const { pdf, synctex } = cached.artifacts;
  return { source, rootHash, pdf, synctex };
}

// The copy is best effort. It neither acknowledges edits nor supplies
// offsets to the engine's authoritative stream.
class OpeningPaper {
  constructor(snapshot, sync, notify) {
    this.stream = crypto.randomUUID();
    this.snapshot = snapshot;
    this.sync = sync;
    this.notify = notify;
    this.source = snapshot.source;
    this.seq = 0;
  }

  prepare(cached, original, undo) {
    try { this.proof = openingProof(cached, this.snapshot, original, undo); }
    catch { this.proof = null; }
  }

  edit(payload) {
    if (this.stopped || this.source === null || payload.sync !== this.sync) return;
    try {
      for (const item of payload.edits) {
        if (item.closed || path.resolve(this.snapshot.projectRoot, item.path) !== this.snapshot.filePath) {
          return this.invalidate();
        }
        if (typeof item.full === "string") this.source = item.full;
        else for (const { offset, length, text } of item.changes) {
          if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 ||
              length < 0 || offset + length > this.source.length || typeof text !== "string") return this.invalidate();
          this.source = this.source.slice(0, offset) + text + this.source.slice(offset + length);
        }
      }
      this.seq++;
      this.schedule();
    } catch { this.invalidate(); }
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
      const base = this.snapshot.source;
      const pack = text => {
        if (typeof text !== "string" || base.length * 2 <= limit) return text;
        let start = 0, a = base.length, b = text.length;
        while (start < a && start < b && base[start] === text[start]) start++;
        while (a > start && b > start && base[a - 1] === text[b - 1]) { a--; b--; }
        if ((b - start) * 2 > limit) return null;
        return { start, end: a, text: text.slice(start, b) };
      };
      const proof = this.proof && { ...this.proof, source: pack(this.proof.source) };
      const result = await this.post({ stream, seq, source: pack(source), proof });
      if (this.stopped) return;
      if (result.waiting) {
        this.timer = setTimeout(() => this.send(), 50);
        return;
      }
      this.proof = null;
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
    }
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    clearTimeout(this.heartbeat);
    this.source = this.proof = this.notify = this.withdraw = null;
  }
}
module.exports = { openingProof, OpeningPaper };
