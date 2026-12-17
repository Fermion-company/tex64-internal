// The PDF under an opening patch is drawn by PDF.js as text: each embedded
// font becomes a FontFace and every glyph goes through fillText. On macOS
// the text rasterizer thickens glyphs that a path fill draws thinner, so a
// patch filled as paths looked lighter than the lines around it (ink -15%,
// share of full black 0.26 against 0.45 on the 196-page book at 92%). This
// packs the patch's outlines (already the PDF's own, as pdftocairo wrote
// them) into small CFF fonts, so they take the same text path as PDF.js.
//
// One glyph per outline, at U+E000 + its index. Outline coordinates are in
// points, y down; font units are 1/64 pt (cairo's grid), y up, so a font of
// `upm` units is drawn at a size of upm / 64 in point user space. How much
// the rasterizer thickens depends on that size: it has to be the size the
// glyph was set at (patchFontSet), or the patch comes out heavier or
// lighter than PDF.js's own text.

export const UNITS_PER_EM = 1000;
export const UNIT = 64;
export const FIRST_CODE = 0xe000;
const MAX_GLYPHS = 0xf8ff - FIRST_CODE + 1;

class Bytes {
  constructor() { this.a = []; }
  u8(v) { this.a.push(v & 255); return this; }
  u16(v) { return this.u8(v >> 8).u8(v); }
  i16(v) { return this.u16(v < 0 ? v + 65536 : v); }
  u32(v) { return this.u16(Math.floor(v / 65536) & 65535).u16(v & 65535); }
  tag(s) { for (const c of s) this.u8(c.charCodeAt(0)); return this; }
  add(b) { for (const v of b) this.a.push(v); return this; }
  get length() { return this.a.length; }
  out() { return Uint8Array.from(this.a); }
}

// Type 2 charstring operand
function csNumber(v, out) {
  const r = Math.round(v);
  if (Math.abs(v - r) < 1e-9) {
    if (r >= -107 && r <= 107) out.push(r + 139);
    else if (r >= 108 && r <= 1131) out.push(((r - 108) >> 8) + 247, (r - 108) & 255);
    else if (r >= -1131 && r <= -108) out.push(((-r - 108) >> 8) + 251, (-r - 108) & 255);
    else if (r >= -32768 && r <= 32767) out.push(28, (r >> 8) & 255, r & 255);
    else return false;
    return true;
  }
  const f = Math.round(v * 65536);
  if (f < -0x80000000 || f > 0x7fffffff) return false;
  const u = f < 0 ? f + 0x100000000 : f;
  out.push(255, (u >>> 24) & 255, (u >>> 16) & 255, (u >>> 8) & 255, u & 255);
  return true;
}

// CFF DICT operand; offsets use the fixed five-byte form
function dictNumber(v, out, wide = false) {
  if (wide || v < -32768 || v > 32767) {
    const u = v < 0 ? v + 0x100000000 : v;
    out.push(29, (u >>> 24) & 255, (u >>> 16) & 255, (u >>> 8) & 255, u & 255);
  } else if (v >= -107 && v <= 107) out.push(v + 139);
  else if (v >= 108 && v <= 1131) out.push(((v - 108) >> 8) + 247, (v - 108) & 255);
  else if (v >= -1131 && v <= -108) out.push(((-v - 108) >> 8) + 251, (-v - 108) & 255);
  else out.push(28, (v >> 8) & 255, v & 255);
}

function index(items) {
  const b = new Bytes();
  b.u16(items.length);
  if (!items.length) return b.out();
  const total = items.reduce((n, x) => n + x.length, 0) + 1;
  const size = total < 256 ? 1 : total < 65536 ? 2 : total < 16777216 ? 3 : 4;
  b.u8(size);
  let offset = 1;
  const put = v => { for (let k = size - 1; k >= 0; k--) b.u8(Math.floor(v / 256 ** k)); };
  put(offset);
  for (const x of items) put(offset += x.length);
  for (const x of items) b.add(x);
  return b.out();
}

