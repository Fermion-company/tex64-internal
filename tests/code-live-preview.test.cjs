"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");

const source = fs.readFileSync(require.resolve("../web-src/app/code-live-preview.ts"), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2019 },
}).outputText;

// Drive the real controller with a deterministic clock and host callbacks.
// Polls are explicit so tests can distinguish retries from external refreshes.
const createClock = () => {
  let now = 1000, nextId = 1;
  const timers = new Map();
  const firedAt = [];
  return {
    now: () => now,
    firedAt,
    setTimeout(fn, delay) {
      const id = nextId++;
      timers.set(id, { fn, at: now + delay });
      return id;
    },
    clearTimeout: id => timers.delete(id),
    async advance(ms) {
      await Promise.resolve();
      const end = now + ms;
      while (true) {
        const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > end) break;
        const [id, timer] = next;
        timers.delete(id);
        now = timer.at;
        firedAt.push(now);
        timer.fn();
        await Promise.resolve();
      }
      now = end;
    },
  };
};

const setup = async ({ ready = true, initialPath = "/project/main.tex", rootFile = null, dirty = true, limitedAtStart = false, documentResolution = {}, failingStart = null, initialText = "initial", holdPushes = false, windowed = false } = {}) => {
  const clock = createClock();
  const pdfCompiles = [], pdfPapers = [], commandChecks = [], errors = [];
  let unavailable = null, pdfError = null, pdfWarning = null;
  const pushes = [], edits = [], focuses = [], polls = new Map(), listeners = new Map();
  let text = initialText, enabled = true, changeSettings, contentChanged, cursorChanged, engineExited;
  let limited = limitedAtStart, starts = 0, compileEngine = "lualatex", editAnswer = null;
  let startAnswer = failingStart, crashOnPush = false, heldPushes = holdPushes ? [] : null;
  const openingPapers = new Set();
  const fronts = [];
  const shown = [], status = { running: true, state: "ready", pageLimited: false };
  const model = { path: initialPath };
  const editor = {
    getValue: () => text,
    getModel: () => model,
    getPosition: () => ({ lineNumber: 1, column: 1 }),
    onDidChangeCursorPosition(fn) { cursorChanged = fn; return { dispose() { cursorChanged = null; } }; },
  };
  model.getOffsetAt = () => 0;
  // The controller reads the buffer and its changes from the model, as Monaco reports them.
  let version = 1;
  model.getValue = () => text;
  model.getVersionId = () => version;
  model.onDidChangeContent = (fn) => { contentChanged = (event) => { version += 1; fn(event); }; return { dispose() {} }; };
  const monacoApi = { editor: {
    getModels: () => [model],
    onDidCreateModel: () => ({ dispose() {} }),
    onWillDisposeModel: () => ({ dispose() {} }),
  } };
  const group = {
    editor, currentFilePath: model.path, isDirty: dirty, isComposing: false,
    viewer: {
      showFallbackPreview(target, data) { pdfPapers.push({ target, data, previousLiveUrl: shown.at(-1) }); },
      setLivePreview(url) { if (shown.at(-1) !== url) shown.push(url); },
      getViewerMode: () => "editor",
    },
  };
  const window = {
    tex64Tdom: {
      start: async (engine) => {
        if (engine !== "lualatex") return { ok: true, fallback: true };
        starts += 1;
        if (startAnswer) return startAnswer;
        return { ok: true, url: "http://preview" };
      },
      stop() {},
      async commandAvailable(name) { commandChecks.push(name); return name !== unavailable; },
      async compilePdf(payload) {
        pdfCompiles.push(payload);
        if (pdfError) return { ok: false, error: pdfError };
        if (unavailable) return { ok: false, code: "TDOM_TEX_COMMAND_MISSING", command: unavailable };
        return { ok: true, generation: pdfCompiles.length, data: "PDF " + pdfCompiles.length, warning: pdfWarning };
      },
      status: async () => status,
      push(payload) {
        pushes.push({ at: clock.now(), payload });
        if (crashOnPush) {
          // the engine dies opening the document: the request fails and main reports the exit
          queueMicrotask(() => engineExited({ error: "tdom engine exited (code=null signal=SIGSEGV)" }));
          return Promise.reject(new Error("socket hang up"));
        }
        if (heldPushes) return new Promise(resolve => heldPushes.push(() => resolve({ ok: true, url: "http://preview", srcRev: pushes.length, windowed: true })));
        if (limited) return Promise.resolve({ ok: true, limited: true, pages: 389, ...(limited === "pending" ? { pending: true } : {}) });
        return Promise.resolve({ ok: true, url: "http://preview", srcRev: pushes.length, ...(windowed ? { windowed: true } : {}) });
      },
      async inFront(payload) { fronts.push(payload); },
      edit(payload) {
        edits.push({ at: clock.now(), payload });
        const answer = editAnswer ?? { ok: true, srcRev: pushes.length + edits.length };
        editAnswer = null;
        return Promise.resolve(answer);
      },
      onEngineExited(fn) { engineExited = fn; return () => {}; },
      onOpeningPaper(fn) { openingPapers.add(fn); return () => { openingPapers.delete(fn); }; },
      keptPaper: async () => ({ ok: true }),
      focus: async payload => { focuses.push({ at: clock.now(), payload }); },
    },
    addEventListener: (name, fn) => listeners.set(name, fn),
    setInterval: (fn, ms) => { polls.set(ms, fn); return ms; },
    clearInterval: id => polls.delete(id),
  };
  const exported = {};
  new Function("exports", "require", "window", "Date", "setTimeout", "clearTimeout", compiled)(
    exported,
    name => {
      if (name.endsWith("editor-settings-store.js")) return { editorSettings: {
        isEnabled: () => enabled,
        subscribe: fn => { changeSettings = fn; },
      } };
      if (name === "./i18n.js") return { uiText: english => english };
      if (name.endsWith("model-path.js")) return { getEditorModelPath: model => model.path };
      throw new Error(`Unexpected import: ${name}`);
    },
    window, { now: clock.now }, clock.setTimeout, clock.clearTimeout,
  );
  const api = exported.initCodeLivePreview({
    getMonacoApi: () => monacoApi,
    getActiveGroup: () => group,
    getEditorGroups: () => [group],
    getAppMode: () => "code",
    getWorkspaceRoot: () => "/project",
    getRootFile: () => rootFile ?? group.currentFilePath,
    getDirtyFileSnapshots: () => [],
    getCompileEngine: () => compileEngine,
    showFirstPaper() {},
    closeFirstPaper() {},
    onRuntimeError(value) { errors.push(value); },
    ...documentResolution,
  });
  if (ready) {
    await clock.advance(160);
    assert.equal(pushes.length, 1);
    pushes.length = focuses.length = clock.firedAt.length = 0;
  }
  return {
    clock, pushes, edits, focuses, group, api, pdfCompiles, pdfPapers,
    // A change the editor made without saying where (a flush).
    edit(value) { text = value; contentChanged({ isFlush: true, changes: [] }); },
    // The editor's own report of one change: [offset, length, text], or several (multi-cursor).
    type(value, ...changes) {
      text = value;
      contentChanged({ isFlush: false, changes: changes.map(([rangeOffset, rangeLength, change]) => ({ rangeOffset, rangeLength, text: change })) });
    },
    cursor: () => cursorChanged(),
    engineExit: (state = {}) => engineExited(state),
    // What main says of the paper while it holds a push (preview:openingPaper).
    openingPaper: (paper) => { for (const heard of [...openingPapers]) heard(paper); },
    answerNextEdit(answer) { editAnswer = answer; },
    poll: () => polls.get(200)(),
    switchFile(path, value) { model.path = group.currentFilePath = path; text = value; },
    setEnabled(value) { enabled = value; changeSettings({ kind: "flag", id: "preview.realtime" }); },
    setLimited(value) { limited = value; },
    setEngine(value) { compileEngine = value; },
    setMissing(value) { unavailable = value; },
    setPdfError(value) { pdfError = value; },
    setPdfWarning(value) { pdfWarning = value; },
    failStart(answer) { startAnswer = answer; },
    setCrashOnPush(value) { crashOnPush = value; },
    answerPushes() { const held = heldPushes; heldPushes = null; for (const answer of held) answer(); },
    fronts,
    commandChecks, errors,
    starts: () => starts,
    shown, status,
    health: () => polls.get(2000)(),
    buildState: (detail) => listeners.get("tex64:build-state")({ detail }),
    buildSuccess: () => listeners.get("tex64:build-state")({ detail: {
      state: "success", workspaceRoot: "/project", targetFile: group.currentFilePath,
    } }),
  };
};

