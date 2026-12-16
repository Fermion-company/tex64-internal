const fs = require("fs");
const path = require("path");

const MAX_CACHED_SOURCE_BYTES = 8 * 1024 * 1024;
const MAX_CACHED_SOURCES = 64;

module.exports = (SynctexService) => {
  // A source map can name a file the workspace holds under another name: the
  // paper the live preview kept calls its root by the engine's copy of it.
  // The lines of `from` are then read from `to` (one such name at a time).
  SynctexService.prototype.aliasSource = function (from, to) {
    if (typeof from !== "string" || typeof to !== "string" || !from || !to) return;
    this.sourceAlias = { from: this.normalizeComparePath(from) ?? path.resolve(from), to };
  };

  SynctexService.prototype.getSourceLines = function (sourcePath) {
    if (!sourcePath || typeof sourcePath !== "string") {
      return null;
    }
    let normalizedPath = this.normalizeComparePath(sourcePath) ?? path.resolve(sourcePath);
    if (this.sourceAlias?.from === normalizedPath) {
      normalizedPath = this.normalizeComparePath(this.sourceAlias.to) ?? path.resolve(this.sourceAlias.to);
    }
    let metadata = null;
    try {
      const stat = fs.statSync(normalizedPath);
      metadata = {
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
      };
    } catch {
      this.sourceLineCache.delete(normalizedPath);
      return null;
    }
    const cached = this.sourceLineCache.get(normalizedPath);
    if (
      cached &&
      cached.size === metadata.size &&
      cached.mtimeMs === metadata.mtimeMs &&
      cached.ctimeMs === metadata.ctimeMs
    ) {
      this.sourceLineCache.delete(normalizedPath);
      this.sourceLineCache.set(normalizedPath, cached);
      return cached.lines;
    }
    let lines = null;
    try {
      const raw = fs.readFileSync(normalizedPath, "utf8");
      lines = raw.split(/\r?\n/);
    } catch {
      lines = null;
    }
    this.sourceLineCache.delete(normalizedPath);
    if (!lines) return null;
    const cost = metadata.size + lines.length * 8;
    this.sourceLineCache.set(normalizedPath, { ...metadata, lines, cost });
    let total = 0;
    for (const entry of this.sourceLineCache.values()) total += entry.cost;
    // Keep a single oversize active chapter so repeated lookups of adjacent
    // lines do not reread and split the whole document.
    for (const [key, entry] of this.sourceLineCache) {
      if (key === normalizedPath || (total <= MAX_CACHED_SOURCE_BYTES && this.sourceLineCache.size <= MAX_CACHED_SOURCES)) break;
      this.sourceLineCache.delete(key);
      total -= entry.cost;
    }
    return lines;
  };

  SynctexService.prototype.getSourceLine = function (sourcePath, line) {
    if (!Number.isFinite(line) || line < 1) {
      return null;
    }
    const lines = this.getSourceLines(sourcePath);
    if (!Array.isArray(lines) || lines.length === 0) {
      return null;
    }
    const index = Math.floor(line) - 1;
    if (index < 0 || index >= lines.length) {
      return null;
    }
    return typeof lines[index] === "string" ? lines[index] : null;
  };

  SynctexService.prototype.isLowSignalTexLine = function (lineText) {
    if (typeof lineText !== "string") {
      return false;
    }
    const trimmed = lineText.trim();
    if (!trimmed) {
      return true;
    }
    if (/^\\(?:begin|end|hline|cline|toprule|midrule|bottomrule|centering)\b/.test(trimmed)) {
      return true;
    }
    return false;
  };

  SynctexService.prototype.getReverseLinePenalty = function ({ sourcePath, line }) {
    const text = this.getSourceLine(sourcePath, line);
    if (!this.isLowSignalTexLine(text)) {
      return 0;
    }
    return 1200;
  };

  SynctexService.prototype.getRefineColumns = function ({ sourcePath, line, baseColumn }) {
    const columns = new Set();
    if (Number.isFinite(baseColumn) && baseColumn >= 1) {
      columns.add(Math.floor(baseColumn));
    }
    columns.add(1);
    const lineText = this.getSourceLine(sourcePath, line);
    if (typeof lineText === "string" && lineText.length > 0) {
      const firstNonSpace = lineText.search(/\S/);
      if (firstNonSpace >= 0) {
        columns.add(firstNonSpace + 1);
      }
      const length = lineText.length;
      if (length >= 6) {
        columns.add(Math.max(1, Math.floor(length * 0.33)));
        columns.add(Math.max(1, Math.floor(length * 0.66)));
      }
    }
    return Array.from(columns)
      .filter((value) => Number.isFinite(value) && value >= 1)
      .sort((left, right) => left - right)
      .slice(0, 6);
  };
};
