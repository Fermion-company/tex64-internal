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

// A synctex file naming `recorded` (as TeX was asked for it) in `dir`.
const synctexNaming = (dir, recorded) => {
  fs.writeFileSync(path.join(dir, "main.tex"), "\\input{x}\n");
  fs.writeFileSync(path.join(dir, "main.pdf"), "%PDF-1.5\n");
  fs.writeFileSync(path.join(dir, "main.synctex"), [
    "SyncTeX Version:1", `Input:1:${path.join(dir, "main.tex")}`, `Input:2:${recorded}`, "Output:pdf",
    "Magnification:1000", "Unit:1", "X Offset:0", "Y Offset:0", "Content:",
    "{1", "[1,1:4000000,50000000:26000000,46000000,0", ...row(2, 2, 9000000, 12), "]", "}1",
    "Postamble:", "Count:0", "",
  ].join("\n"));
  return path.join(dir, "main.pdf");
};
const quick = (sourcePath, pdfPath) => new SynctexService({}).forwardLinesQuick({ sourcePath, pdfPath, lines: [2], firstSubstantialPage: true });

test("another file of the same name elsewhere is not this one", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tex64-fwd-names-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "ch"));
  fs.mkdirSync(path.join(dir, "other"));
  fs.writeFileSync(path.join(dir, "ch", "a.tex"), "first\nsecond\n");
  fs.writeFileSync(path.join(dir, "other", "a.tex"), "another file\nsecond\n");
  const pdf = synctexNaming(dir, path.join(dir, "other", "a.tex"));
  assert.equal(quick(path.join(dir, "ch", "a.tex"), pdf).error, "The file is not part of this PDF.");
  // a file TeX read that is gone (the project moved) is still found by its name
  const moved = synctexNaming(dir, "/somewhere/old/ch/a.tex");
  assert.equal(quick(path.join(dir, "ch", "a.tex"), moved).ok, true);
});

test("on a volume that tells case apart, chapter.tex and Chapter.tex are two files (#133 audit)", {
  skip: process.platform !== "darwin",
}, (t) => {
  const { execFileSync } = require("node:child_process");
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "tex64-case-volume-"));
  const mount = path.join(base, "mnt");
  try {
    execFileSync("/usr/bin/hdiutil", ["create", "-size", "20m", "-fs", "Case-sensitive APFS", "-volname", "tex64cs", "-type", "SPARSE", path.join(base, "cs")], { stdio: "ignore" });
    execFileSync("/usr/bin/hdiutil", ["attach", "-nobrowse", "-mountpoint", mount, path.join(base, "cs.sparseimage")], { stdio: "ignore" });
  } catch {
    fs.rmSync(base, { recursive: true, force: true });
    t.skip("no case-sensitive volume could be made here");
    return;
  }
  t.after(() => {
    try { execFileSync("/usr/bin/hdiutil", ["detach", mount], { stdio: "ignore" }); } catch {}
    fs.rmSync(base, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(mount, "chapter.tex"), "first\nsecond\n");
  fs.writeFileSync(path.join(mount, "Chapter.tex"), "another\nfile\n");
  const pdf = synctexNaming(mount, path.join(mount, "Chapter.tex"));
  assert.equal(quick(path.join(mount, "chapter.tex"), pdf).error, "The file is not part of this PDF.");
  assert.equal(quick(path.join(mount, "Chapter.tex"), pdf).ok, true);
  // a name no file answers to is not folded there either
  fs.rmSync(path.join(mount, "Chapter.tex"));
  assert.equal(quick(path.join(mount, "chapter.tex"), pdf).error, "The file is not part of this PDF.");
});
