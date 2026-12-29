"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { BuildService } = require("../electron/services/build/service.cjs");

// latexmk reads an argument that starts with "-" as an option: a source file
// named like one must reach it as a path, never as "-pdflatex=…".
test("an option-shaped main file name goes to latexmk as ./name", async () => {
  const service = new BuildService();
  service.findLatexmk = () => "/fake/latexmk";
  const calls = [];
  service.runProcess = async (command, args) => {
    calls.push(args);
    return { code: 0, stdout: "", stderr: "" };
  };
  await service.runLatexmk("/tmp/project", "-pdflatex=echo PWNED;#.tex", "pdflatex", {});
  await service.runLatexmkClean("/tmp/project", "-pdflatex=echo PWNED;#.tex", {});
  await service.runLatexmk("/tmp/project", "main.tex", "pdflatex", {});
  for (const args of calls.slice(0, 2)) {
    assert.ok(args.includes("./-pdflatex=echo PWNED;#.tex"), JSON.stringify(args));
    assert.ok(!args.includes("-pdflatex=echo PWNED;#.tex"));
  }
  assert.equal(calls[2].at(-1), "main.tex");
});

// Jump and the realtime preview read SyncTeX: while the realtime preview runs,
// a profile's `-synctex=0` is not passed on; with it off the profile is obeyed.
test("a profile's -synctex=0 is dropped only while the realtime preview runs", async () => {
  const run = async (liveActive) => {
    const service = new BuildService({ liveActive });
    service.findLatexmk = () => "/fake/latexmk";
    let seen = null;
    service.runProcess = async (_command, args) => { seen = args; return { code: 0, stdout: "", stderr: "" }; };
    await service.runLatexmk("/tmp/project", "main.tex", "lualatex", { extraArgs: ["-synctex=0", "-shell-escape", "--synctex=0"] });
    return seen;
  };
  const live = await run(() => true);
  assert.ok(live.includes("-synctex=1") && !live.includes("-synctex=0") && !live.includes("--synctex=0"), JSON.stringify(live));
  assert.ok(live.includes("-shell-escape"));
  for (const off of [() => false, undefined, () => { throw new Error("x"); }]) {
    const args = await run(off);
    assert.ok(args.includes("-synctex=0") && args.includes("--synctex=0"), JSON.stringify(args));
  }
});

// TeX looks for ../name from the folder it runs in, never along TEXINPUTS: a
// chapter that names its book so was not found from the workspace.
test("a main file that names a file by ../ from its own folder is typeset there", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tex64-own-folder-"));
  try {
    const put = (file, text) => {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    };
    const doc = (head, body = "x") => `${head}\n\\begin{document}\n${body}\n\\end{document}\n`;
    put("all.tex", doc("\\documentclass{book}"));
    put("tex/lib/mac.tex", "%");
    put("tex/one.tex", doc("\\documentclass[../all]{subfiles}"));
    put("tex/two.tex", doc("\\documentclass{article}\n\\input{../all}"));
    put("tex/three.tex", doc("\\documentclass{article}\n\\input{./tex/lib/mac}"));
    put("tex/four.tex", doc("\\documentclass{article}", "% \\input{../all}\n\\input{lib/mac}"));
    put("tex/five.tex", doc("\\documentclass[../gone]{subfiles}"));
    const run = async (file, options) => {
      const service = new BuildService();
      service.findLatexmk = () => "/fake/latexmk";
      let seen = null;
      service.runProcess = async (_command, args) => { seen = args; return { code: 0, stdout: "", stderr: "" }; };
      await service.runLatexmk(root, file, "lualatex", options);
      return seen;
    };
    const staged = { outDir: "build/.tex64-build-x/output", stagedOutput: true };
    for (const file of ["tex/one.tex", "tex/two.tex"]) {
      const args = await run(file, staged);
      assert.ok(args.includes("-cd"), file);
      assert.ok(args.includes(`-outdir=${path.join(root, "build/.tex64-build-x/output")}`), JSON.stringify(args));
      assert.equal(args.at(-1), file);
    }
    for (const file of ["all.tex", "tex/three.tex", "tex/four.tex", "tex/five.tex"]) {
      const args = await run(file, staged);
      assert.ok(!args.includes("-cd"), file);
      assert.ok(args.includes("-outdir=build/.tex64-build-x/output"), file);
    }
    assert.ok(!(await run("tex/one.tex", { outDir: "build" })).includes("-cd"), "the profile's own output folder stays as it is");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
