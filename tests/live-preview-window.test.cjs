"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const {
  LivePreviewWindow, rootUnits, hollowUnit, seedText, parseProbeRecord, windowOverlays, unitIndexOf,
} = require("../electron/services/live-preview-window.cjs");

const ROOT = String.raw`\documentclass{book}
\usepackage{subfiles}
% \include{not/a/unit}
\begin{document}
\frontmatter
\subfile{tex/one}
\include{tex/two}  % the second
  \input{three.tex}
Some text with \input{inline} in it.
\end{document}
\subfile{tex/after-the-end}
`;

test("the chapters of a root are the files it reads on lines of their own", () => {
  const units = rootUnits("/p/book.tex", ROOT);
  assert.deepEqual(units.map((unit) => [unit.command, unit.filePath]), [
    ["subfile", "/p/tex/one.tex"], ["include", "/p/tex/two.tex"], ["input", "/p/three.tex"],
  ]);
  assert.deepEqual(rootUnits("/p/a.tex", "\\begin{document}\n\\input{only}\n\\end{document}\n"), [], "one chapter is no book");
  assert.deepEqual(rootUnits("/p/a.tex", "\\begin{document}\n\\input{x}\n\\input{y}\n\\input{x}\n\\end{document}\n"), [],
    "a file read twice has no single place");
  assert.deepEqual(rootUnits("/p/a.tex", "\\input{x}\n\\input{y}\n"), [], "no document body");
});

test("an emptied chapter keeps what its command needs to read it", () => {
  const sub = "\\documentclass[../book]{subfiles}\n% note\n\\begin{document}\n\\chapter{One}\nText.\n\\end{document}\n";
  assert.equal(hollowUnit({ command: "subfile" }, sub),
    "\\documentclass[../book]{subfiles}\n% note\n\\begin{document}\n\\end{document}\n");
  assert.equal(hollowUnit({ command: "subfile" }, sub, "\\seed"),
    "\\documentclass[../book]{subfiles}\n% note\n\\begin{document}\n\\seed\n\\end{document}\n");
  assert.equal(hollowUnit({ command: "include" }, "\\chapter{Two}\n"), "");
  assert.equal(hollowUnit({ command: "input" }, "\\chapter{Three}\n", "\\seed"), "\\seed\n");
  assert.equal(hollowUnit({ command: "subfile" }, null, "\\seed"), "\\seed\n");
});

test("the probe's record gives each file its counters and the page of its first paragraph", () => {
  const record = [
    "F{}{book.toc}{page}{3}{chapter}{0}",
    "F{tex}{one.tex}{page}{5}{chapter}{0}{caption@flags}{0}{__jlreq_x}{2}{texsfwindow@own}{7}",
    "P{tex}{one.tex}{7}{9}",
    "F{tex}{two.tex}{page}{20}{chapter}{1}{section}{4}",
    "F{tex}{two.tex}{page}{99}{chapter}{9}",
    "P{tex}{two.tex}{21}{23}",
    "P{tex}{two.tex}{50}{52}",
    "F{}{three}{page}{30}{chapter}{2}",
    "E{40}",
    "",
  ].join("\n");
  const parsed = parseProbeRecord(record, "/p");
  assert.equal(parsed.sheets, 40);
  assert.deepEqual(parsed.files.get("/p/tex/one.tex"),
    { counters: [["page", 5], ["chapter", 0], ["caption@flags", 0], ["__jlreq_x", 2]], page: 7, sheet: 9, own: 7 });
  assert.deepEqual(parsed.files.get("/p/tex/two.tex"),
    { counters: [["page", 20], ["chapter", 1], ["section", 4]], page: 21, sheet: 23 }, "the first read and its first paragraph");
  assert.equal(parsed.files.get("/p/three.tex").page, null, "no paragraph seen: no page");
});

test("the seed sets the page and every other counter that exists", () => {
  assert.equal(seedText({ page: 39, counters: [["page", 34], ["chapter", 1], ["caption@flags", 0], ["bad name}", 3]] }),
    "\\clearpage\\setcounter{page}{39}" +
    "\\ifcsname c@chapter\\endcsname\\setcounter{chapter}{1}\\fi" +
    "\\ifcsname c@caption@flags\\endcsname\\setcounter{caption@flags}{0}\\fi");
});

test("a window empties every other chapter and seeds the one before it", () => {
  const units = rootUnits("/p/book.tex", ROOT);
  const texts = new Map([
    ["/p/tex/one.tex", "\\documentclass[../book]{subfiles}\n\\begin{document}\nOne.\n\\end{document}\n"],
    ["/p/tex/two.tex", "Two.\n"], ["/p/three.tex", "Three.\n"],
  ]);
  const seeds = new Map([["/p/tex/two.tex", { page: 21, counters: [["chapter", 1]] }]]);
  const readText = (file) => texts.get(file) ?? null;
  const second = windowOverlays({ units, index: 1, seeds, readText });
  assert.deepEqual([...second.keys()], ["/p/tex/one.tex", "/p/three.tex"]);
  assert.match(second.get("/p/tex/one.tex"), /\\begin\{document\}\n\\clearpage\\setcounter\{page\}\{21\}.*\\setcounter\{chapter\}\{1\}\\fi\n\\end\{document\}\n$/);
  assert.equal(second.get("/p/three.tex"), "");
  const first = windowOverlays({ units, index: 0, seeds, readText });
  assert.deepEqual([...first.entries()], [["/p/tex/two.tex", ""], ["/p/three.tex", ""]], "the first chapter starts from nothing");
  assert.equal(windowOverlays({ units, index: 2, seeds, readText }), null, "no state known for the third");
});

test("the root's index is blanked without moving a character", () => {
  const { windowRootText } = require("../electron/services/live-preview-window.cjs");
  const root = "\\begin{document}\n\\input{a}\n\\ifx\\a\\b\\else\\printindex\\fi\n\\printindex[names]\n\\printindexes\n\\end{document}\n";
  const blanked = windowRootText(root);
  assert.equal(blanked.length, root.length);
  assert.equal(blanked, root.replace("\\else\\printindex\\fi", "\\else\\relax     \\fi"));
});

test("what the root prints itself is in the window whose pages it is on", () => {
  const { windowRootText } = require("../electron/services/live-preview-window.cjs");
  const root = ["\\documentclass{book}", "\\begin{document}", "\\frontmatter", "\\maketitle", "\\tableofcontents", "\\mainmatter",
    "\\part{First \\emph{half}}", "\\chapter{One}\\label{one}", "\\input{one}", "\\chapter[Two]{Two}", "\\input{two}", "\\part{Second half}",
    "\\include{three}", "\\chapter{After}", "Words.", "\\end{document}", ""].join("\n");
  const units = rootUnits("/p/book.tex", root);
  const kept = (index) => {
    const text = windowRootText(root, units, index);
    assert.equal(text.length, root.length);
    assert.deepEqual(text.split("\n").map((line) => line.length), root.split("\n").map((line) => line.length), "every line stays where it is");
    return ["\\maketitle", "\\tableofcontents", "\\part{First", "\\chapter{One}\\label{one}", "\\chapter[Two]", "\\part{Second", "\\chapter{After}"]
      .filter((command) => text.includes(command));
  };
  assert.deepEqual(kept(0), ["\\maketitle", "\\tableofcontents", "\\part{First", "\\chapter{One}\\label{one}"]);
  assert.deepEqual(kept(1), ["\\chapter[Two]", "\\part{Second"], "its own heading, and the part page before the next chapter's first sheet");
  assert.deepEqual(kept(2), ["\\chapter{After}"]);
  assert.match(windowRootText(root, units, 1), /\\frontmatter[^]*\\mainmatter[^]*\\input\{one\}[^]*\\input\{two\}[^]*\\include\{three\}/, "what prints nothing stays");
});

