// The staging iframe supplies verified outlines only. Leave page layout,
// scrolling and every unedited PDF canvas in the hands of PDF.js.
export function openingPatch(pdfViewer, eventBus, current, pending) {
  let active, frame, layer, mark, painted, latest;
  const clear = () => {
    cancelAnimationFrame(frame);
    layer?.remove();
    mark?.remove();
    active = layer = mark = painted = latest = null;
  };
  const waiting = yes => {
    if (!yes) {
      mark?.remove();
      mark = null;
    } else if (!mark) {
      mark = document.createElement("span");
      mark.dataset.openingPending = "";
      mark.setAttribute("aria-label", "ライブプレビュー未反映");
      mark.style.cssText = "position:fixed;right:10px;top:48px;width:8px;height:8px;border-radius:50%;background:#ed3846;z-index:30;pointer-events:none";
      document.body.append(mark);
    }
  };
  function paint() {
    if (!active || active !== current() || !pending()) return clear();
    const surface = latest?.patch ? latest : painted;
    if (!surface) return;
    const { patch, size } = surface;
    const view = pdfViewer.getPageView(patch.page - 1);
    const canvas = view?.canvas;
    const container = view?.div;
    const width = size?.w, height = size?.h;
    if (!container?.isConnected || !canvas?.width || !canvas.height || !width || !height ||
        view.renderingState !== 3 || Math.abs(canvas.width / canvas.height - width / height) > 0.015) return;
    const box = container.getBoundingClientRect();
    if (box.bottom < 0 || box.top > innerHeight) return;
    if (layer?.isConnected && painted === surface && layer.parentElement === container) return;
    const next = document.createElement("div");
    next.dataset.openingPatch = String(surface.seq);
    next.dataset.openingPage = String(patch.page);
    next.style.cssText = "position:absolute;inset:0;pointer-events:none;z-index:6";
    const sx = canvas.width / width, sy = canvas.height / height;
    let remaining = surface.budget / 4;
    for (const row of patch.rows) {
      const { x, y, delta, bottom } = row;
      const end = delta ? bottom : y + row.height;
      const band = document.createElement("canvas");
      // Preserve the underlying PDF outside the text block. Small side
      // bearings can extend beyond the advance at either end of a line.
      const gutter = 1, span = row.width + 2 * gutter;
      const w = Math.ceil(span * sx), h = Math.ceil((end - y) * sy);
      remaining -= w * h * 4;
      if (!(remaining >= 0) || w < 1 || h < 1) return;
      band.width = w;
      band.height = h;
      Object.assign(band.style, { position: "absolute", left: (x - gutter) / width * 100 + "%",
        top: y / height * 100 + "%", width: span / width * 100 + "%",
        height: (end - y) / height * 100 + "%", pointerEvents: "auto", userSelect: "none" });
      // A stale PDF text/annotation layer must not receive edited coordinates.
      for (const name of ["pointerdown", "mousedown", "click", "dblclick"]) {
        band.addEventListener(name, e => { e.stopPropagation(); e.preventDefault(); });
      }
      const ctx = band.getContext("2d");
      if (!ctx) return;
      ctx.scale(w / span, h / (end - y));
      ctx.translate(gutter, 0);
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, row.width, end - y);
      if (delta) {
        const tail = end - y - row.height - Math.max(0, delta);
        if (tail > 0) ctx.drawImage(canvas, x * sx, (y + row.height) * sy, row.width * sx, tail * sy,
          0, row.height + delta, row.width, tail);
      }
      ctx.fillStyle = "#000";
      const paths = row.paths.map(d => new Path2D(d));
      for (const [i, px, py] of row.glyphs) {
        ctx.save();
        ctx.translate(px - x, py - y);
        ctx.fill(paths[i]);
        ctx.restore();
      }
      band.dataset.lines = String(row.lines.length);
      band.dataset.glyphs = String(row.glyphs.length);
      next.append(band);
    }
    if (!next.childElementCount) return;
    const old = layer;
    container.append(next);
    old?.remove();
    layer = next;
    painted = surface;
    waiting(surface !== latest);
  }
  function schedule() {
    if (!active) return;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(paint);
  }
  eventBus.on("pagerendered", schedule);
  eventBus.on("updateviewarea", schedule);
  function receive(s) {
    const owner = current();
    if (!owner || !pending() || !s || !Number.isSafeInteger(s.seq) ||
        (owner.pendingDocumentEpoch != null && s.epoch !== owner.pendingDocumentEpoch)) return;
    if (owner !== active || s.epoch > latest?.epoch) clear();
    if (latest && (s.epoch !== latest.epoch || s.stream !== latest.stream || s.seq < latest.seq ||
        s.seq === latest.seq && !latest.pending)) return;
    active = owner;
    latest = s;
    if (s.reset) {
      layer?.remove();
      painted = layer = null;
    }
    waiting(!s.reset);
    if (s.patch) schedule();
  }
  return { clear, receive };
}
