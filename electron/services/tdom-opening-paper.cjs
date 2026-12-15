"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const limit = Math.floor(os.totalmem() / 2048);
const digest = source => crypto.createHash("sha256").update(source).digest("hex");

// A mismatched root remains ineligible for canonical adoption. Its old,
// verified bytes can still describe the ink on the stored Build PDF.
function openingProof(cached, snapshot, original) {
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
  if (!record || record.bytes > limit) return null;
  const rootHash = record.sha256;
  let source = snapshot.source;
  if (digest(source) !== rootHash) {
    source = original;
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

  prepare(cached, original) {
    try { this.proof = openingProof(cached, this.snapshot, original); }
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
        if (this.source.length * 2 > limit) return this.invalidate();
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

  async send() {
    this.timer = null;
    if (this.stopped) return;
    this.running = true;
    const { stream, seq, source } = this;
    try {
      const result = await this.post({ stream, seq, source, proof: this.proof });
      if (this.stopped) return;
      if (result.waiting) {
        this.timer = setTimeout(() => this.send(), 50);
        return;
      }
      this.proof = null;
      if (!result.ready) return this.stop();
      if (seq === this.seq && this.notify) {
        this.notify();
        this.notify = null;
      }
    } catch { this.stop(); }
    finally {
      this.running = false;
      if (this.seq !== seq) this.schedule();
    }
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.source = this.proof = this.notify = null;
  }
}
module.exports = { openingProof, OpeningPaper };