const pushedText = push => push.payload.buffers[0].text;
const sentChanges = edit => edit.payload.edits;

test("startup opens the document with one whole push and offers the first paper once", async () => {
  const offered = [];
  const h = await setup({ ready: false, documentResolution: { showFirstPaper: target => offered.push(target.pdfPath) } });
  await h.clock.advance(16);
  assert.equal(h.pushes.length, 1);
  assert.equal(pushedText(h.pushes[0]), "initial");
  assert.equal(h.shown.at(-1), "http://preview");
  h.api.refreshSource();
  await h.clock.advance(16);
  assert.equal(h.pushes.length, 2);
  assert.equal(offered.length, 1);
});

test("a typed character goes to the engine as the editor reported it, inside the editor's call; a brace or a command when the call returns", async () => {
  const h = await setup();
  h.type("initialx", [7, 0, "x"]);
  assert.deepEqual(h.edits.map(sentChanges), [[{ path: "/project/main.tex", changes: [{ offset: 7, length: 0, text: "x" }] }]],
    "sent before the editor paints");
  h.type("initialx\\begin{", [8, 0, "\\begin{"]);
  assert.equal(h.edits.length, 1);
  h.type("initialx\\begin{}", [15, 0, "}"]); // the editor closes the brace in the same call
  await h.clock.advance(0);
  assert.deepEqual(sentChanges(h.edits[1])[0].changes,
    [{ offset: 8, length: 0, text: "\\begin{" }, { offset: 15, length: 0, text: "}" }]);
  h.type("ab", [0, 1, "a"], [5, 0, "b"]); // two cursors: one request
  await h.clock.advance(0);
  assert.equal(h.edits.length, 3);
  assert.equal(sentChanges(h.edits[2])[0].changes.length, 2);
  h.edit("replaced"); // a flush names no range: the file goes whole
  await h.clock.advance(0);
  assert.deepEqual(sentChanges(h.edits[3]), [{ path: "/project/main.tex", full: "replaced" }]);
  assert.equal(h.pushes.length, 0, "no whole text on the way of a keystroke");
});

