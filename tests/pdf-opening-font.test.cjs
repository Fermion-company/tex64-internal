"use strict";
// The opening patch draws its outlines as text, as PDF.js draws the PDF's
// (Resources/web/pdf-opening-font.mjs): the fonts it writes must hold each
// outline exactly, at the size it was set at.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const load = () => import(pathToFileURL(path.join(__dirname, "../Resources/web/pdf-opening-font.mjs")).href);

function tables(font) {
  const view = new DataView(font.buffer, font.byteOffset, font.byteLength);
  const out = {};
  for (let i = 0; i < view.getUint16(4); i++) {
    const at = 12 + 16 * i;
    const tag = String.fromCharCode(...font.subarray(at, at + 4));
    out[tag] = { offset: view.getUint32(at + 8), length: view.getUint32(at + 12), sum: view.getUint32(at + 4) };
  }
  return { view, out };
}

// Type 2 charstrings back to "M x y L x y C ..." in points, y down
function outlines(font) {
  const { view, out } = tables(font);
  const cff = font.subarray(out["CFF "].offset, out["CFF "].offset + out["CFF "].length);
  const c = new DataView(cff.buffer, cff.byteOffset, cff.byteLength);
  const index = (at) => {
    const count = c.getUint16(at);
    if (!count) return { items: [], end: at + 2 };
    const size = c.getUint8(at + 2);
    const offset = (k) => { let v = 0; for (let j = 0; j < size; j++) v = v * 256 + c.getUint8(at + 3 + k * size + j); return v; };
    const base = at + 2 + (count + 1) * size;
    const items = [];
    for (let k = 0; k < count; k++) items.push(cff.subarray(base + offset(k), base + offset(k + 1)));
    return { items, end: base + offset(count) };
  };
  const name = index(cff[2]);
  const top = index(name.end);
  // CharStrings offset (op 17) from the Top DICT
  const dict = top.items[0];
  let charStrings, stack = [];
  for (let i = 0; i < dict.length;) {
    const b = dict[i];
    if (b === 29) { stack.push(new DataView(dict.buffer, dict.byteOffset + i + 1, 4).getInt32(0)); i += 5; }
    else if (b === 28) { stack.push(new DataView(dict.buffer, dict.byteOffset + i + 1, 2).getInt16(0)); i += 3; }
    else if (b >= 32 && b <= 246) { stack.push(b - 139); i++; }
    else if (b >= 247 && b <= 250) { stack.push((b - 247) * 256 + dict[i + 1] + 108); i += 2; }
    else if (b >= 251 && b <= 254) { stack.push(-(b - 251) * 256 - dict[i + 1] - 108); i += 2; }
    else { if (b === 17) charStrings = stack[0]; stack = []; i++; }
  }
  const unit = 64;
  return index(charStrings).items.slice(1).map((cs) => {
    const words = [];
    let x = 0, y = 0, args = [];
    const point = () => `${x / unit} ${-y / unit}`;
    for (let i = 0; i < cs.length;) {
      const b = cs[i];
      if (b === 255) { args.push(new DataView(cs.buffer, cs.byteOffset + i + 1, 4).getInt32(0) / 65536); i += 5; }
      else if (b === 28) { args.push(new DataView(cs.buffer, cs.byteOffset + i + 1, 2).getInt16(0)); i += 3; }
      else if (b >= 32 && b <= 246) { args.push(b - 139); i++; }
      else if (b >= 247 && b <= 250) { args.push((b - 247) * 256 + cs[i + 1] + 108); i += 2; }
      else if (b >= 251 && b <= 254) { args.push(-(b - 251) * 256 - cs[i + 1] - 108); i += 2; }
      else {
        if (b === 21) { x += args[0]; y += args[1]; words.push("M", point()); }
        else if (b === 5) { x += args[0]; y += args[1]; words.push("L", point()); }
        else if (b === 8) {
          const pts = [];
          for (let k = 0; k < 6; k += 2) { x += args[k]; y += args[k + 1]; pts.push(point()); }
          words.push("C", ...pts);
        }
        args = [];
        i++;
      }
    }
    return words.join(" ");
  });
}

const norm = (d) => d.replace(/Z/g, "").trim().split(/\s+/).map((w) => (/^[MLC]$/.test(w) ? w : String(Number(w)))).join(" ");

test("each outline is written exactly, as cairo wrote it (a 1/64 pt grid)", async () => {
  const { patchFont } = await load();
  const paths = ["M 0.296875 -6.984375 L 9.6875 -6.984375 L 9.6875 0.5 L 0.296875 0.5 Z",
    "M 1 -2 C 1.5 -3 2.015625 -3.5 3 -4 L 2 0 Z M 4.5 -1 L 5 -1 L 5 0 Z"];
  const font = patchFont(paths, "TestFace", 640);
  assert.equal(String.fromCharCode(...font.subarray(0, 4)), "OTTO");
  assert.deepEqual(outlines(font).map(norm), paths.map(norm));
  const { view, out } = tables(font);
  assert.equal(view.getUint16(out.head.offset + 18), 640, "unitsPerEm: drawn at 640 / 64 = 10 pt");
  // every table's checksum, and the whole file's
  for (const [tag, { offset, length, sum }] of Object.entries(out)) {
    let s = 0;
    for (let i = 0; i < length; i += 4) s = (s + ((font[offset + i] << 24 >>> 0) + ((font[offset + i + 1] ?? 0) << 16) + ((font[offset + i + 2] ?? 0) << 8) + (font[offset + i + 3] ?? 0))) >>> 0;
    if (tag !== "head") assert.equal(s, sum, tag);
  }
  let all = 0;
  for (let i = 0; i < font.length; i += 4) all = (all + view.getUint32(i)) >>> 0;
  assert.equal(all, 0xb1b0afba);
});

test("an outline outside cairo's syntax, or a size the format cannot hold, writes no font", async () => {
  const { patchFont } = await load();
  assert.equal(patchFont(["M 0 0 Q 1 1 2 2 Z"], "TestFace"), null);
  assert.equal(patchFont(["M 0 0 L 1 1 Z"], "Test Face"), null);
  assert.equal(patchFont(["M 0 0 L 1 1 Z"], "TestFace", 8), null);
  assert.equal(patchFont([], "TestFace"), null);
});

test("one font for each size the outlines were set at; an outline of unknown size stays a path", async () => {
  const { patchFontSet, UNIT } = await load();
  const rows = [
    { paths: ["M 0 0 L 1 -1 Z", "M 0 0 L 2 -1 Z", "M 0 0 L 3 -1 Z"], sizes: [9.96264, 9.96264, 6.97385] },
    { paths: ["M 0 0 L 4 -1 Z", "M 0 0 L 5 -1 Z"], sizes: [9.96264] },
  ];
  const fonts = patchFontSet(rows, "TdomOpening7");
  assert.deepEqual(fonts.map((f) => [f.family, f.px, f.refs]), [
    ["TdomOpening7-0", Math.round(9.96264 * UNIT) / UNIT, [[0, 0], [0, 1], [1, 0]]],
    ["TdomOpening7-1", Math.round(6.97385 * UNIT) / UNIT, [[0, 2]]],
  ]);
  assert.deepEqual(outlines(fonts[0].bytes).map(norm), ["M 0 0 L 1 -1", "M 0 0 L 2 -1", "M 0 0 L 4 -1"]);
  assert.deepEqual(patchFontSet([{ paths: ["M 0 0 L 1 -1 Z"] }], "TdomOpening8"), []);
});