test("a heading in the root before the chapter is not counted twice", () => {
  const root = "\\begin{document}\n\\chapter{One}\n\\input{one}\n\\chapter*{Aside}\n% \\chapter{Not}\n\\chapter{Two}\n\\input{two}\n\\end{document}\n";
  const units = rootUnits("/p/book.tex", root);
  const seeds = new Map([["/p/two.tex", { page: 9, counters: [["chapter", 2], ["section", 0]] }]]);
  const overlays = windowOverlays({ units, index: 1, seeds, readText: () => "", rootText: root });
  assert.match(overlays.get("/p/one.tex"), /\\setcounter\{chapter\}\{1\}/, "the window's own \\chapter{Two} makes it 2");
});

test("a window that prints a table of contents has the other chapters' entries of the Build", () => {
  const { contentsAround } = require("../electron/services/live-preview-window.cjs");
  const units = ["a", "b", "c"].map((name) => ({ command: "input", filePath: `/p/${name}.tex` }));
  const seeds = new Map([["/p/b.tex", { page: 12 }], ["/p/c.tex", { page: 30 }]]);
  const entry = (title, page) => `\\contentsline {chapter}{\\numberline {1}${title}}{${page}}{chapter.1}%`;
  const toc = [entry("Preface", "iv"), entry("A", 1), entry("A two", 9), "\\addvspace {10\\p@ }", entry("B", 12), entry("B two", 20), entry("C", 30), ""].join("\n");
  const ask = (index) => contentsAround({ units, index, seeds, rootPath: "/p/book.tex", readText: (file) => (file === "/p/book.toc" ? toc : null) });
  assert.deepEqual(ask(0), { toc: ["", [entry("B", 12), entry("B two", 20), entry("C", 30)].join("\n")] });
  assert.deepEqual(ask(1), { toc: [[entry("Preface", "iv"), entry("A", 1), entry("A two", 9), "\\addvspace {10\\p@ }"].join("\n"), entry("C", 30)] });
  const overlays = windowOverlays({ units, index: 1, seeds: new Map([["/p/b.tex", { page: 12, counters: [] }]]), readText: () => "",
    contents: { before: "<before>", after: "<after>" } });
  assert.match(overlays.get("/p/a.tex"), /\\setcounter\{page\}\{12\}<before>\n$/);
  assert.equal(overlays.get("/p/c.tex"), "<after>\n");
});

test("a file read by a chapter belongs to that chapter", () => {
  const units = rootUnits("/p/book.tex", ROOT);
  const texts = new Map([
    ["/p/tex/one.tex", "\\input{tex/sections/a}\n"], ["/p/tex/sections/a.tex", "\\input{deep}\n"],
    ["/p/tex/sections/deep.tex", "x"], ["/p/tex/two.tex", "\\subfile{parts/b}\n"], ["/p/tex/parts/b.tex", "y"],
  ]);
  const readText = (file) => texts.get(file) ?? null;
  assert.equal(unitIndexOf("/p/tex/two.tex", units, readText, "/p"), 1);
  assert.equal(unitIndexOf("/p/tex/sections/a.tex", units, readText, "/p"), 0);
  assert.equal(unitIndexOf("/p/tex/sections/deep.tex", units, readText, "/p"), 0);
  assert.equal(unitIndexOf("/p/tex/parts/b.tex", units, readText, "/p"), 1);
  texts.set("/p/tex/two.tex", "\\input{\\subfix{../figures/one.tikz}}\\par\n");
  assert.equal(unitIndexOf("/p/figures/one.tikz", units, (file) => (file === "/p/figures/one.tikz" ? "z" : readText(file)), "/p"), 1);
  assert.equal(unitIndexOf("/p/styles/x.sty", units, readText, "/p"), -1);
});

const project = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tex64-window-test-"));
  fs.mkdirSync(path.join(dir, "tex"));
  fs.writeFileSync(path.join(dir, "book.tex"), "\\documentclass{book}\n\\begin{document}\n\\input{tex/one}\n\\input{tex/two}\n\\input{tex/three}\n\\end{document}\n");
  for (const name of ["one", "two", "three"]) fs.writeFileSync(path.join(dir, "tex", `${name}.tex`), `\\chapter{${name}}\n`);
  fs.writeFileSync(path.join(dir, "book.aux"), "\\relax\n");
  return dir;
};
const RECORD = "F{tex}{one.tex}{page}{1}{chapter}{0}\nP{tex}{one.tex}{1}{1}\nF{tex}{two.tex}{page}{90}{chapter}{1}\nP{tex}{two.tex}{91}{91}\n" +
  "F{tex}{three.tex}{page}{180}{chapter}{2}\nP{tex}{three.tex}{181}{181}\nE{250}\n";