test("an IME composition goes to the engine as it is typed, and its commit with it", async () => {
  const h = await setup();
  h.group.isComposing = true;
  h.type("initialk", [7, 0, "k"]);
  h.type("initialか", [7, 1, "か"]);
  h.type("initialかん", [8, 0, "ん"]);
  h.group.isComposing = false;
  h.type("initial漢", [7, 2, "漢"]);
  assert.deepEqual(h.edits.map(edit => sentChanges(edit)[0].changes[0].text), ["k", "か", "ん", "漢"]);
  assert.equal(h.pushes.length, 0);
});

test("an engine that lost the edit stream gets the whole text once, and typing continues as ranges", async () => {
  const h = await setup();
  h.answerNextEdit({ ok: false, resync: true });
  h.type("initialx", [7, 0, "x"]);
  h.type("initialxy", [8, 0, "y"]);
  await h.clock.advance(0);
  assert.equal(h.pushes.length, 1);
  assert.equal(pushedText(h.pushes[0]), "initialxy");
  h.type("initialxyz", [9, 0, "z"]);
  assert.deepEqual(sentChanges(h.edits.at(-1))[0].changes, [{ offset: 9, length: 0, text: "z" }]);
  assert.equal(h.edits.at(-1).payload.sync, h.pushes[0].payload.sync);
});

test("an engine that exits is started again, keeps the last paper and gets the manuscript typed meanwhile", async () => {
  const h = await setup();
  const shownBefore = h.shown.slice();
  const startsBefore = h.starts();
  h.engineExit();
  h.type("initial typed while down", [7, 0, " typed while down"]);
  assert.equal(h.edits.length, 0, "no ranges into a text the new engine does not hold");
  assert.deepEqual(h.shown, shownBefore);
  await h.clock.advance(16);
  assert.equal(h.starts(), startsBefore + 1);
  assert.equal(pushedText(h.pushes.at(-1)), "initial typed while down");
  assert.equal(h.shown.at(-1), "http://preview");
});

test("switching files inside one document sends nothing; a chapter's first change goes whole, then as ranges", async () => {
  const h = await setup({ initialPath: "ch/one.tex", rootFile: "main.tex", dirty: false });
  h.switchFile("ch/two.tex", "Second chapter");
  h.poll();
  await h.clock.advance(16);
  assert.equal(h.pushes.length, 0);
  h.type("SecondX chapter", [6, 0, "X"]);
  assert.deepEqual(sentChanges(h.edits[0]), [{ path: "ch/two.tex", full: "SecondX chapter" }]);
  h.type("SecondXY chapter", [7, 0, "Y"]);
  assert.deepEqual(sentChanges(h.edits[1]), [{ path: "ch/two.tex", changes: [{ offset: 7, length: 0, text: "Y" }] }]);
});

test("a shared chapter and style keep the selected manuscript while an explicit root switches papers", async () => {
  const main = "main.tex", letter = "letter.tex", chapter = "shared.tex";
  let including = [main, letter];
  const h = await setup({ initialPath: letter, documentResolution: {
    getRootFile: () => main,
    getDocumentFor: path => path === chapter ? main : path,
    getDocumentsIncluding: path => path === chapter ? including : [],
  } });
  for (const path of ["layout.sty", chapter]) {
    h.switchFile(path, "changed " + path);
    h.poll();
    await h.clock.advance(16);
    assert.equal(h.pushes.length, 0, "the open manuscript stays live");
  }
  including = []; // main supplied a binding root for the chapter
  h.poll();
  await h.clock.advance(16);
  assert.equal(h.pushes.at(-1).payload.rootFile, main);
});

