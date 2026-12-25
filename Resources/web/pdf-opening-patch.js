import { FIRST_CODE, patchFontSet } from "./pdf-opening-font.mjs";

// The staging iframe supplies verified outlines only. Leave page layout,
// scrolling and every unedited PDF canvas in the hands of PDF.js.
// `shown()`: the hash of the PDF on screen (undefined while it is being
// read, null when it cannot be). The rows are made for one paper, named by
// its hash: they are painted on that paper and on no other.
// `noticed()`: `waitingSince()` has changed (the toolbar's one mark shows it).
export function openingPatch(pdfViewer, eventBus, current, pending, shown, noticed = () => {}) {
  let active, frame, layer, painted, latest, held;
  // Since when a text typed is missing from the paper; null when what was
  // typed is on it; undefined when no surface of this paper's is held.
  let since;
  const tell = next => {
    if (next === since) return;
    since = next;
    try { noticed(); } catch { /* the mark never stops a paint */ }
  };
  // The outlines go through fillText as PDF.js's text does (pdf-opening-font.mjs):
  // a surface paints once its fonts are loaded, or as paths if they fail.
  // (one set a patch: a surface that only stops being pending keeps its seq)
  const fonts = new Map();
  let serial = 0;
  // (`made`: a long book's is shown when it is made, though more was typed meanwhile)
  const fontKey = s => s && `${s.epoch}:${s.stream}:${s.seq}:${s.made ?? 0}`;
  const dropFonts = keep => {
    const kept = keep.map(fontKey);
    for (const [key, set] of fonts) {
      if (kept.includes(key)) continue;
      for (const face of set.faces) document.fonts.delete(face);
      for (const image of set.images) if (image) URL.revokeObjectURL(image.src);
      fonts.delete(key);
    }
  };
  const loadFonts = surface => {
    const key = fontKey(surface);
    if (fonts.has(key) || !surface?.patch) return;
    const set = { state: "loading", faces: [], glyphs: [], images: [] };
    fonts.set(key, set);
    // A paragraph of a long book comes as a picture of itself (tdom-engine
    // early-block.js), of which a part is shown: there is nothing else to show.
    const drawn = surface.patch.rows.map(row => typeof row.image?.svg === "string" ? row.image.svg : null);
    if (drawn.some(Boolean)) {
      set.images = drawn.map(svg => svg && Object.assign(new Image(),
        { src: URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" })) }));
      Promise.all(set.images.map(image => image?.decode())).then(() => "paths", () => "failed").then(state => {
        if (fonts.get(key) !== set) return;
        set.state = state;
        schedule();
      });
      return;
    }
    let built = [];
    try {
      built = patchFontSet(surface.patch.rows, `TdomOpening${++serial}`);
    } catch { built = []; }
    // (the fonts share the bands' share of the budget: proportional to the machine)
    const bytes = built.reduce((n, font) => n + font.bytes.length, 0);
    if (!built.length || !(bytes <= surface.budget / 16) || typeof FontFace !== "function") {
      set.state = "paths";
      return;
    }
    set.bytes = bytes;
    for (const font of built) {
      const face = new FontFace(font.family, font.bytes);
      set.faces.push(face);
      for (const [code, [r, i]] of font.refs.entries()) {
        (set.glyphs[r] ??= [])[i] = { font: `${font.px}px "${font.family}"`, text: String.fromCodePoint(FIRST_CODE + code) };
      }
    }
    Promise.all(set.faces.map(face => face.load())).then(() => {
      if (fonts.get(key) !== set) return;
      for (const face of set.faces) document.fonts.add(face);
      set.state = "ready";
    }, () => {
      if (fonts.get(key) === set) set.state = "paths";
    }).finally(() => {
      if (fonts.get(key) === set) schedule();
    });
  };
  const clear = () => {
    cancelAnimationFrame(frame);
    layer?.remove();
    dropFonts([]);
    active = layer = painted = latest = held = null;
    tell(undefined);
  };
  const waiting = yes => tell(yes ? typeof since === "number" ? since : performance.now() : null);
  function paint() {
    if (!active || active !== current() || !pending() || shown() !== latest?.pdf) return clear();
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
    if (layer?.isConnected && painted === surface && layer.parentElement === container &&
        layer.dataset.scale === `${canvas.width}x${canvas.height}`) return;
    loadFonts(surface);
    const text = fonts.get(fontKey(surface));
    if (text?.state === "loading" || text?.state === "failed") return;
    const next = document.createElement("div");
    next.dataset.openingPatch = String(surface.seq);
    next.dataset.openingPage = String(patch.page);
    next.dataset.scale = `${canvas.width}x${canvas.height}`;
    next.style.cssText = "position:absolute;inset:0;pointer-events:none;z-index:6";
    const sx = canvas.width / width, sy = canvas.height / height;
    let remaining = surface.budget / 4 - (text?.state === "ready" ? text.bytes : 0);
    for (const [r, row] of patch.rows.entries()) {
      const { x, y, delta, bottom } = row;
      const end = delta ? bottom : y + row.height;
      const band = document.createElement("canvas");
      // Preserve the underlying PDF outside the text block. Small side
      // bearings can extend beyond the advance at either end of a line.
      // The band covers whole pixels of the PDF.js canvas, so it is shown
      // pixel for pixel as that canvas is, and never resampled.
      const gutter = 1;
      const left = Math.max(0, Math.floor((x - gutter) * sx));
      const right = Math.min(canvas.width, Math.ceil((x + row.width + gutter) * sx));
      const top = Math.max(0, Math.floor(y * sy)), foot = Math.min(canvas.height, Math.ceil(end * sy));
      const w = right - left, h = foot - top;
      remaining -= w * h * 4;
      if (!(remaining >= 0) || w < 1 || h < 1) return;
      band.width = w;
      band.height = h;
      Object.assign(band.style, { position: "absolute", left: left / canvas.width * 100 + "%",
        top: top / canvas.height * 100 + "%", width: w / canvas.width * 100 + "%",
        height: h / canvas.height * 100 + "%", pointerEvents: "auto", userSelect: "none" });
      // A stale PDF text/annotation layer must not receive edited coordinates.
      for (const name of ["pointerdown", "mousedown", "click", "dblclick"]) {
        band.addEventListener(name, e => { e.stopPropagation(); e.preventDefault(); });
      }
      const ctx = band.getContext("2d", { alpha: false });
      if (!ctx) return;
      ctx.drawImage(canvas, left, top, w, h, 0, 0, w, h);
      ctx.setTransform(sx, 0, 0, sy, -left, -top);
      ctx.fillStyle = "#fff";
      ctx.fillRect(x, y, row.width, end - y);
      if (delta) {
        // The lines below move by whole pixels: copied, not resampled.
        const shift = Math.round(delta * sy);
        // (`cut`: the lines below it have no room left on this page)
        const from = Math.round((y + row.height) * sy);
        const to = Math.round(Math.min(row.cut ?? Infinity, end - Math.max(0, delta)) * sy);
        const cx = Math.round(x * sx), cw = Math.round((x + row.width) * sx) - cx;
        ctx.setTransform(1, 0, 0, 1, -left, -top);
        if (to > from && cw > 0) ctx.drawImage(canvas, cx, from, cw, to - from, cx, from + shift, cw, to - from);
        ctx.setTransform(sx, 0, 0, sy, -left, -top);
      }
      const image = text?.images[r];
      if (image) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(x, y, row.width, row.foot - y);
        ctx.clip();
        const { x: ix, y: iy, width: iw, height: ih } = row.image;
        ctx.drawImage(image, ix, iy, iw, ih);
        // (macOS draws the text of the PDF.js canvas heavier than outlines:
        // the picture is as dark as the lines around it with a second, faint coat)
        if (/^Mac/.test(navigator.platform)) {
          ctx.globalAlpha = 0.45;
          ctx.drawImage(image, ix, iy, iw, ih);
        }
        ctx.restore();
      }
      ctx.fillStyle = "#000";
      const glyphs = text?.state === "ready" ? text.glyphs[r] ?? [] : [];
      let paths;
      for (const [i, px, py] of row.glyphs) {
        const glyph = glyphs[i];
        if (glyph) {
          if (ctx.font !== glyph.font) ctx.font = glyph.font;
          ctx.fillText(glyph.text, px, py);
          continue;
        }
        paths ??= row.paths.map(d => new Path2D(d));
        ctx.save();
        ctx.translate(px, py);
        ctx.fill(paths[i]);
        ctx.restore();
      }
      band.dataset.lines = String(row.lines.length);
      band.dataset.glyphs = String(row.glyphs.length);
      band.dataset.text = image ? "picture" : paths ? (glyphs.length ? "mixed" : "paths") : "fonts";
      next.append(band);
    }
    if (!next.childElementCount) return;
    const old = layer;
    container.append(next);
    old?.remove();
    layer = next;
    painted = surface;
    dropFonts([painted, latest]);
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
    if (!owner || !pending() || !s || !Number.isSafeInteger(s.seq) || typeof s.pdf !== "string" ||
        (owner.pendingDocumentEpoch != null && s.epoch !== owner.pendingDocumentEpoch)) return;
    const paper = shown();
    if (paper !== s.pdf) {
      // Another paper is on screen: nothing of this one's is shown on it,
      // the mark included. Not read yet: the newest surface waits (refresh).
      clear();
      if (paper === undefined) held = s;
      return;
    }
    held = null;
    if (owner !== active || s.epoch > latest?.epoch) clear();
    if (latest && (s.epoch !== latest.epoch || s.stream !== latest.stream || s.seq < latest.seq ||
        s.seq === latest.seq && !latest.pending)) return;
    active = owner;
    latest = s;
    if (s.reset) {
      layer?.remove();
      painted = layer = null;
    }
    dropFonts([painted, latest]);
    waiting(!s.reset);
    if (s.patch) schedule();
  }
  // The paper on screen has been read, or replaced.
  function refresh() {
    const s = held;
    if (s) {
      held = null;
      receive(s);
    } else if (latest && shown() !== latest.pdf) clear();
  }
  return { clear, receive, refresh, waitingSince: () => since };
}
