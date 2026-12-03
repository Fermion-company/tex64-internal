"use strict";
// tex64-internal #133 (audit): the static PDF viewer keeps its own zoom range
// (40–300% of the page's size) while Live runs; narrowing it to the Live
// frame's range turned 300% into about 227% in a narrow pane. Moving between
// the two papers keeps the paper's width and clamps only there.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const viewer = fs.readFileSync(path.join(__dirname, "../Resources/web/pdf-viewer.js"), "utf8");

test("the static viewer zooms within its own range, Live or not", () => {
  assert.match(viewer, /const MIN_SCALE = 0\.4;\s+const MAX_SCALE = 3;/);
  assert.match(viewer, /const clampScale = \(value\) => clampZoomScale\(value, MIN_SCALE, MAX_SCALE\);/);
  assert.match(viewer, /calculateZoomChange\(base, scaleFactor, MIN_SCALE, MAX_SCALE\)/);
  assert.doesNotMatch(viewer, /sharedZoomRange|zoomRange\(\)/);
});

test("the Live paper's width becomes the same width on the static paper", () => {
  const exported = {};
  new Function("exports", ts.transpileModule(fs.readFileSync(path.join(__dirname, "../web-src/app/pdf-live-handoff.ts"), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2019 } }).outputText)(exported);
  const { coverScaleFor } = exported;
  // a narrow pane: Live at 1800px on a page 600px wide at 100% is 300% here
  assert.equal(coverScaleFor(1800, 600), 3);
  assert.equal(coverScaleFor(240, 600), 0.4);
  assert.equal(coverScaleFor(0, 600), null);
});
