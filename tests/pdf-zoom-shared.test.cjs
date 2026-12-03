"use strict";
// tex64-internal #133: the static PDF viewer and the Live paper zoom within
// the same widths, so switching between them at 40% or 300% keeps the width.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const load = () => import(pathToFileURL(path.join(__dirname, "../Resources/web/pdf-zoom-math.mjs")).href);

test("with Live, both papers keep to the widths both can show", async () => {
  const { sharedZoomRange, LIVE_ZOOM_RANGE } = await load();
  assert.deepEqual(LIVE_ZOOM_RANGE, [0.4, 3]);
  // a wide window: the fit width is twice the page's own size; Live's 40% of
  // it is 80% here, and this viewer's 300% is Live's 150%
  const [min, max] = sharedZoomRange(0.4, 3, 1600, 800);
  assert.ok(Math.abs(min - 0.8) < 1e-9);
  assert.equal(max, 3);
  // a narrow one: Live's 300% of a half-size fit is 150% here
  const [narrowMin, narrowMax] = sharedZoomRange(0.4, 3, 400, 800);
  assert.equal(narrowMin, 0.4);
  assert.ok(Math.abs(narrowMax - 1.5) < 1e-9);
  // any width inside reads the same on both: Live zoom = width / fit
  for (const scale of [min, max, narrowMin, narrowMax]) {
    const fit = scale === narrowMin || scale === narrowMax ? 400 / 800 : 1600 / 800;
    const liveZoom = scale / fit;
    assert.ok(liveZoom >= 0.4 - 1e-9 && liveZoom <= 3 + 1e-9);
  }
});

test("without a readable fit width the viewer's own limits stand", async () => {
  const { sharedZoomRange } = await load();
  assert.deepEqual(sharedZoomRange(0.4, 3, undefined, 800), [0.4, 3]);
  assert.deepEqual(sharedZoomRange(0.4, 3, 800, null), [0.4, 3]);
  assert.deepEqual(sharedZoomRange(0.4, 3, 100000, 1), [0.4, 3], "no overlap");
});
