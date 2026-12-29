const fs = require("fs");
const path = require("path");
const { runCapturedProcess } = require("../captured-process.cjs");
const {
  extendTexlivePath,
  findTexCommand,
} = require("../texlive-paths.cjs");

// A jump waits for this answer; a book of a thousand pages takes a few seconds.
const SYNCTEX_TIMEOUT_MS = 60_000;

module.exports = (SynctexService) => {
  SynctexService.prototype.normalizeComparePath = function (targetPath) {
    if (!targetPath || typeof targetPath !== "string") {
      return null;
    }
    let normalized = path.normalize(path.resolve(targetPath));
    try {
      if (typeof fs.realpathSync.native === "function") {
        normalized = fs.realpathSync.native(normalized);
      } else {
        normalized = fs.realpathSync(normalized);
      }
    } catch {
      // Keep the resolved path when realpath cannot be resolved.
    }
    normalized = path.normalize(normalized);
    if (process.platform === "win32") {
      return normalized.toLowerCase();
    }
    return normalized;
  };

  SynctexService.prototype.isSamePath = function (leftPath, rightPath) {
    const left = this.normalizeComparePath(leftPath);
    const right = this.normalizeComparePath(rightPath);
    return Boolean(left && right && left === right);
  };

  SynctexService.prototype.runProcess = function (command, args, cwd, env) {
    return runCapturedProcess(command, args, { cwd, env, timeoutMs: SYNCTEX_TIMEOUT_MS });
  };

  SynctexService.prototype.extendPath = function (existingPath) {
    return extendTexlivePath(existingPath);
  };

  SynctexService.prototype.findSynctex = function () {
    return findTexCommand("synctex");
  };
};
