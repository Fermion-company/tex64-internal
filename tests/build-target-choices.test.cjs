"use strict";
// tex64-internal #146 groundwork: the documents a Build target control would
// offer for the file in front, and the one Build would typeset now. No
// control shows them yet.
const test = require("node:test");
const assert = require("node:assert/strict");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { buildTargetChoices, resolveBuildTarget } = require("../electron/services/tex-build-target.cjs");
const { isRecoveredFileName, recoveredFileNames } = require("../electron/services/recovered-file-names.cjs");
const { WorkspaceManager } = require("../electron/services/workspace.cjs");

const doc = (body) => `\\documentclass{article}\n\\begin{document}\n${body}\n\\end{document}\n`;
const workspaceOf = (files, { root = null, rootSource = "manual", recent = [], magic = {} } = {}) => ({
  getRootPath: () => "/ws",
  resolvePath: (file) => path.posix.join("/ws", file),
  readFile: async (file) => { if (file in files) return files[file]; throw new Error("ENOENT"); },
  listFiles: async () => Object.keys(files).sort(),
  getRecentBuildTargets: () => recent,
  rootInfo: async () => (root ? { path: root, source: rootSource } : null),
  resolveTexRootFromMagic: async (file) => magic[file] ?? null,
});
const noRecorder = { recordedReads: async () => null };

test("a chapter read by one document: that document, then the last built and the main TeX; never the chapter itself", async () => {
  const files = { "main.tex": doc("\\input{chapters/ch1}"), "chapters/ch1.tex": "Chapter one.", "slides.tex": doc("Slides"), "notes.tex": doc("Notes") };
  const choices = await buildTargetChoices(workspaceOf(files, { recent: ["slides.tex"], root: "notes.tex" }), "chapters/ch1.tex", noRecorder);
  assert.deepEqual(choices, { current: "main.tex", candidates: ["main.tex", "slides.tex", "notes.tex"], ambiguous: false });
});

test("a chapter two documents read: Build would ask; a remembered pick among them is the current one", async () => {
  const files = { "A.tex": doc("\\input{ch}"), "B.tex": doc("\\input{ch}"), "ch.tex": "Shared." };
  const ws = workspaceOf(files, { recent: ["B.tex"] });
  assert.deepEqual(await buildTargetChoices(ws, "ch.tex", noRecorder),
    { current: null, candidates: ["A.tex", "B.tex"], ambiguous: true });
  assert.deepEqual(await buildTargetChoices(ws, "ch.tex", { ...noRecorder, remembered: "B.tex" }),
    { current: "B.tex", candidates: ["A.tex", "B.tex"], ambiguous: false });
  // a pick that is no longer asked about is not used
  assert.equal((await buildTargetChoices(ws, "ch.tex", { ...noRecorder, remembered: "gone.tex" })).current, null);
});

test("a document in front is its own target; a % !TEX root line decides for a chapter; a non-TeX tab follows the folder", async () => {
  const files = { "main.tex": doc("\\input{ch}"), "ch.tex": "% !TEX root = other.tex\nText", "other.tex": doc("\\input{ch}"), "refs.bib": "" };
  const ws = workspaceOf(files, { magic: { "ch.tex": "other.tex" } });
  assert.equal((await buildTargetChoices(ws, "main.tex", noRecorder)).current, "main.tex");
  const chapter = await buildTargetChoices(ws, "ch.tex", noRecorder);
  assert.equal(chapter.current, "other.tex");
  assert.deepEqual(chapter.candidates, ["other.tex", "main.tex"]);
  assert.equal((await buildTargetChoices(ws, "refs.bib", noRecorder)).current, "main.tex");
});