test("a chapter opened first follows its book, and waits for main to name it", async () => {
  const book = "all.tex", chapter = "tex/one.tex";
  const source = "% note\n\\documentclass[../all]{subfiles}\n\\begin{document}\nOne\n\\end{document}\n";
  const open = async (over = {}) => {
    let answered = false, built = null;
    const h = await setup({ ready: false, initialPath: chapter, initialText: source, documentResolution: {
      getRootFile: () => null,
      getLastBuildTarget: () => built,
      getDocumentFor: path => path === chapter && !answered ? undefined : path,
      getDocumentsIncluding: path => path === chapter && answered ? [book] : [],
      ...over,
    } });
    await h.clock.advance(400);
    h.poll();
    await h.clock.advance(400);
    return { h, answer() { answered = true; }, build(path) { built = path; } };
  };
  const { h, answer, build } = await open();
  assert.equal(h.pushes.length, 0, "nothing is sent before the answer");
  answer();
  h.poll();
  await h.clock.advance(400);
  assert.equal(h.pushes.at(-1).payload.rootFile, book);
  assert.equal(h.pushes.at(-1).payload.activePath, chapter);
  assert.equal(typeof h.pushes.at(-1).payload.activeOffset, "number", "where the caret stands in it");
  // the chapter built on its own is the document asked for
  build(chapter);
  h.poll();
  await h.clock.advance(400);
  assert.equal(h.pushes.at(-1).payload.rootFile, chapter);
  // several books read it: none is guessed
  const shared = await open({ getDocumentFor: path => path, getDocumentsIncluding: () => ["a.tex", "b.tex"] });
  assert.equal(shared.h.pushes.at(-1).payload.rootFile, chapter);
});

test("of several books that read a chapter, Live takes the one built, else the one the chapter names, not the detected root", async () => {
  const chapter = "tex/one.tex";
  const open = async (over) => {
    const h = await setup({ ready: false, initialPath: chapter,
      initialText: "\\documentclass[../b]{subfiles}\n\\begin{document}\nOne\n\\end{document}\n",
      documentResolution: { getRootFile: () => "a.tex", getRootSource: () => "auto", getLastBuildTarget: () => null,
        getDocumentFor: path => path, getDocumentsIncluding: () => ["a.tex", "b.tex", "c.tex"], ...over } });
    await h.clock.advance(400);
    return h.pushes.at(-1).payload.rootFile;
  };
  assert.equal(await open({}), "b.tex");
  assert.equal(await open({ getLastBuildTarget: () => "c.tex" }), "c.tex");
  assert.equal(await open({ getLastBuildTarget: () => "c.tex", getRootSource: () => "manual" }), "a.tex");
  // the class line names a book main does not know: the detected root is all there is
  assert.equal(await open({ getDocumentsIncluding: () => ["a.tex", "c.tex"] }), "a.tex");
});

test("a file clicked while main still holds the push is told to main, and asked for whole after the answer", async () => {
  const root = "/project/main.tex", chapter = "/project/tex/two.tex";
  const h = await setup({ ready: false, rootFile: root, holdPushes: true, documentResolution: { getDocumentFor: () => root } });
  await h.clock.advance(400);
  assert.equal(h.pushes.length, 1);
  const { sync } = h.pushes[0].payload;
  h.poll();
  assert.deepEqual(h.fronts, [], "nothing moved");
  h.switchFile(chapter, "two");
  h.poll();
  h.poll();
  assert.deepEqual(h.fronts, [{ sync, activePath: chapter }], "once");
  assert.equal(h.pushes.length, 1, "no second push meanwhile");
  h.answerPushes();
  await h.clock.advance(16);
  h.poll();
  await h.clock.advance(16);
  assert.equal(h.pushes.at(-1).payload.activePath, chapter);
  h.switchFile(root, "initial");
  h.poll();
  assert.equal(h.fronts.length, 1, "an answered push is not moved");
});

test("switching the preview off sends nothing, and on again sends the latest text whole", async () => {
  const h = await setup();
  h.setEnabled(false);
  h.type("initialz", [7, 0, "z"]);
  await h.clock.advance(500);
  assert.equal(h.edits.length, 0);
  assert.equal(h.pushes.length, 0);
  h.setEnabled(true);
  await h.clock.advance(16);
  assert.deepEqual(h.pushes.map(pushedText), ["initialz"]);
});

test("changing the active TeX engine recompiles unchanged source while preserving the last paper", async () => {
  const h = await setup();
  for (const engine of ["xelatex", "pdflatex", "uplatex"]) {
    h.setEngine(engine);
    h.poll();
    await h.clock.advance(2000);
    const payload = h.pdfCompiles.at(-1);
    assert.equal(payload.engine, engine);
    assert.equal(payload.buffers[0].text, "initial");
    assert.equal(h.pdfPapers.at(-1).data, "PDF " + h.pdfCompiles.length);
  }
  assert.equal(h.pdfPapers[0].previousLiveUrl, "http://preview");
  assert.equal(h.pdfCompiles.length, 3);
});

test("installing the missing converter resumes the same paper without edits or failed recompiles", async () => {
  const h = await setup();
  h.setEngine("uplatex");
  h.setMissing("dvipdfmx");
  h.poll();
  await h.clock.advance(2500);
  assert.match(h.errors.at(-1), /dvipdfmx/);
  await h.clock.advance(5000);
  await h.health();
  assert.deepEqual(h.commandChecks, ["dvipdfmx"]);
  assert.equal(h.pdfCompiles.length, 1);
  h.setMissing(null);
  await h.clock.advance(5000);
  await h.health();
  await h.clock.advance(2000);
  assert.equal(h.pdfPapers.at(-1).data, "PDF 2");
  assert.equal(h.errors.at(-1), null);
});