// "M x y L x y C x y x y x y Z" (pdftocairo's glyph syntax) to a charstring
function charstring(d, box) {
  const t = d.trim().split(/\s+/);
  const out = [];
  let cx = 0, cy = 0, open = false, pending = null;
  const pt = (x, y) => {
    const fx = Number(x) * UNIT, fy = -Number(y) * UNIT;
    if (!Number.isFinite(fx) || !Number.isFinite(fy)) throw new Error('number');
    box[0] = Math.min(box[0], fx); box[1] = Math.min(box[1], fy);
    box[2] = Math.max(box[2], fx); box[3] = Math.max(box[3], fy);
    return [fx, fy];
  };
  const args = (...v) => { for (const n of v) if (!csNumber(n, out)) throw new Error('range'); };
  const flushMove = () => {
    if (!pending) return;
    args(pending[0] - cx, pending[1] - cy);
    out.push(21);
    [cx, cy] = pending;
    pending = null;
    open = true;
  };
  for (let i = 0; i < t.length;) {
    const op = t[i++];
    if (op === 'M') {
      pending = pt(t[i], t[i + 1]);
      i += 2;
    } else if (op === 'L') {
      flushMove();
      if (!open) throw new Error('line');
      const p = pt(t[i], t[i + 1]);
      i += 2;
      args(p[0] - cx, p[1] - cy);
      out.push(5);
      [cx, cy] = p;
    } else if (op === 'C') {
      flushMove();
      if (!open) throw new Error('curve');
      const a = pt(t[i], t[i + 1]), b = pt(t[i + 2], t[i + 3]), c = pt(t[i + 4], t[i + 5]);
      i += 6;
      args(a[0] - cx, a[1] - cy, b[0] - a[0], b[1] - a[1], c[0] - b[0], c[1] - b[1]);
      out.push(8);
      [cx, cy] = c;
    } else if (op === 'Z') {
      // closing is implicit; a moveto after Z starts the next contour
    } else throw new Error('op');
  }
  out.push(14);
  return Uint8Array.from(out);
}

function table(...parts) {
  const b = new Bytes();
  for (const p of parts) b.add(p);
  return b.out();
}

function checksum(bytes) {
  let sum = 0;
  for (let i = 0; i < bytes.length; i += 4) {
    sum = (sum + ((bytes[i] << 24 >>> 0) + ((bytes[i + 1] ?? 0) << 16) + ((bytes[i + 2] ?? 0) << 8) + (bytes[i + 3] ?? 0))) >>> 0;
  }
  return sum;
}