test("a long book is probed once per Build paper, then windows follow the file being edited", async () => {
  const dir = project();
  try {
    let probes = 0;
    let finish;
    const window = new LivePreviewWindow({
      runProbe: () => { probes += 1; return new Promise((resolve) => { finish = () => resolve(RECORD); }); },
    });
    const rootPath = path.join(dir, "book.tex");
    const ask = (activePath, paper = { pages: 250, mtimeMs: 1, size: 10 }) => window.plan({
      rootPath, rootText: fs.readFileSync(rootPath, "utf8"), projectRoot: dir, activePath, paper });
    assert.deepEqual(await ask(path.join(dir, "tex", "two.tex")), { pending: true });
    assert.deepEqual(await ask(path.join(dir, "tex", "two.tex")), { pending: true });
    assert.equal(probes, 1);
    const running = window.states.get(rootPath).probing;
    finish();
    await running;
    const second = await ask(path.join(dir, "tex", "two.tex"));
    assert.equal(second.unitPath, path.join(dir, "tex", "two.tex"));
    assert.equal(second.pending, false);
    assert.match(second.overlays.get(path.join(dir, "tex", "one.tex")), /\\setcounter\{page\}\{91\}.*\\setcounter\{chapter\}\{1\}/);
    assert.equal(second.overlays.get(path.join(dir, "tex", "three.tex")), "");
    // a file that is no chapter keeps the chapter in hand
    assert.equal((await ask(path.join(dir, "book.tex"))).unitPath, path.join(dir, "tex", "two.tex"));
    const third = await ask(path.join(dir, "tex", "three.tex"));
    assert.match(third.overlays.get(path.join(dir, "tex", "two.tex")), /\\setcounter\{page\}\{181\}/);
    assert.equal(probes, 1);
    // (what the engine is told when it opens the book with any one of them)
    const sheets = window.chapterSheets(rootPath, third.outer);
    assert.deepEqual(sheets.map((c) => c.chapter), ["tex/one.tex", "tex/two.tex", "tex/three.tex"]);
    assert.deepEqual(sheets.at(-1), { chapter: "tex/three.tex", before: third.outer.before, afterFrom: third.outer.afterFrom, counters: [["chapter", 2]] });
    assert.deepEqual(second.outer.counters, [["chapter", 1]], "what the chapter's numbers count on from");
    assert.equal(sheets[1].before, second.outer.before);
    assert.deepEqual(window.chapterSheets(path.join(dir, "another.tex"), third.outer), []);
    // another session reads what this one saved
    const later = new LivePreviewWindow({ runProbe: () => { throw new Error("not probed again"); } });
    const reopened = await later.plan({ rootPath, rootText: fs.readFileSync(rootPath, "utf8"), projectRoot: dir,
      activePath: path.join(dir, "tex", "three.tex"), paper: { pages: 250, mtimeMs: 1, size: 10 } });
    assert.equal(reopened.unitPath, path.join(dir, "tex", "three.tex"));
    // a newer Build is probed again; the chapter keeps the earlier numbers meanwhile
    const stale = await ask(path.join(dir, "tex", "three.tex"), { pages: 250, mtimeMs: 2, size: 11 });
    assert.equal(stale.pending, true);
    assert.match(stale.overlays.get(path.join(dir, "tex", "two.tex")), /\\setcounter\{page\}\{181\}/);
    assert.equal(probes, 2);
    window.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a book opened again with its root in front starts in the chapter it was left in", async () => {
  const dir = project();
  try {
    const rootPath = path.join(dir, "book.tex");
    const ask = (window, activePath) => window.plan({ rootPath, rootText: fs.readFileSync(rootPath, "utf8"), projectRoot: dir,
      activePath, paper: { pages: 250, mtimeMs: 1, size: 10 } });
    const chapter = (name) => path.join(dir, "tex", `${name}.tex`);
    const first = new LivePreviewWindow({ runProbe: async () => RECORD });
    await ask(first, rootPath);
    await first.states.get(rootPath).probing;
    assert.equal((await ask(first, rootPath)).unitPath, chapter("one"), "never opened before");
    await ask(first, chapter("three"));
    await ask(first, chapter("two"));
    first.stop();
    const session = () => new LivePreviewWindow({ runProbe: () => { throw new Error("not probed again"); } });
    assert.equal((await ask(session(), rootPath)).unitPath, chapter("two"));
    assert.equal((await ask(session(), [rootPath, chapter("three")])).unitPath, chapter("three"), "the first that is in a chapter");
    fs.writeFileSync(rootPath, "\\documentclass{book}\n\\begin{document}\n\\input{tex/one}\n\\input{tex/three}\n\\end{document}\n");
    const without = session();
    without.saveUnit(dir, rootPath, chapter("two"));
    assert.equal((await ask(without, rootPath)).unitPath, chapter("one"), "that chapter is gone");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a chapter clicked while the engine starts is the one the book is opened in", async () => {
  const dir = project();
  try {
    fs.writeFileSync(path.join(dir, "book.pdf"), "%PDF-1.5 stand-in");
    const at = (name) => path.join(dir, "tex", `${name}.tex`);
    const { service, opened, edits } = windowedService(dir, { plan: (request) => {
      const unitPath = [request.activePath].flat().find((file) => file !== path.join(dir, "book.tex")) ?? at("one");
      return { unitPath, rootText: request.rootText, overlays: new Map(["one", "two", "three"].map(at).filter((file) => file !== unitPath).map((file) => [file, ""])) };
    } });
    const start = service.start;
    let started;
    let starting;
    const reached = new Promise((resolve) => { starting = resolve; });
    service.start = async () => {
      if (!started) { started = new Promise((resolve) => { service.go = resolve; }); starting(); await started; }
      return start();
    };
    const push = (activePath, sync) => service.push({ workspaceRoot: dir, rootFile: "book.tex", activePath, sync,
      buffers: [{ path: "tex/two.tex", text: "\\chapter{two} edited\n" }] });
    const first = push("book.tex", 1);
    await reached;
    // (the renderer tells main of the click; its next push waits for this answer)
    service.moveInFront({ sync: 7, activePath: "tex/three.tex" });
    service.moveInFront({ sync: 1, activePath: "tex/two.tex" });
    service.go();
    await first;
    assert.deepEqual([...opened[0].overlays].sort(), [[at("one"), ""], [at("three"), ""], [at("two"), "\\chapter{two} edited\n"]]);
    assert.deepEqual([...service.windowHollow].sort(), [at("one"), at("three")]);
    await push("tex/two.tex", 2);
    assert.equal(opened.length, 1);
    assert.deepEqual(edits.at(-1).edits.slice(1).map((edit) => edit.file).sort(), [at("one"), at("three"), at("two")]);
    service.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a moved project keeps its saved state, and drops one written with the old folder's paths", async () => {
  const dir = project();
  const moved = `${dir}-moved`;
  try {
    const ask = (window, base) => window.plan({ rootPath: path.join(base, "book.tex"), projectRoot: base,
      rootText: fs.readFileSync(path.join(base, "book.tex"), "utf8"),
      activePath: path.join(base, "tex", "three.tex"), paper: { pages: 250, mtimeMs: 1, size: 10 } });
    const first = new LivePreviewWindow({ runProbe: async () => RECORD });
    await ask(first, dir);
    await first.states.get(path.join(dir, "book.tex")).probing;
    fs.renameSync(dir, moved);
    let probes = 0;
    const later = () => new LivePreviewWindow({ runProbe: async () => { probes += 1; return RECORD; } });
    const reopened = await ask(later(), moved);
    assert.equal(reopened.unitPath, path.join(moved, "tex", "three.tex"));
    assert.equal(reopened.outer.chapter, "tex/three.tex");
    assert.equal(probes, 0);
    const folder = path.join(moved, ".tex64", "live-window");
    const file = path.join(folder, fs.readdirSync(folder).find((name) => name.endsWith(".json")));
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    const absolute = (base) => fs.writeFileSync(file, JSON.stringify({ ...saved,
      seeds: saved.seeds.map(([unit, seed]) => [path.join(base, unit), seed]) }));
    absolute(moved);
    assert.equal((await ask(later(), moved)).unitPath, path.join(moved, "tex", "three.tex"));
    assert.equal(probes, 0, "the same folder's absolute paths still count");
    absolute(dir);
    const window = later();
    assert.deepEqual(await ask(window, moved), { pending: true });
    await window.states.get(path.join(moved, "book.tex")).probing;
    assert.equal(probes, 1);
    assert.equal((await ask(window, moved)).unitPath, path.join(moved, "tex", "three.tex"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(moved, { recursive: true, force: true });
  }
});

test("a probe that broke pages differently from the Build gives no window", async () => {
  const dir = project();
  try {
    const window = new LivePreviewWindow({ runProbe: async () => RECORD });
    const rootPath = path.join(dir, "book.tex");
    const ask = () => window.plan({ rootPath, rootText: fs.readFileSync(rootPath, "utf8"), projectRoot: dir,
      activePath: path.join(dir, "tex", "two.tex"), paper: { pages: 251, mtimeMs: 1, size: 10 } });
    assert.deepEqual(await ask(), { pending: true });
    await window.states.get(rootPath).probing;
    assert.equal(await ask(), null);
    // a document that is one file is not windowed at all
    assert.equal(await window.plan({ rootPath: path.join(dir, "tex", "one.tex"), rootText: "\\begin{document}x\\end{document}",
      projectRoot: dir, paper: { pages: 300, mtimeMs: 1, size: 1 } }), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const { TdomEngineService } = require("../electron/services/tdom-engine.cjs");
const { LivePreviewPageLimit } = require("../electron/services/live-preview-page-limit.cjs");

const windowedService = (dir, { pages = 250, plan }) => {
  const asked = [];
  const service = new TdomEngineService({
    pageLimit: new LivePreviewPageLimit({ countPages: async () => pages, available: async () => 16 * 2 ** 30 }),
    loadBuildCache: async () => ({ hit: false }),
    liveWindow: { plan: async (request) => { asked.push(request); return plan(request); }, stop() {},
      chapterSheets: (rootPath, { before, afterFrom }) => [{ chapter: "tex/two.tex", before, afterFrom }] },
    pageWatchIntervalMs: 0,
  });
  const opened = [];
  const edits = [];
  service.start = async () => { Object.assign(service, { state: "ready", proc: { exitCode: null, killed: false, kill() {} }, port: 1 }); };
  service.openAfterBuildLease = async (snapshot) => {
    opened.push(snapshot);
    service.stream = { id: "stream", seq: 0 };
    return { fulfilled: false, srcRev: opened.length };
  };
  service.dispatchStream = async (fields) => { edits.push(fields); return { ok: true, srcRev: opened.length + edits.length }; };
  service.loadPersistedCanonicalBuild = async () => { throw new Error("a windowed document takes no Build"); };
  return { service, asked, opened, edits };
};

test("past the limit the engine is given the chapter in front, and keeps it while the user types", async () => {
  const dir = project();
  try {
    fs.writeFileSync(path.join(dir, "book.pdf"), "%PDF-1.5 stand-in");
    const hollow = (request) => ({
      unitPath: request.activePath, rootText: request.rootText.endsWith("% windowed") ? request.rootText : `${request.rootText}% windowed`,
      overlays: new Map([[path.join(dir, "tex", "one.tex"), "\\seed\n"], [path.join(dir, "tex", "three.tex"), ""]]),
    });
    const { service, asked, opened } = windowedService(dir, { plan: hollow });
    const push = (extra = {}) => service.push({ workspaceRoot: dir, rootFile: "book.tex", activePath: "tex/two.tex",
      buffers: [{ path: "tex/two.tex", text: "\\chapter{two} edited\n" }, { path: "tex/three.tex", text: "unsaved elsewhere\n" }], ...extra });
    const answer = await push({ fresh: true });
    assert.deepEqual([answer.ok, answer.limited, answer.srcRev], [true, undefined, 1]);
    assert.equal(service.getStatus().pageLimited, false);
    assert.equal(asked[0].activePath, path.join(dir, "tex", "two.tex"));
    assert.equal(asked[0].paper.pages, 250);
    assert.equal(opened[0].source, `${fs.readFileSync(path.join(dir, "book.tex"), "utf8")}% windowed`);
    assert.deepEqual([...opened[0].overlays].sort(), [
      [path.join(dir, "tex", "one.tex"), "\\seed\n"],
      [path.join(dir, "tex", "three.tex"), ""],
      [path.join(dir, "tex", "two.tex"), "\\chapter{two} edited\n"],
    ]);
    // the next keystroke is no open: the window is still applied to it
    service.rememberOpenedSnapshot(opened[0], 1);
    await push();
    assert.equal(asked.length, 2);
    assert.equal(asked[1].rootText, fs.readFileSync(path.join(dir, "book.tex"), "utf8"),
      "plan window changes from the project root, even when the accepted source was rewritten");
    assert.equal(opened.length, 1, "same chapter, same buffers: nothing to send");
    service.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("past the limit the engine is told where the reader is in the chapter", async () => {
  const dir = project();
  const posts = [];
  const engine = http.createServer((request, response) => {
    let body = "";
    request.on("data", (part) => { body += part; });
    request.on("end", () => {
      posts.push([request.url, JSON.parse(body || "{}")]);
      const answer = () => response.end(JSON.stringify({ ok: true, report: { srcRev: 1 }, srcRev: 1, minSrcRev: posts.length }));
      if (request.url === "/open") Promise.resolve(engine.opening?.()).then(answer);
      else answer();
    });
  });
  await new Promise((resolve) => engine.listen(0, "127.0.0.1", resolve));
  try {
    fs.writeFileSync(path.join(dir, "book.pdf"), "%PDF-1.5 stand-in");
    const at = (name) => path.join(dir, "tex", `${name}.tex`);
    const { service } = windowedService(dir, { plan: (request) => {
      const unitPath = [request.activePath].flat().find((file) => file !== path.join(dir, "book.tex")) ?? at("one");
      return { unitPath, rootText: request.rootText, overlays: new Map(["one", "two", "three"].map(at).filter((file) => file !== unitPath).map((file) => [file, ""])) };
    } });
    delete service.openAfterBuildLease;
    delete service.dispatchStream;
    service.start = async () => { Object.assign(service, { state: "ready", proc: { exitCode: null, killed: false, kill() {} }, port: engine.address().port }); };
    const push = (activePath, sync, extra = {}) => service.push({ workspaceRoot: dir, rootFile: "book.tex", activePath, sync, buffers: [], ...extra });
    // the caret moves on, and something is typed, while the engine opens it
    engine.opening = async () => {
      await service.focus({ filePath: "tex/two.tex", offset: 9 });
      void service.edit({ sync: 1, edits: [{ path: "tex/two.tex", changes: [{ offset: 11, length: 0, text: "x" }] }] });
      while (posts.length < 3) await new Promise((resolve) => setTimeout(resolve, 5));
    };
    assert.equal((await push("tex/two.tex", 1, { activeOffset: 5 })).ok, true);
    assert.deepEqual(posts[0][1].reader, { filePath: at("two"), offset: 5 });
    assert.deepEqual(posts.slice(1, 3), [["/reader", { filePath: at("two"), offset: 9 }], ["/reader", { filePath: at("two"), offset: 11 }]]);
    service.stop();

    // another chapter comes to the front meanwhile: the engine hears of it once,
    // and nothing of a file that is no chapter's
    posts.length = 0;
    const left = windowedService(dir, { plan: (request) => ({ unitPath: at("two"), rootText: request.rootText, overlays: new Map([[at("one"), ""]]) }) }).service;
    left.liveWindow.chapterOf = (_root, file) => [at("one"), at("two"), at("three")].find((unit) => unit === file) ?? null;
    delete left.openAfterBuildLease;
    left.start = async () => { Object.assign(left, { state: "ready", proc: { exitCode: null, killed: false, kill() {} }, port: engine.address().port }); };
    engine.opening = async () => {
      for (const file of ["book.tex", "tex/two.tex", "tex/three.tex", "tex/one.tex"]) left.moveInFront({ sync: 1, activePath: file });
      while (posts.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
      await new Promise((resolve) => setTimeout(resolve, 30));
    };
    await left.push({ workspaceRoot: dir, rootFile: "book.tex", activePath: "tex/two.tex", activeOffset: 5, sync: 1, buffers: [] });
    assert.deepEqual(posts.filter(([url]) => url === "/reader"), [["/reader", { leave: true }]]);
    left.stop();

    // the book's own file in front: the head of the chapter that is shown
    posts.length = 0;
    engine.opening = null;
    const other = windowedService(dir, { plan: () => ({ unitPath: at("one"), rootText: "", overlays: new Map([[at("two"), ""]]) }) }).service;
    delete other.openAfterBuildLease;
    other.start = async () => { Object.assign(other, { state: "ready", proc: { exitCode: null, killed: false, kill() {} }, port: engine.address().port }); };
    await other.push({ workspaceRoot: dir, rootFile: "book.tex", activePath: "book.tex", activeOffset: 40, sync: 1, buffers: [] });
    assert.deepEqual(posts.find(([url]) => url === "/open")[1].reader, { filePath: at("one"), offset: 0 });
    other.stop();
  } finally {
    engine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("past the limit a keystroke in a file the live chapter reads reaches the engine, and one in an emptied chapter does not", async () => {
  const dir = project();
  try {
    fs.writeFileSync(path.join(dir, "book.pdf"), "%PDF-1.5 stand-in");
    const hollow = (request) => ({
      unitPath: path.join(dir, "tex", "two.tex"), rootText: request.rootText,
      overlays: new Map([[path.join(dir, "tex", "one.tex"), "\\seed\n"], [path.join(dir, "tex", "three.tex"), ""]]),
    });
    const { service, opened, edits } = windowedService(dir, { plan: hollow });
    // the caret is in a section file of chapter two
    await service.push({ workspaceRoot: dir, rootFile: "book.tex", activePath: "tex/two/section.tex", buffers: [], fresh: true, sync: 7 });
    service.rememberOpenedSnapshot(opened[0], 1);
    const type = (file) => service.edit({ sync: 7, edits: [{ path: file, changes: [{ offset: 3, length: 0, text: "x" }] }] });
    assert.equal((await type("tex/two/section.tex")).ok, true);
    assert.deepEqual(edits.at(-1).edits, [{ file: path.join(dir, "tex", "two", "section.tex"), start: 3, end: 3, text: "x" }],
      "a file the chapter reads is typed into as the chapter's own file is");
    await type("tex/two.tex");
    assert.deepEqual(edits.at(-1).edits, [{ file: path.join(dir, "tex", "two.tex"), start: 3, end: 3, text: "x" }]);
    assert.equal(edits.length, 2);
    // the engine holds other text for an emptied chapter: ranges into it are not its ranges
    assert.deepEqual(await type("tex/three.tex"), { ok: true });
    assert.deepEqual(await service.edit({ sync: 7, edits: [{ path: "tex/one.tex", closed: true }] }), { ok: true });
    assert.equal(edits.length, 2);
    service.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a long document that cannot be windowed, or is not ready yet, stays on its Build paper", async () => {
  const dir = project();
  try {
    fs.writeFileSync(path.join(dir, "book.pdf"), "%PDF-1.5 stand-in");
    let answerWith = null;
    const { service, opened } = windowedService(dir, { plan: () => answerWith });
    const push = () => service.push({ workspaceRoot: dir, rootFile: "book.tex", activePath: "tex/two.tex", buffers: [], fresh: true });
    assert.deepEqual(await push(), { ok: true, limited: true, pages: 250 });
    answerWith = { pending: true };
    assert.deepEqual(await push(), { ok: true, limited: true, pages: 250, pending: true });
    assert.equal(service.getStatus().pageLimited, true);
    assert.equal(opened.length, 0);
    // under the limit nothing is asked of the window at all
    const short = windowedService(dir, { pages: 120, plan: () => { throw new Error("not asked"); } });
    short.service.loadPersistedCanonicalBuild = async () => null;
    assert.equal((await short.service.push({ workspaceRoot: dir, rootFile: "book.tex", buffers: [], fresh: true })).limited, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const UNBUILT_ROOT = String.raw`\documentclass{book}
\begin{document}
\frontmatter
\include{tex/preface}
\mainmatter
\part{First}
\include{tex/one}
\include{tex/two}
\appendix
\include{tex/more}
\end{document}
`;
const unbuiltProject = (words = 10) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tex64-window-unbuilt-"));
  fs.mkdirSync(path.join(dir, "tex"));
  const write = (name, text) => fs.writeFileSync(path.join(dir, name), text);
  write("book.tex", UNBUILT_ROOT);
  write("tex/preface.tex", "\\chapter{Preface}\n");
  write("tex/one.tex", `\\chapter{One}\n\\section{a}\n% \\chapter{Not one}\n\\begin{verbatim}\n\\chapter{Nor this}\n\\end{verbatim}\n\\input{tex/deep}\n${"word ".repeat(words)}`);
  write("tex/deep.tex", "\\chapter[Short]{Deep}\n");
  write("tex/two.tex", "\\chapter*{Unnumbered}\n\\chapter{Three}\n");
  write("tex/more.tex", "\\chapter{A}\n");
  return dir;
};

test("a book no Build has left a paper of is long by the text of its chapters", () => {
  const dir = unbuiltProject();
  try {
    const rootPath = path.join(dir, "book.tex");
    const isLong = (rootText = UNBUILT_ROOT) => new LivePreviewWindow().isLong({ rootPath, rootText, pages: 200 });
    const write = (name, text) => fs.writeFileSync(path.join(dir, name), text);
    assert.equal(isLong(), false);
    write("tex/deep.tex", "word ".repeat(140_000));
    assert.equal(isLong(), true, "read by a chapter");
    assert.equal(isLong(UNBUILT_ROOT.replace("\\include{tex/one}\n", "")), false);
    write("tex/deep.tex", "日本語の本文".repeat(55_000));
    assert.equal(isLong(), true, "a CJK letter takes the room of two");
    write("tex/deep.tex", "% a comment\n".repeat(80_000));
    assert.equal(isLong(), false);
    write("tex/deep.tex", `\\begin{tikzpicture}\n${"\\draw (0,0) -- (1,1);\n".repeat(50_000)}\\end{tikzpicture}\n`);
    assert.equal(isLong(), false, "a drawing's commands are no text");
    write("tex/deep.tex", "\\input{tex/one}\n");
    assert.equal(isLong(), false, "files that read each other");
    assert.equal(isLong("\\documentclass{book}\\begin{document}one file\\end{document}"), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("without a paper a chapter starts from the headings before it, and nothing is probed", async () => {
  const dir = unbuiltProject();
  try {
    const rootPath = path.join(dir, "book.tex");
    const at = (name) => path.join(dir, "tex", `${name}.tex`);
    const window = new LivePreviewWindow({ runProbe: () => { throw new Error("not probed"); } });
    const ask = (name, over = {}) => window.plan({ rootPath, rootText: UNBUILT_ROOT, projectRoot: dir, activePath: at(name), paper: null, unbuilt: true, ...over });
    assert.equal(await ask("two", { unbuilt: false }), null, "only when it is asked for");
    const two = await ask("two");
    assert.deepEqual([two.unitPath, two.pending, two.unbuilt, two.outer], [at("two"), false, true, null]);
    const seed = two.overlays.get(at("one"));
    // the class counts: \\stepcounter begins anew what the class says
    const steps = (text) => [...text.matchAll(/\\(stepcounter|setcounter)\{(\w+)\}(?:\{(\d+)\})?/g)].map((m) => m[1] === "stepcounter" ? m[2] : `${m[2]}=${m[3]}`);
    const none = ["page=1", "part=0", "chapter=0", "section=0"];
    assert.deepEqual(steps(seed), [...none, "part", "chapter", "chapter"], "the preface, the comment and the listing are not counted");
    assert.deepEqual(steps((await ask("more")).overlays.get(at("two"))), [...none, "part", "chapter=0", "section=0"], "an appendix counts anew");
    assert.equal((await ask("preface")).overlays.has(at("preface")), false);
    // a paper whose auxiliary files were cleaned away
    const cleaned = await ask("two", { paper: { pages: 250, mtimeMs: 1, size: 10 }, unbuilt: false });
    assert.deepEqual([cleaned.unbuilt, cleaned.outer, cleaned.overlays.get(at("one"))], [true, null, seed]);
    // a chapter added to the root while its window is up
    fs.writeFileSync(at("new"), "\\chapter{New}\n");
    const grown = await ask("new", { rootText: UNBUILT_ROOT.replace("\\appendix", "\\include{tex/new}\n\\appendix") });
    assert.deepEqual(steps(grown.overlays.get(at("two"))), [...none, "part", "chapter", "chapter", "chapter"]);
    // a \\part of the project's own that begins the chapters anew by itself
    fs.mkdirSync(path.join(dir, "styles"));
    const own = (text) => fs.writeFileSync(path.join(dir, "styles", "own.sty"), text);
    const twoParts = UNBUILT_ROOT.replace("\\include{tex/two}", "\\part{Second}\n\\include{tex/two}").replace("\\appendix\n", "");
    const again = async () => steps((await new LivePreviewWindow().plan({ rootPath, rootText: twoParts, projectRoot: dir,
      activePath: at("more"), paper: null, unbuilt: true })).overlays.get(at("two")));
    own("\\newcommand{\\other}{\\setcounter{chapter}{0}}\n% \\renewcommand{\\part}{\\setcounter{chapter}{0}}\n");
    assert.deepEqual(await again(), [...none, "part", "chapter", "chapter", "part", "chapter"]);
    own("\\RenewDocumentCommand{\\part}{ m m }{%\n  \\refstepcounter{part}%\n  \\setcounter{chapter}{0}%\n}\n");
    assert.deepEqual(await again(), [...none, "part", "part", "chapter=0", "chapter"]);
    // sections as units, and headings of the root's own: the window sets those before its unit itself
    const article = "\\documentclass{article}\n\\begin{document}\n\\section{Own}\n\\input{tex/s1}\n\\section{Next}\n\\input{tex/s2}\n\\input{tex/s3}\n\\end{document}\n";
    for (const name of ["s1", "s2", "s3"]) fs.writeFileSync(at(name), "\\subsection{x}\n\\subsection{y}\n");
    const parts = new LivePreviewWindow();
    const askArticle = (name) => parts.plan({ rootPath, rootText: article, projectRoot: dir, activePath: at(name), paper: null, unbuilt: true });
    assert.deepEqual(steps((await askArticle("s2")).overlays.get(at("s1"))), [...none, "section", "subsection", "subsection"]);
    assert.deepEqual(steps((await askArticle("s3")).overlays.get(at("s2"))), [...none, "section", "section", "subsection", "subsection"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a book whose paper was deleted keeps the numbers of the Build before", async () => {
  const dir = project();
  try {
    const rootPath = path.join(dir, "book.tex");
    const rootText = fs.readFileSync(rootPath, "utf8");
    const two = path.join(dir, "tex", "two.tex");
    const paper = { pages: 250, mtimeMs: 1, size: 10 };
    const ask = (window, over) => window.plan({ rootPath, rootText, projectRoot: dir, activePath: two, ...over });
    const built = new LivePreviewWindow({ runProbe: async () => RECORD });
    await ask(built, { paper });
    await built.states.get(rootPath).probing;
    await ask(built, { paper });
    const seedOf = (plan) => plan.overlays.get(path.join(dir, "tex", "one.tex"));
    assert.match(seedOf(await ask(built, { paper: null, unbuilt: true })), /\\setcounter\{page\}\{91\}/, "while Live runs");
    const later = new LivePreviewWindow({ runProbe: () => { throw new Error("not probed"); } });
    const plan = await ask(later, { paper: null, unbuilt: true });
    assert.match(seedOf(plan), /\\setcounter\{page\}\{91\}.*\\setcounter\{chapter\}\{1\}/);
    assert.equal(plan.outer, null, "there is no paper to show around it");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a long book without a paper is opened in the chapter in front, not whole, until a Build says how long it is", async () => {
  const dir = unbuiltProject(140_000);
  try {
    const at = (name) => path.join(dir, "tex", `${name}.tex`);
    let pages = 250;
    const { service, opened, edits } = windowedService(dir, { plan: () => null });
    service.pageLimit = new LivePreviewPageLimit({ countPages: async () => pages, available: async () => 16 * 2 ** 30 });
    service.liveWindow = new LivePreviewWindow({ runProbe: () => new Promise(() => {}) });
    let sync = 0;
    const push = (extra = {}) => service.push({ workspaceRoot: dir, rootFile: "book.tex", activePath: "tex/two.tex", buffers: [], sync: ++sync, ...extra });
    const type = () => service.edit({ sync, edits: [{ path: "tex/two.tex", changes: [{ offset: 0, length: 0, text: "x" }] }] });
    const answer = await push({ fresh: true });
    assert.deepEqual([answer.ok, answer.limited, answer.windowed], [true, undefined, true]);
    assert.equal(opened.length, 1);
    assert.equal(opened[0].overlays.get(at("more")), "");
    assert.equal(opened[0].overlays.get(at("one")).match(/\\stepcounter\{chapter\}/g).length, 2);
    service.rememberOpenedSnapshot(opened[0]);
    assert.equal((await type()).ok, true);
    // the first Build: past the length, so the chapter stays, with the numbers and sheets of that Build
    const lease = { projectRoot: dir, mainFile: "book.tex", released: false };
    const build = async () => {
      service.activeBuildLease = lease;
      service.rememberCanonicalBuild = () => "key";
      const adopted = await service.adoptCanonicalBuild(lease, {});
      service.activeBuildLease = null;
      return adopted;
    };
    fs.writeFileSync(path.join(dir, "book.pdf"), "%PDF-1.5 stand-in");
    fs.writeFileSync(path.join(dir, "book.aux"), "\\relax\n");
    assert.equal((await build()).adopted, false);
    assert.deepEqual(await type(), { ok: false, resync: true }, "the next edit asks for the Build's numbers");
    const sent = edits.length;
    await push();
    assert.equal(opened.length, 1);
    assert.equal(edits.length, sent + 1);
    assert.equal((await type()).ok, true);
    service.stop();

    // a document whose sources are long and whose paper is not: whole, once a Build has said so
    fs.rmSync(path.join(dir, "book.pdf"));
    await push({ fresh: true });
    service.rememberOpenedSnapshot(opened.at(-1));
    assert.equal(opened.at(-1).overlays.get(at("more")), "");
    pages = 150;
    fs.writeFileSync(path.join(dir, "book.pdf"), "%PDF-1.5 another stand-in");
    service.loadPersistedCanonicalBuild = async () => null;
    assert.equal((await build()).adopted, false);
    assert.equal((await type()).resync, true);
    const whole = await push();
    assert.deepEqual([whole.limited, whole.windowed], [undefined, false]);
    assert.equal(opened.length, 3);
    assert.equal(opened[2].overlays.size, 0);
    assert.equal(opened[2].source, UNBUILT_ROOT);
    service.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a document the engine found past the length, and no Build has a paper of, is opened again in one chapter", async () => {
  const dir = unbuiltProject();
  try {
    const { service, opened } = windowedService(dir, { plan: () => null });
    service.liveWindow = new LivePreviewWindow({ runProbe: () => { throw new Error("not probed"); } });
    service.loadPersistedCanonicalBuild = async () => null;
    const push = () => service.push({ workspaceRoot: dir, rootFile: "book.tex", activePath: "tex/two.tex", buffers: [], fresh: true });
    assert.equal((await push()).windowed, false, "short by its text");
    await service.pageLimit.observe(path.join(dir, "book.tex"), 201);
    service.stop();
    const answer = await push();
    assert.deepEqual([answer.limited, answer.windowed, opened.length], [undefined, true, 2]);
    service.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the Build paper's sheets around the chapter: before its first sheet, from the next chapter's on", () => {
  const { outerSheets } = require("../electron/services/live-preview-window.cjs");
  const units = ["a", "b", "c", "d"].map((name) => ({ command: "input", filePath: `/p/${name}.tex` }));
  const seeds = new Map([["/p/a.tex", { sheet: 3 }], ["/p/b.tex", { sheet: 39 }], ["/p/d.tex", { sheet: 80 }]]);
  const paper = { pages: 100 };
  const ask = (index) => outerSheets({ units, index, seeds, paper, rootPath: "/p/book.tex" });
  assert.deepEqual(ask(1), { pdfPath: "/p/book.pdf", pages: 100, before: 38, afterFrom: 80 }, "a chapter without a state of its own is skipped over");
  assert.deepEqual(ask(0), { pdfPath: "/p/book.pdf", pages: 100, before: 0, afterFrom: 39 }, "what the root prints before the first chapter is live with it");
  assert.deepEqual(ask(3), { pdfPath: "/p/book.pdf", pages: 100, before: 79, afterFrom: 101 }, "nothing follows the last chapter");
});

test("a blank sheet before the next chapter, and the index at the end, are the Build's", () => {
  const { outerSheets } = require("../electron/services/live-preview-window.cjs");
  const units = ["a", "b", "c"].map((name) => ({ command: "input", filePath: `/p/${name}.tex` }));
  const root = (last) => `\\begin{document}\n\\input{a}\n\\input{b}\n\\input{c}\n${last}\n\\end{document}\n`;
  const last = (index, seeds, rootText = root("")) => outerSheets({ units, index, seeds: new Map(seeds), paper: { pages: 50 }, rootPath: "/p/book.tex", rootText }).afterFrom - 1;
  const b = (seed) => [["/p/b.tex", { page: 21, sheet: 25, ...seed }]];
  assert.equal(last(0, b({ own: 24 })), 24, "the next chapter begins on the next sheet");
  assert.equal(last(0, b({ own: 23 })), 23, "a blank sheet between them");
  assert.equal(last(0, b({ own: 25 })), 24, "the next file's text begins on the page under way");
  assert.equal(last(0, b({ own: 0, counters: [["page", 19]] })), 24, "floats still to come: not known");
  assert.equal(last(0, b({ counters: [["page", 19]] })), 23, "a record without it: two pages on, on a right-hand page");
  assert.equal(last(0, b({ counters: [["page", 20]] })), 24);
  assert.equal(last(0, b({ counters: [["page", 3]] })), 24, "the pages were numbered anew");
  assert.equal(last(0, [["/p/b.tex", { page: 3, sheet: 3, own: 0 }]]), 2);
  const end = [["/p/c.tex", { page: 30, sheet: 34 }], ["/p/book.ind", { page: 41, sheet: 45, own: 43 }]];
  assert.equal(last(2, end, root("\\ifx\\a\\b\\else{\\printindex}")), 43, "nothing but the index after it");
  assert.equal(last(2, end, root("% \\printindex")), 50);
  assert.equal(last(2, end, root("\\printindex\nMore text.")), 50, "text of the root after the index is live with the last chapter");
});

test("the engine is told of the outer sheets once, and again when the chapter changes", async () => {
  const dir = project();
  const http = require("node:http");
  const posts = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => { posts.push([req.url, JSON.parse(body)]); res.setHeader("Content-Type", "application/json"); res.end("{\"ok\":true}"); });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    fs.writeFileSync(path.join(dir, "book.pdf"), "%PDF-1.5 stand-in");
    let before = 90;
    const { service, opened } = windowedService(dir, { plan: (request) => ({
      unitPath: request.activePath, overlays: new Map([[path.join(dir, "tex", "one.tex"), `\\seed${before}\n`]]),
      outer: { pdfPath: path.join(dir, "book.pdf"), pages: 250, before, afterFrom: before + 90 },
    }) });
    service.start = async () => { Object.assign(service, { state: "ready", proc: { exitCode: null, killed: false, kill() {} }, port: server.address().port }); };
    service.openAfterBuildLease = async (snapshot) => {
      opened.push(snapshot);
      service.rememberOpenedSnapshot(snapshot, 1);
      service.stream = { id: "stream", seq: 0 };
      return { fulfilled: true, srcRev: 1 };
    };
    const push = (extra = {}) => service.push({ workspaceRoot: dir, rootFile: "book.tex", activePath: "tex/two.tex", buffers: [], ...extra });
    await push({ fresh: true });
    assert.deepEqual(posts, [["/outer", { pdfPath: path.join(dir, "book.pdf"), pages: 250, before: 90, afterFrom: 180 }]]);
    await push();
    assert.equal(posts.length, 1, "the same sheets are not sent again");
    assert.deepEqual([opened[0].book.before, opened[0].book.chapters], [90, [{ chapter: "tex/two.tex", before: 90, afterFrom: 180 }]],
      "the open names them too, and those of every chapter");
    before = 180;
    await push().catch(() => {});
    assert.deepEqual(posts.filter(([url]) => url === "/outer").at(-1)[1].before, 180);
    service.stop();
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("child typing and save keep the root session after one failed edit stream", async (t) => {
  const dir = project();
  const posts = [];
  let failEdit = false;
  let streams = 0;
  const server = require("node:http").createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    posts.push([req.url, JSON.parse(body)]);
    res.writeHead(req.url === "/edit" && failEdit ? 409 : 200, { "Content-Type": "application/json" });
    failEdit = false;
    res.end(JSON.stringify(req.url === "/open" ? { srcRev: posts.length, editStream: `s${++streams}` } : { minSrcRev: posts.length }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));

  const service = new TdomEngineService({ pageWatchIntervalMs: 0 });
  Object.assign(service, { state: "ready", port: server.address().port, proc: { exitCode: null, killed: false, kill() {} } });
  service.editAgent = new (require("node:http").Agent)({ keepAlive: false, maxSockets: 1 });
  service.checkPageLimit = async () => ({ limited: false });
  service.loadPersistedCanonicalBuild = async () => null;
  t.after(async () => {
    service.stop();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const book = path.join(dir, "book.tex");
  const child = path.join(dir, "tex/two.tex");
  const rootText = fs.readFileSync(book, "utf8");
  const push = (buffers) => service.push({ workspaceRoot: dir, rootFile: "book.tex", activePath: "tex/two.tex", buffers });
  await push([]);
  failEdit = true;
  await push([{ path: "tex/two.tex", text: "First child edit.\n" }]);
  // a stream the engine does not answer leaves its text unknown: the document opens again
  assert.deepEqual(posts.map(([endpoint]) => endpoint), ["/open", "/edit", "/open"]);
  assert.equal(posts[2][1].text, rootText);
  assert.deepEqual(posts[2][1].overlays, [{ filePath: child, text: "First child edit.\n" }]);

  const text = "Second child edit.\n";
  await push([{ path: "tex/two.tex", text }]);
  assert.deepEqual(posts.at(-1), ["/edit", { stream: "s2", seq: 1, resync: true, replaceOverlays: true,
    edits: [{ full: rootText }, { file: child, full: text }] }]);
  fs.writeFileSync(child, text);
  await push([]);
  assert.deepEqual(posts.at(-1)[1].edits, [{ full: rootText }], "a saved child is read from disk again");

  const start = rootText.indexOf("\n");
  const edited = rootText.slice(0, start) + " % edited" + rootText.slice(start);
  await push([{ path: "book.tex", text: edited }]);
  assert.deepEqual(posts.at(-1)[1].edits, [{ full: edited }]);
  await push([]);
  assert.deepEqual(posts.at(-1)[1].edits, [{ full: rootText }], "discarding a dirty root restores the disk source without reopening");
  assert.equal(posts.filter(([endpoint]) => endpoint === "/open").length, 2);
});

test("the Build's labels reach the chapter through a file, and only where the path is one LaTeX can read", () => {
  const { buildLabels } = require("../electron/services/live-preview-window.cjs");
  const files = new Map([
    ["/p/book.aux", "\\relax\n\\newlabel{a}{{1}{2}}\n\\newlabel{open}{{1}{2}\n\\@input{tex/two.aux}\n\\bibcite{x}{1}\n\\@writefile{toc}{x}\n"],
    ["/p/tex/two.aux", "\\newlabel{b}{{3}{4}{title}{section.3}{}}\n\\@setckpt{tex/two}{\\setcounter{page}{9}}\n"],
  ]);
  assert.deepEqual(buildLabels("/p/book.aux", (file) => files.get(file) ?? null),
    ["\\newlabel{a}{{1}{2}}", "\\newlabel{b}{{3}{4}{title}{section.3}{}}"]);
  // (what a class wrote of the whole document at its end: a chapter by itself would count only itself)
  files.set("/p/book.aux", "\\newlabel{a}{{1}{2}}\n\\gdef\\chaptersinall{19}\n\\gdef \\my@parts {3}\n\\gdef\\open{1\n\\gdef\\takes#1{x}\n\\gdef\\holds{#1}\n\\gdef \\LT@i {\\LT@entry {1}{9pt}}\n\\gdef \\@abspage@last{435}\n");
  assert.deepEqual(buildLabels("/p/book.aux", (file) => files.get(file) ?? null),
    ["\\newlabel{a}{{1}{2}}", "\\gdef\\chaptersinall{19}", "\\gdef \\my@parts {3}"]);
  const seed = { page: 7, counters: [] };
  assert.equal(seedText(seed, "/p/.tex64/live-window/x.labels.tex"),
    "\\begingroup\\input{/p/.tex64/live-window/x.labels.tex}\\endgroup\\clearpage\\setcounter{page}{7}");
  assert.equal(seedText(seed, "/p/100%/x.labels.tex"), "\\clearpage\\setcounter{page}{7}");
  assert.equal(seedText(seed, null), "\\clearpage\\setcounter{page}{7}");
});

test("a Build carries the record only for a long LuaLaTeX book in chapters that has no pretex of its own", async () => {
  const { wantsBuildRecord, buildRecordArgs } = require("../electron/services/live-preview-window.cjs");
  const dir = project();
  try {
    const rootPath = path.join(dir, "book.tex");
    const ask = (over = {}) => wantsBuildRecord({ projectRoot: dir, rootPath, engine: "lualatex", extraArgs: [], limit: 200,
      countPages: async () => 250, ...over });
    assert.equal(await ask(), true);
    assert.equal(await ask({ countPages: async () => 200 }), false, "within the Live length");
    assert.equal(await ask({ countPages: async () => { throw new Error("no paper yet"); } }), false);
    const unbuilt = { countPages: async () => { throw new Error("no paper yet"); }, limit: 0 };
    assert.equal(await ask(unbuilt), true, "the first Build of a book long by its text");
    assert.equal(await ask({ engine: "uplatex" }), false);
    assert.equal(await ask({ extraArgs: ["-usepretex=\\def\\x{}"] }), false);
    assert.equal(await ask({ rootPath: path.join(dir, "tex", "one.tex") }), false, "one file, no chapters");
    fs.writeFileSync(path.join(dir, ".latexmkrc"), "$lualatex = 'lualatex -synctex=1 %O %S';\n$out_dir = 'build';\n");
    assert.equal(await ask(), true, "a project's own command is kept and only given the code");
    fs.writeFileSync(path.join(dir, ".latexmkrc"), "$pre_tex_code = '\\\\def\\\\draft{1}';\n$lualatex = 'lualatex %O %P';\n");
    assert.equal(await ask(), false);
    const args = buildRecordArgs();
    assert.equal(args[0], "-e");
    assert.match(args[1], /^\$pre_tex_code = q\{\\makeatletter.*\\makeatother\}; \$lualatex =~ s\/%S\/%P\/ unless \$lualatex =~ \/%P\/;$/);
    assert.equal(/[\n'"`]|\$(?!pre_tex_code|lualatex)/.test(args[1]), false, "nothing a shell or Perl would read as its own");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the record a Build wrote down starts the window without a probe, for that paper only", async () => {
  const { saveBuildRecord } = require("../electron/services/live-preview-window.cjs");
  const dir = project();
  try {
    const rootPath = path.join(dir, "book.tex");
    const pdfPath = path.join(dir, "book.pdf");
    fs.writeFileSync(pdfPath, "%PDF-1.5 stand-in");
    fs.writeFileSync(path.join(dir, "staged.t64w"), RECORD);
    assert.equal(saveBuildRecord({ projectRoot: dir, rootPath, pdfPath, recordPath: path.join(dir, "staged.t64w") }), true);
    assert.equal(saveBuildRecord({ projectRoot: dir, rootPath, pdfPath, recordPath: path.join(dir, "missing.t64w") }), false);
    const stats = fs.statSync(pdfPath);
    let probes = 0;
    const window = new LivePreviewWindow({ runProbe: () => { probes += 1; return new Promise(() => {}); } });
    const ask = (paper) => window.plan({ rootPath, rootText: fs.readFileSync(rootPath, "utf8"), projectRoot: dir,
      activePath: path.join(dir, "tex", "two.tex"), paper });
    const plan = await ask({ pages: 250, mtimeMs: stats.mtimeMs, size: stats.size });
    assert.equal(plan.pending, false);
    assert.match(plan.overlays.get(path.join(dir, "tex", "one.tex")), /\\setcounter\{page\}\{91\}/);
    assert.equal(probes, 0);
    // another paper (a Build that did not carry the record) is probed as before
    assert.deepEqual(await ask({ pages: 250, mtimeMs: stats.mtimeMs + 5, size: stats.size }).then((p) => p.pending), true);
    assert.equal(probes, 1);
    window.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