test("cursor focus retains its 160ms debounce", async () => {
  const h = await setup();
  const start = h.clock.now();
  h.cursor();
  await h.clock.advance(159);
  assert.equal(h.focuses.length, 0);
  await h.clock.advance(1);
  assert.equal(h.focuses[0].at - start, 160);
});

test("a document past the resident length limit still prints edits without restarting the engine", async () => {
  const h = await setup({ ready: false, limitedAtStart: true });
  await h.clock.advance(160);
  assert.equal(h.pushes.length, 1);
  assert.equal(h.starts(), 1);
  assert.equal(h.shown.includes("http://preview"), false);

  h.edit("typed while limited");
  h.poll();
  await h.clock.advance(500);
  h.poll();
  await h.clock.advance(500);
  assert.equal(h.pushes.length, 1);
  assert.equal(h.starts(), 1);
  assert.equal(h.pdfCompiles.at(-1).buffers[0].text, "typed while limited");
  assert.equal(h.pdfPapers.at(-1).data, "PDF " + h.pdfCompiles.length);
});

test("while main is preparing the chapter of a long document the push is asked again, and Live starts when it is ready", async () => {
  const h = await setup({ ready: false, limitedAtStart: "pending" });
  await h.clock.advance(160);
  assert.equal(h.pushes.length, 1);
  assert.equal(typeof h.pushes[0].payload.activePath, "string");
  assert.equal(h.shown.includes("http://preview"), false);
  await h.clock.advance(5_000);
  assert.equal(h.pushes.length, 2);
  h.setLimited(false);
  await h.clock.advance(5_000);
  assert.equal(h.pushes.length, 3);
  assert.equal(h.shown.includes("http://preview"), true);
  await h.clock.advance(20_000);
  assert.equal(h.pushes.length, 3, "nothing is asked again once Live runs");
});

test("a Build asks again for a limited document, and Live starts once its paper is under the limit", async () => {
  const h = await setup({ ready: false, limitedAtStart: true });
  await h.clock.advance(160);
  h.buildSuccess();
  await h.clock.advance(50);
  assert.equal(h.pushes.length, 2);
  assert.equal(h.shown.includes("http://preview"), false);

  h.setLimited(false);
  h.buildSuccess();
  await h.clock.advance(50);
  assert.equal(h.pushes.length, 3);
  assert.equal(h.starts(), 1);
  assert.equal(h.shown.at(-1), "http://preview");
  h.type("initialx", [7, 0, "x"]);
  await h.clock.advance(50);
  assert.equal(h.pushes.length, 3);
  assert.equal(h.edits.length, 1);
});

test("another document leaves the length limit behind", async () => {
  const h = await setup({ ready: false });
  h.setLimited(true);
  await h.clock.advance(160);
  h.setLimited(false);
  h.switchFile("/project/short.tex", "a short document");
  h.poll();
  await h.clock.advance(160);
  assert.equal(h.pushes.at(-1).payload.rootFile, "/project/short.tex");
  assert.equal(h.shown.at(-1), "http://preview");
});

test("a document that grows past the resident limit switches to an updated PDF without restarting", async () => {
  const h = await setup();
  assert.equal(h.shown.at(-1), "http://preview");
  const startsBefore = h.starts();
  h.setLimited(true);
  h.engineExit({ pageLimited: true }); // main stopped the engine
  await h.clock.advance(10);
  h.poll();
  await h.clock.advance(500);
  assert.equal(h.shown.at(-1), null);
  assert.equal(h.starts(), startsBefore);
  assert.equal(h.pushes.length, 1, "main is asked for one chapter of it");
  await h.clock.advance(900);
  assert.equal(h.pdfCompiles.at(-1).buffers[0].text, "initial");
  assert.equal(h.pdfPapers.at(-1).data, "PDF 1");
});

test("a document stopped at the length goes on with one chapter of it when main can follow one", async () => {
  const h = await setup();
  h.engineExit({ pageLimited: true });
  await h.clock.advance(500);
  assert.equal(h.pushes.length, 1);
  assert.equal(h.shown.at(-1), "http://preview");
  assert.equal(h.pdfCompiles.length, 0, "the whole document is not typeset");
});

test("a pane opened for a paper that does not come is closed until the whole document is typeset", async () => {
  const pane = [];
  const saved = { paper: false };
  const h = await setup({ documentResolution: {
    showFirstPaper: () => { pane.push("open"); }, closeFirstPaper: () => { pane.push("close"); }, hasSavedPaper: () => saved.paper } });
  assert.deepEqual(pane, ["open"]);
  h.setLimited(true);
  h.engineExit({ pageLimited: true });
  await h.clock.advance(20);
  assert.deepEqual(pane.slice(0, 2), ["open", "close"]);
  await h.clock.advance(1500);
  assert.equal(h.pdfPapers.at(-1).data, "PDF 1");
  assert.deepEqual(pane, ["open", "close", "open"]);

  pane.length = 0;
  saved.paper = true;
  const built = await setup({ documentResolution: {
    showFirstPaper: () => { pane.push("open"); }, closeFirstPaper: () => { pane.push("close"); }, hasSavedPaper: () => saved.paper } });
  built.setLimited(true);
  built.engineExit({ pageLimited: true });
  await built.clock.advance(1500);
  assert.equal(pane.includes("close"), false, "its saved PDF stays");
});

