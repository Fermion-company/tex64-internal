"use strict";
// tex64-internal #146 groundwork: the documents a Build target control would
// offer for the file in front, and the one Build would typeset now. No
// control shows them yet.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { buildTargetChoices } = require("../electron/services/tex-build-target.cjs");

const doc = (body) => `\\documentclass{article}\n\\begin{document}\n${body}\n\\end{document}\n`;
const workspaceOf = (files, { root = null, recent = [], magic = {} } = {}) => ({
  getRootPath: () => "/ws",
  resolvePath: (file) => path.posix.join("/ws", file),
  readFile: async (file) => { if (file in files) return files[file]; throw new Error("ENOENT"); },
  listFiles: async () => Object.keys(files).sort(),
  getRecentBuildTargets: () => recent,
  rootInfo: async () => (root ? { path: root, source: "manual" } : null),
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