// paths: outline strings of one patch. Returns the font file, or null when
// an outline is outside what this writer handles (the caller fills paths).
export function patchFont(paths, name = 'TdomOpening', upm = UNITS_PER_EM) {
  if (!Number.isInteger(upm) || upm < 16 || upm > 16384) return null;
  if (!Array.isArray(paths) || !paths.length || paths.length > MAX_GLYPHS || !/^[A-Za-z0-9-]{1,60}$/.test(name)) return null;
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  let glyphs;
  try {
    glyphs = [Uint8Array.of(14), ...paths.map(d => {
      if (typeof d !== 'string' || !/^[MLCZ0-9. -]+$/.test(d)) throw new Error('path');
      return charstring(d, box);
    })];
  } catch {
    return null;
  }
  if (!(box[0] <= box[2])) box.splice(0, 4, 0, 0, 0, 0);
  const bbox = [Math.floor(box[0]), Math.floor(box[1]), Math.ceil(box[2]), Math.ceil(box[3])];
  if (bbox.some(v => v < -32768 || v > 32767)) return null;
  const n = glyphs.length;

  // ---- CFF
  const names = Array.from({ length: n - 1 }, (_, i) => 'g' + (i + 1));
  const enc = s => Uint8Array.from(s, c => c.charCodeAt(0));
  const nameIndex = index([enc(name)]);
  const stringIndex = index(names.map(enc));
  const globalSubrs = index([]);
  const charset = new Bytes().u8(0);
  for (let i = 0; i < n - 1; i++) charset.u16(391 + i);
  const charStrings = index(glyphs);
  const priv = []; dictNumber(0, priv); priv.push(20); dictNumber(0, priv); priv.push(21);
  const top = offsets => {
    const d = [];
    for (const v of bbox) dictNumber(v, d);
    d.push(5);
    dictNumber(offsets.charset, d, true); d.push(15);
    dictNumber(offsets.charStrings, d, true); d.push(17);
    dictNumber(priv.length, d, true); dictNumber(offsets.priv, d, true); d.push(18);
    return Uint8Array.from(d);
  };
  const header = Uint8Array.of(1, 0, 4, 4);
  const topSize = index([top({ charset: 0, charStrings: 0, priv: 0 })]).length;
  const start = header.length + nameIndex.length + topSize + stringIndex.length + globalSubrs.length;
  const offsets = { charset: start };
  offsets.charStrings = offsets.charset + charset.length;
  offsets.priv = offsets.charStrings + charStrings.length;
  const cff = table(header, nameIndex, index([top(offsets)]), stringIndex, globalSubrs, charset.out(), charStrings, priv);

  // ---- sfnt tables
  const head = new Bytes().u32(0x10000).u32(0x10000).u32(0).u32(0x5f0f3cf5).u16(3).u16(upm)
    .u32(0).u32(0).u32(0).u32(0).i16(bbox[0]).i16(bbox[1]).i16(bbox[2]).i16(bbox[3])
    .u16(0).u16(8).i16(2).i16(0).i16(0).out();
  const ascent = Math.max(bbox[3], 0), descent = Math.min(bbox[1], 0);
  const hhea = new Bytes().u32(0x10000).i16(ascent).i16(descent).i16(0).u16(upm)
    .i16(Math.min(0, bbox[0])).i16(0).i16(Math.max(bbox[2], 0)).i16(1).i16(0).i16(0)
    .i16(0).i16(0).i16(0).i16(0).i16(0).u16(n).out();
  const maxp = new Bytes().u32(0x5000).u16(n).out();
  const hmtx = new Bytes();
  for (let i = 0; i < n; i++) hmtx.u16(upm).i16(0);
  const last = FIRST_CODE + n - 2;
  const os2 = new Bytes().u16(4).i16(500).u16(400).u16(5).u16(0)
    .i16(650).i16(600).i16(0).i16(75).i16(650).i16(600).i16(0).i16(350).i16(50).i16(300).i16(0)
    .add(new Array(10).fill(0)).u32(0).u32(1 << 28).u32(0).u32(0).tag('NONE').u16(0x40)
    .u16(FIRST_CODE).u16(last).i16(800).i16(-200).i16(0).u16(ascent).u16(-descent)
    .u32(0).u32(0).i16(500).i16(700).u16(0).u16(32).u16(0).out();
  const cmap = new Bytes().u16(0).u16(1).u16(3).u16(1).u32(12)
    .u16(4).u16(32).u16(0).u16(4).u16(4).u16(1).u16(0)
    .u16(last).u16(0xffff).u16(0).u16(FIRST_CODE).u16(0xffff)
    .u16((1 - FIRST_CODE + 65536) & 65535).u16(1).u16(0).u16(0).out();
  const strings = [[1, name], [2, 'Regular'], [3, name], [4, name], [5, 'Version 1.0'], [6, name]];
  const nameTable = new Bytes().u16(0).u16(strings.length).u16(6 + 12 * strings.length);
  let at = 0;
  const data = new Bytes();
  for (const [id, s] of strings) {
    nameTable.u16(3).u16(1).u16(0x409).u16(id).u16(s.length * 2).u16(at);
    for (const c of s) data.u16(c.charCodeAt(0));
    at += s.length * 2;
  }
  nameTable.add(data.out());
  const post = new Bytes().u32(0x30000).u32(0).i16(-100).i16(50).u32(0).u32(0).u32(0).u32(0).u32(0).out();

  const tables = [['CFF ', cff], ['OS/2', os2], ['cmap', cmap], ['head', head], ['hhea', hhea],
    ['hmtx', hmtx.out()], ['maxp', maxp], ['name', nameTable.out()], ['post', post]];
  const count = tables.length;
  const power = 2 ** Math.floor(Math.log2(count));
  const font = new Bytes().tag('OTTO').u16(count).u16(power * 16).u16(Math.log2(power)).u16(count * 16 - power * 16);
  let offset = 12 + 16 * count;
  const placed = [];
  for (const [tag, bytes] of tables) {
    font.tag(tag).u32(checksum(bytes)).u32(offset).u32(bytes.length);
    placed.push(bytes);
    offset += (bytes.length + 3) & ~3;
  }
  let headAt = 0;
  for (const [i, bytes] of placed.entries()) {
    if (tables[i][0] === 'head') headAt = font.length;
    font.add(bytes);
    while (font.length % 4) font.u8(0);
  }
  const out = font.out();
  const adjust = (0xb1b0afba - checksum(out)) >>> 0;
  out[headAt + 8] = adjust >>> 24; out[headAt + 9] = (adjust >>> 16) & 255;
  out[headAt + 10] = (adjust >>> 8) & 255; out[headAt + 11] = adjust & 255;
  return out;
}

// One font per size the row's outlines were set at (row.sizes, in bp).
// Returns [{ family, px, bytes, refs: [[row, path]...] }]; an outline whose
// size is unknown or whose font cannot be written is in none (the caller
// fills it as a path).
export function patchFontSet(rows, prefix) {
  const groups = new Map();
  for (const [r, row] of (rows ?? []).entries()) {
    for (const [i, d] of (row?.paths ?? []).entries()) {
      const upm = Math.round(Number(row.sizes?.[i]) * UNIT);
      if (!(upm >= 16 && upm <= 16384)) continue;
      let group = groups.get(upm);
      if (!group) groups.set(upm, group = { paths: [], refs: [] });
      if (group.paths.length >= MAX_GLYPHS) continue;
      group.paths.push(d);
      group.refs.push([r, i]);
    }
  }
  const fonts = [];
  for (const [upm, group] of groups) {
    const family = `${prefix}-${fonts.length}`;
    const bytes = patchFont(group.paths, family, upm);
    if (bytes) fonts.push({ family, px: upm / UNIT, bytes, refs: group.refs });
  }
  return fonts;
}