test("PDF preview retries a transient launcher failure once without another keystroke", async () => {
  const h = await setup();
  h.setEngine("pdflatex");
  h.setPdfError("working directory temporarily unavailable");
  h.poll();
  await h.clock.advance(2500);
  assert.match(h.errors.at(-1), /working directory/);
  h.setPdfError(null);
  await h.clock.advance(2000); // the retry waits two seconds from the failure
  await h.health();
  await h.clock.advance(2500);
  assert.equal(h.pdfPapers.at(-1).data, "PDF 2");
  h.setPdfError("permission denied");
  h.edit("next version");
  await h.clock.advance(3000);
  await h.health();
  await h.clock.advance(2500);
  await h.health(); // the one retry, two seconds after the failure
  await h.clock.advance(2500);
  const attempts = h.pdfCompiles.length;
  await h.health();
  await h.clock.advance(5000);
  await h.health();
  assert.equal(h.pdfCompiles.length, attempts);
  assert.equal(h.pdfPapers.at(-1).data, "PDF 2");
});

// tex64-internal #132: a start that fails is said in the problems list and
// tried a few times; then nothing starts again for the same reason until the
// document, the setting or the environment changes.
const pollFor = async (h, ms) => {
  for (let waited = 0; waited < ms; waited += 200) {
    h.poll();
    await h.clock.advance(200);
  }
};

test("an engine that cannot start is tried three times, says why, then once every five minutes without a word", async () => {
  const h = await setup({ ready: false, failingStart: { ok: false, error: "tdom engine failed to start — boom" } });
  await pollFor(h, 4 * 60_000);
  assert.equal(h.starts(), 3, "three tries, then the stop");
  assert.match(h.errors.at(-1), /could not start\. tdom engine failed to start — boom/);
  const said = h.errors.length;
  await pollFor(h, 6 * 60_000);
  assert.equal(h.starts(), 4, "one slow retry in the next five minutes");
  assert.equal(h.errors.length, said, "silent");
  assert.equal(h.pushes.length, 0);
  // the cause went away: the next slow retry starts Live, and it is quiet again
  h.failStart(null);
  await pollFor(h, 5 * 60_000);
  assert.equal(h.starts(), 5);
  assert.equal(h.shown.at(-1), "http://preview");
  assert.equal(h.errors.at(-1), null);
});

test("after the stop, installing TeX, a Build of the document or a saved source tries again at once", async () => {
  const h = await setup({ ready: false, failingStart: { ok: false, error: "boom" } });
  await pollFor(h, 60_000);
  assert.equal(h.starts(), 3);
  h.failStart(null);
  h.buildState({ state: "success", workspaceRoot: "/project", targetFile: "main.tex" });
  await pollFor(h, 1000);
  assert.equal(h.starts(), 4, "a successful Build of the stopped document");
  assert.equal(h.shown.at(-1), "http://preview");

  const saved = await setup({ ready: false, failingStart: { ok: false, error: "boom" } });
  await pollFor(saved, 60_000);
  saved.failStart(null);
  saved.api.sourceSaved("/project/preamble.sty");
  await pollFor(saved, 1000);
  assert.equal(saved.starts(), 4, "a saved source file");

  const installed = await setup({ ready: false, failingStart: { ok: false, error: "boom" } });
  await pollFor(installed, 60_000);
  installed.failStart(null);
  installed.api.environmentInstalled();
  await pollFor(installed, 1000);
  assert.equal(installed.starts(), 4, "TeX installed");
});

test("after giving up, another document or another typesetter asks again", async () => {
  const h = await setup({ ready: false, failingStart: { ok: false, error: "boom" } });
  await pollFor(h, 5 * 60_000);
  const given = h.starts();
  h.switchFile("/project/other.tex", "\\documentclass{article}\\begin{document}B\\end{document}");
  await pollFor(h, 1000);
  assert.equal(h.starts(), given + 1, "another document");
  await pollFor(h, 5 * 60_000);
  const again = h.starts();
  h.setEngine("pdflatex");
  await pollFor(h, 3000);
  h.setEngine("lualatex");
  await pollFor(h, 1000);
  assert.equal(h.starts(), again + 1, "the setting changed");
});

test("an engine that dies opening the document is not started again and again", async () => {
  const h = await setup();
  const startsBefore = h.starts();
  h.setCrashOnPush(true);
  // it ran this document before: the first loss is restarted at once
  h.engineExit({ error: "tdom engine exited (code=null signal=SIGKILL)" });
  await pollFor(h, 4 * 60_000);
  assert.equal(h.starts() - startsBefore, 3, "three starts, then the stop");
  assert.match(h.errors.at(-1), /could not start/);
  // then one start every five minutes
  await pollFor(h, 10 * 60_000);
  const restarts = h.starts() - startsBefore;
  assert.ok(restarts <= 5, `restarted ${restarts} times in fourteen minutes`);
  // a later document is offered to the engine again
  h.setCrashOnPush(false);
  h.switchFile("/project/other.tex", "\\documentclass{article}\\begin{document}B\\end{document}");
  await pollFor(h, 1000);
  assert.equal(h.starts(), startsBefore + restarts + 1);
  assert.equal(h.pushes.at(-1).payload.rootFile, "/project/other.tex");
  assert.equal(h.shown.at(-1), "http://preview");
  assert.equal(h.errors.at(-1), null);
});

