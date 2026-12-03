export const clampZoomScale = (value, minScale, maxScale) =>
  Math.min(maxScale, Math.max(minScale, value));

export const calculateZoomChange = (
  currentScale,
  requestedFactor,
  minScale,
  maxScale
) => {
  const safeScale = Number.isFinite(currentScale) && currentScale > 0 ? currentScale : 1;
  const safeFactor =
    Number.isFinite(requestedFactor) && requestedFactor > 0 ? requestedFactor : 1;
  const scale = clampZoomScale(safeScale * safeFactor, minScale, maxScale);
  return { scale, scaleFactor: scale / safeScale };
};

export const wheelDeltaToZoomFactor = (deltaY, sensitivity = 0.01) => {
  if (!Number.isFinite(deltaY) || !Number.isFinite(sensitivity)) return 1;
  const rawFactor = Math.exp(-deltaY * sensitivity);
  return Math.min(1.06, Math.max(0.94, rawFactor));
};

// The Live frame zooms from 40% to 300% of the width this viewer fits a page
// to (tdom-engine web/app.js setZoom); this viewer from 40% to 300% of the
// page's own size. While the reader moves between the two papers, both keep
// to the widths both can show, so handing the paper over never changes its
// width (tex64-internal #133). `fitPx / cssPerScaleOne` is the fit width in
// this viewer's scale. The limits stand alone when the two do not overlap.
export const LIVE_ZOOM_RANGE = [0.4, 3];
export const sharedZoomRange = (minScale, maxScale, fitPx, cssPerScaleOne, liveRange = LIVE_ZOOM_RANGE) => {
  const fit = Number(fitPx) / Number(cssPerScaleOne);
  if (!Number.isFinite(fit) || !(fit > 0)) return [minScale, maxScale];
  const min = Math.max(minScale, liveRange[0] * fit);
  const max = Math.min(maxScale, liveRange[1] * fit);
  return min < max ? [min, max] : [minScale, maxScale];
};
