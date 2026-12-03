"use strict";
// tex64-internal #133: a file whose name TeX was given in another case or
// Unicode form than the file's own is still part of the PDF for Jump.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { SynctexService } = require("../electron/services/synctex/service.cjs");

const row = (tag, line, v, glyphs) =>
  [`(${tag},${line}:4000000,${v}:26000000,600000,150000`,
    ...Array.from({ length: glyphs }, (_, i) => `x${tag},${line}:${4000000 + i * 400000},${v}`), ")"];

// main.tex reads `spelled`; the file on disk is `onDisk`.
const project = (t, onDisk, spelled) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tex64-fwd-names-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const main = path.join(dir, "main.tex");
  const chapter = path.join(dir, onDisk);
  fs.writeFileSync(main, `\\input{${spelled}}\n`);
  fs.writeFileSync(chapter, "first\nsecond\n");
  fs.writeFileSync(path.join(dir, "main.pdf"), "%PDF-1.5\n");
  fs.writeFileSync(path.join(dir, "main.synctex"), [
    "SyncTeX Version:1", `Input:1:${main}`, `Input:2:${path.join(dir, spelled)}`, "Output:pdf",
    "Magnification:1000", "Unit:1", "X Offset:0", "Y Offset:0", "Content:",
    "{1", "[1,1:4000000,50000000:26000000,46000000,0", ...row(2, 2, 9000000, 12), "]", "}1",
    "Postamble:", "Count:0", "",
  ].join("\n"));
  // the editor lists the file under its own name
  const listed = fs.readdirSync(dir).find((name) => name.normalize("NFC").toLowerCase() === onDisk.normalize("NFC").toLowerCase());
  return { pdf: path.join(dir, "main.pdf"), chapter: path.join(dir, listed) };
};

const jump = (files) => new SynctexService({}).forwardLinesQuick({
  sourcePath: files.chapter, pdfPath: files.pdf, lines: [2], firstSubstantialPage: true,
});

test("a name written in NFD on disk and NFC in the source is part of the PDF", (t) => {
  const files = project(t, "第1章が.tex".normalize("NFD"), "第1章が.tex".normalize("NFC"));
  const quick = jump(files);
  assert.equal(quick.ok, true, quick.error);
  assert.equal(quick.results[0].page, 1);
});

test("a name the source spells in another case is part of the PDF where names ignore case", {
  skip: !["darwin", "win32"].includes(process.platform),
}, (t) => {
  const files = project(t, "chapter.tex", "Chapter.tex");
  const quick = jump(files);
  assert.equal(quick.ok, true, quick.error);
  assert.equal(quick.results[0].page, 1);
});