test("an engine that ran the document and is lost once is started again at once", async () => {
  const h = await setup();
  const startsBefore = h.starts();
  for (let loss = 0; loss < 4; loss += 1) {
    h.engineExit();
    await h.clock.advance(16);
    assert.equal(h.starts(), startsBefore + loss + 1);
    assert.equal(h.shown.at(-1), "http://preview");
  }
});

// tex64-internal #145: a chapter built on its own by mistake fails; the
// document that reads it stays the one Live typesets, with its paper.
test("a failed Build of a chapter on its own changes neither Live's document nor its paper", async () => {
  const h = await setup({ initialPath: "/project/chapters/ch1.tex", documentResolution: {
    getRootFile: () => null,
    getDocumentFor: (path) => (path === "/project/chapters/ch1.tex" ? "/project/main.tex" : path),
    getLastBuildTarget: () => "/project/main.tex",
  } });
  assert.equal(h.shown.at(-1), "http://preview");
  const startsBefore = h.starts();
  const build = (state) => h.buildState({ state, workspaceRoot: "/project", targetFile: "chapters/ch1.tex", pdfPath: "chapters/ch1.pdf" });
  build("building");
  build("failed");
  h.type("Chapter textx", [12, 0, "x"]);
  h.poll();
  await h.clock.advance(50);
  h.switchFile("/project/main.tex", "\\documentclass{article}\\begin{document}\\input{chapters/ch1}\\end{document}");
  h.poll();
  await h.clock.advance(50);
  h.type("\\documentclass{article}\\begin{document}\\input{chapters/ch1} more\\end{document}", [56, 0, " more"]);
  await h.clock.advance(50);
  for (const push of h.pushes) assert.equal(push.payload.rootFile, "/project/main.tex");
  // both keystrokes went to the engine as edits of the same document
  assert.deepEqual(h.edits.map((edit) => sentChanges(edit)[0].path), ["/project/chapters/ch1.tex", "/project/main.tex"]);
  assert.equal(h.starts(), startsBefore, "the engine was not restarted");
  assert.equal(h.shown.at(-1), "http://preview");
  assert.equal(h.pdfCompiles.length, 0);
});

// The first paper of a document nothing has been kept or built of: the one
// the engine finishes while it is still opening the document (main sends it
// with the push's sync), in the place a kept paper would take.
const paperless = async (resolution = {}) => {
  const papers = [], offered = [];
  const h = await setup({ ready: false, holdPushes: true, documentResolution: {
    showKeptPaper: (target, data) => { if (data) papers.push([target.pdfPath, data]); return true; },
    showFirstPaper: target => { offered.push(target.pdfPath); },
    ...resolution,
  } });
  await h.clock.advance(16);
  assert.equal(h.pushes.length, 1);
  return { h, papers, offered, sync: h.pushes[0].payload.sync };
};

test("a document with no paper shows the one the engine finishes while it opens, and Live takes that place over", async () => {
  const { h, papers, offered, sync } = await paperless();
  assert.equal(h.pushes[0].payload.noPaper, true, "main is told that nothing stands in the pane");
  // (the engine has taken the open: Live holds the pane for it, with no paper of its own)
  h.openingPaper({ sync, url: "http://preview" });
  assert.equal(h.shown.at(-1), "http://preview");
  h.openingPaper({ sync, data: "FINISHED" });
  assert.deepEqual(papers, [["/project/main.pdf", "FINISHED"]]);
  // (once: what main sends again is not put there a second time)
  h.openingPaper({ sync, data: "FINISHED" });
  assert.equal(papers.length, 1);
  h.answerPushes();
  await h.clock.advance(16);
  assert.equal(h.shown.at(-1), "http://preview");
  assert.deepEqual(offered, [], "the paper on screen stays until Live's own: no empty first paper replaces it");

  // the document again, while Live shows it: there is a paper, and none is asked for
  h.api.refreshSource();
  await h.clock.advance(16);
  assert.equal(h.pushes.length, 2);
  assert.equal(h.pushes[1].payload.noPaper, undefined);
  h.openingPaper({ sync: h.pushes[1].payload.sync, data: "AGAIN" });
  assert.equal(papers.length, 1);
});

test("the finished paper is shown to a document whose engine has not said it holds the open", async () => {
  const { h, papers, sync } = await paperless();
  h.openingPaper({ sync, data: "FINISHED" });
  assert.deepEqual(papers, [["/project/main.pdf", "FINISHED"]]);
  assert.notEqual(h.shown.at(-1), "http://preview", "Live has not been given the pane");
});

