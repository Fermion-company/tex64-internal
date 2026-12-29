"use strict";

const path = require("node:path");

/**
 * Whether `target` is `root` or lies in it. Comparing `root + path.sep` as a
 * prefix fails for a root that already ends in the separator: a project opened
 * at the top of a drive ("D:\", a USB stick, a mapped folder) had no file
 * inside itself, and everything in it was refused as "Invalid path".
 * On Windows the comparison ignores case, as the file system does.
 */
const isPathWithin = (root, target, { pathApi = path } = {}) => {
  if (typeof root !== "string" || !root || typeof target !== "string" || !target) return false;
  const relative = pathApi.relative(root, target);
  return relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(relative));
};

module.exports = { isPathWithin };
