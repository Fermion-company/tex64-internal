"use strict";
const fs = require("node:fs");

// The machine type of a PE file and the DLLs it imports (import and
// delay-import tables). Build-time checks of the Windows binaries TeX64
// packages for the TDOM engine use it; nothing here runs the file.
function readPe(file) {
  const b = fs.readFileSync(file);
  const pe = b.length > 0x40 ? b.readUInt32LE(0x3c) : 0;
  if (!pe || pe + 24 > b.length || b.readUInt32LE(pe) !== 0x4550) throw new Error(`Not a PE file: ${file}`);
  const optional = pe + 24;
  const dirs = optional + (b.readUInt16LE(optional) === 0x20b ? 112 : 96);
  const table = optional + b.readUInt16LE(pe + 20);
  const sections = Array.from({ length: b.readUInt16LE(pe + 6) }, (_, i) => {
    const s = table + i * 40;
    return { va: b.readUInt32LE(s + 12), size: Math.max(b.readUInt32LE(s + 8), b.readUInt32LE(s + 16)), raw: b.readUInt32LE(s + 20) };
  });
  const at = rva => {
    const s = sections.find(m => rva >= m.va && rva < m.va + m.size);
    return s ? rva - s.va + s.raw : -1;
  };
  const text = rva => {
    const start = at(rva);
    return start < 0 ? null : b.toString("latin1", start, b.indexOf(0, start));
  };
  const imports = new Set();
  const importRva = b.readUInt32LE(dirs + 8);
  for (let o = importRva ? at(importRva) : -1; o >= 0 && b.readUInt32LE(o + 12); o += 20) imports.add(text(b.readUInt32LE(o + 12)));
  const delayRva = b.readUInt32LE(dirs + 13 * 8);
  for (let o = delayRva ? at(delayRva) : -1; o >= 0 && b.readUInt32LE(o + 4); o += 32) imports.add(text(b.readUInt32LE(o + 4)));
  imports.delete(null);
  return { machine: b.readUInt16LE(pe + 4), imports: [...imports] };
}

module.exports = { readPe, PE_MACHINE_X64: 0x8664 };