test("a paper sent for another push, or after the document was left, is not shown", async () => {
  const { h, papers, sync } = await paperless();
  h.openingPaper({ sync: sync + 1, data: "ANOTHER PUSH" });
  assert.deepEqual(papers, []);
  h.switchFile("/project/other.tex", "another document");
  h.poll();
  await h.clock.advance(16);
  assert.equal(h.pushes.length, 2);
  h.openingPaper({ sync, data: "THE DOCUMENT BEFORE" });
  assert.deepEqual(papers, []);
  h.openingPaper({ sync: h.pushes[1].payload.sync, data: "THIS DOCUMENT" });
  assert.deepEqual(papers, [["/project/other.pdf", "THIS DOCUMENT"]]);
});

test("a document that has a PDF, or a pane that cannot take a paper, asks for none and shows none", async () => {
  const built = await paperless({ hasSavedPaper: () => true });
  assert.equal(built.h.pushes[0].payload.noPaper, undefined);
  built.h.openingPaper({ sync: built.sync, data: "FINISHED" });
  assert.deepEqual(built.papers, []);
  assert.deepEqual(built.offered, ["/project/main.pdf"], "its own PDF is the first paper");

  // (a separate preview window, or a file the person opened in the pane)
  const taken = await paperless({ showKeptPaper: () => false });
  assert.equal(taken.h.pushes[0].payload.noPaper, undefined);
  taken.h.openingPaper({ sync: taken.sync, data: "FINISHED" });
  taken.h.answerPushes();
  await taken.h.clock.advance(16);
  assert.deepEqual(taken.offered, ["/project/main.pdf"], "the first paper comes with Live, as before");
});

test("a paper the engine finishes while a Build holds the pane is not shown", async () => {
  const { h, papers, sync } = await paperless();
  h.buildSuccess();
  h.openingPaper({ sync, data: "FINISHED" });
  assert.deepEqual(papers, []);
});

// A long book keeps one chapter live, and Live shows the chapter it moves to.
// After a Build the pane holds the Build's PDF until something is typed: it
// stood where the Build left it (the cover, built from the book's own file)
// whichever chapter came to the front, and Live took that place over.
const built = async (options = {}) => {
  const root = "/project/main.tex", one = "/project/tex/one.tex", two = "/project/tex/two.tex";
  const followed = [];
  const h = await setup({ initialPath: one, rootFile: root, dirty: false, ...options,
    documentResolution: { getDocumentFor: () => root,
      followInBuiltPaper: (path, document, pdf) => followed.push(document === root && pdf === "/project/main.pdf" ? path : [path, document, pdf]) } });
  const front = async (path) => { h.switchFile(path, path); h.poll(); await h.clock.advance(16); };
  const build = () => h.buildState({ state: "success", workspaceRoot: "/project", targetFile: root });
  return { h, root, one, two, followed, front, build };
};

test("while a Build's paper is up, a chapter of a long book that comes to the front is shown in it", async () => {
  const { h, root, one, two, followed, front, build } = await built({ windowed: true });
  await front(two);
  assert.deepEqual(followed, [], "Live moves its own paper");
  build();
  await front(one);
  assert.deepEqual(followed, [one]);
  h.poll();
  await h.clock.advance(16);
  assert.deepEqual(followed, [one], "once for a move");
  await front(root);
  assert.deepEqual(followed, [one], "the book's own file is no chapter of it");
  await front(two);
  assert.deepEqual(followed, [one, two]);
  // back in the chapter the paper shows, from the PDF's own tab or a .bib:
  // no move, the paper stays where the reader scrolled it
  for (const other of ["/project/main.pdf", "/project/refs.bib", root]) {
    await front(other);
    await front(two);
  }
  assert.deepEqual(followed, [one, two]);
  // typed: Live has the paper again
  h.type("x" + two, [0, 0, "x"]);
  await h.clock.advance(50);
  await front(one);
  assert.deepEqual(followed, [one, two]);
});

test("the chapter in front when the Build was made is the one its paper shows", async () => {
  const { one, two, followed, front, build } = await built({ windowed: true });
  build();
  await front("/project/main.pdf");
  await front(one);
  assert.deepEqual(followed, [], "the same chapter");
  await front(two);
  assert.deepEqual(followed, [two]);
});

// (with the PDF's tab, a .bib or the log in front as the Build ended, the
// chapter the reader came back to counted as another one, and the PDF they
// had scrolled meanwhile was moved)
test("a Build that ends while another file is in front is still of the chapter last in front", async () => {
  for (const other of ["/project/main.pdf", "/project/refs.bib", "/project/main.log"]) {
    const { one, two, followed, front, build } = await built({ windowed: true });
    await front(two);
    await front(other);
    build();
    await front(two);
    assert.deepEqual(followed, [], other);
    await front(one);
    assert.deepEqual(followed, [one], other);
  }
});

test("a document Live shows whole stays where its Build left it when another file comes to the front", async () => {
  const { one, two, followed, front, build } = await built();
  build();
  await front(two);
  await front(one);
  assert.deepEqual(followed, []);
});
