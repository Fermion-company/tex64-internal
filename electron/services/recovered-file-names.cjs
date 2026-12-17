"use strict";

const path = require("node:path");

// Where the text a save that never finished was writing is put for a person
// (project-file-writes.cjs extractKeptCopy): beside the file, as
// "<name>.recovered<ext>", then "<name>.recovered-2<ext>" and on for names
// other files have taken. The extension stays last, so the file opens the way
// the original does. `paths` is the platform's path module.
const RECOVERED_NAMES = 20;
const recoveredSuffix = (i) => `.recovered${i ? `-${i + 1}` : ""}`;

function recoveredFileNames(filename, paths = path) {
  const directory = paths.dirname(filename);
  const base = paths.basename(filename);
  const ext = paths.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  return Array.from({ length: RECOVERED_NAMES }, (_, i) => paths.join(directory, `${stem}${recoveredSuffix(i)}${ext}`));
}

// Whether `filename` has a name recoveredFileNames gives: a copy of another
// file written out for a person, which Build never picks on its own.
function isRecoveredFileName(filename, paths = path) {
  const base = paths.basename(String(filename ?? ""));
  for (const ext of new Set([paths.extname(base), ""])) {
    const head = ext ? base.slice(0, -ext.length) : base;
    for (let i = 0; i < RECOVERED_NAMES; i += 1) {
      const suffix = recoveredSuffix(i);
      if (head.length <= suffix.length || !head.endsWith(suffix)) continue;
      const original = `${head.slice(0, -suffix.length)}${ext}`;
      if (paths.basename(recoveredFileNames(original, paths)[i]) === base) return true;
    }
  }
  return false;
}

module.exports = { recoveredFileNames, isRecoveredFileName };