// tex64-internal #135: "Show in Finder" on "The last save did not finish"
// writes what the save was writing beside the file, as "main.recovered.tex"
// (recovered-file-names.cjs). Such a copy is a whole document that reads the
// same chapters; Build never picks it on its own.
test("copies written out beside main.tex are never offered and never make Build ask", async () => {
  const files = {
    "main.tex": doc("\\input{ch}"), "main.recovered.tex": doc("\\input{ch}"), "main.recovered-2.tex": doc("\\input{ch}"),
    "ch.tex": "Chapter.", "refs.bib": "",
  };
  const ws = workspaceOf(files, { recent: ["main.recovered.tex"], root: "main.recovered-2.tex", rootSource: "auto" });
  const only = { current: "main.tex", candidates: ["main.tex"], ambiguous: false };
  assert.deepEqual(await buildTargetChoices(ws, "main.tex", noRecorder), only);
  assert.deepEqual(await buildTargetChoices(ws, "ch.tex", noRecorder), only);
  assert.deepEqual(await buildTargetChoices(ws, "refs.bib", noRecorder), only);
  assert.deepEqual(await buildTargetChoices(ws, null, noRecorder), only);
});

test("in a folder without main.tex, a copy written out does not stand beside the document", async () => {
  const files = { "paper.tex": doc("\\input{ch}"), "paper.recovered.tex": doc("\\input{ch}"), "ch.tex": "Chapter.", "refs.bib": "" };
  const ws = workspaceOf(files);
  for (const front of ["paper.tex", "ch.tex", "refs.bib"]) {
    assert.deepEqual(await buildTargetChoices(ws, front, noRecorder), { current: "paper.tex", candidates: ["paper.tex"], ambiguous: false }, front);
  }
});

test("the copy open in front builds itself as before, and a Main TeX the person set to it holds", async () => {
  const files = { "main.tex": doc("\\input{ch}"), "main.recovered.tex": doc("\\input{ch}"), "ch.tex": "Chapter." };
  const ws = workspaceOf(files, { recent: ["main.tex"] });
  assert.equal(await resolveBuildTarget(ws, "main.recovered.tex"), "main.recovered.tex");
  assert.deepEqual(await buildTargetChoices(ws, "main.recovered.tex", noRecorder),
    { current: "main.recovered.tex", candidates: ["main.recovered.tex", "main.tex"], ambiguous: false });
  const set = workspaceOf(files, { root: "main.recovered.tex" });
  assert.equal(await resolveBuildTarget(set, "ch.tex"), "main.recovered.tex");
  assert.deepEqual(await buildTargetChoices(set, "main.tex", noRecorder),
    { current: "main.tex", candidates: ["main.tex", "main.recovered.tex"], ambiguous: false });
});

test("the folder's main TeX is not guessed to be a copy written out", async (t) => {
  const base = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "tex64-recovered-root-")));
  t.after(() => fsp.rm(base, { recursive: true, force: true }));
  // the same text, so only the name could tell them apart
  for (const name of ["doc.tex", "doc.recovered.tex", "doc.recovered-2.tex"]) await fsp.writeFile(path.join(base, name), doc("Text"));
  const workspace = new WorkspaceManager({ fileLockDirectory: () => path.join(base, ".locks") });
  workspace.setRootPath(base);
  assert.deepEqual(await workspace.rootInfo(), { path: "doc.tex", source: "auto" });
  assert.equal(await workspace.resolveBuildTarget(null), "doc.tex");
  assert.equal(await workspace.resolveBuildTarget("doc.recovered.tex"), "doc.recovered.tex");
});

test("Build passes over exactly the names a copy is written out under", () => {
  for (const [file, paths] of [["/p/main.tex", path.posix], ["/p/.latexmkrc", path.posix], ["C:\\p\\Main.TEX", path.win32]]) {
    assert.ok(recoveredFileNames(file, paths).every((name) => isRecoveredFileName(name, paths)), file);
  }
  for (const name of ["main.tex", "recovered.tex", ".recovered.tex", "main.recovered-1.tex", "main.recovered-21.tex", "main.recoveredx.tex"]) {
    assert.equal(isRecoveredFileName(name), false, name);
  }
  assert.equal(isRecoveredFileName("sub/Main.recovered-3.TEX"), true);
});
