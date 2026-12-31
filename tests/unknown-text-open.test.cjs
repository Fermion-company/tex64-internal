"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const ts = require("typescript");
const { WorkspaceManager, WorkspaceError } = require("../electron/services/workspace.cjs");
const { createWorkspaceContext } = require("../electron/handlers/workspace/context.cjs");
const { createWorkspaceFileHandlers } = require("../electron/handlers/workspace/file-handlers.cjs");
const { MAX_UNKNOWN_TEXT_FILE_BYTES } = require("../electron/services/text-file-types.cjs");
const { SearchService } = require("../electron/services/search.cjs");
const { WorkspaceManifest } = require("../electron/services/collab/manifest.cjs");

const noop = () => {};
const fixture = async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "tex64-text-open-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const workspace = new WorkspaceManager();
  workspace.setRootPath(root);
  const messages = [];
  let receiver = noop;
  const ctx = createWorkspaceContext({
    fs, fsp, path, workspace, WorkspaceError, state: {},
    sendToRenderer: (type, payload) => { messages.push({ type, payload }); receiver(type, payload); },
    sendIssues: noop,
  });
  ctx.updateWorkspaceIfNeeded = async () => {};
  ctx.requestIndex = noop;
  const handlers = createWorkspaceFileHandlers(ctx);
  return {
    root, workspace, handlers, messages,
    receive: (fn) => { receiver = fn; },
    write: (name, content) => fsp.writeFile(path.join(root, name), content),
    open: async (name) => {
      await handlers.handleOpenFile(name);
      return messages.at(-1).payload;
    },
  };
};

// Exercise the production renderer session modules without requiring Chromium.
// Monaco's getValue hides a BOM, as the real editor does.
const renderer = (fixture) => {
  const window = { setTimeout, clearTimeout, dispatchEvent: noop };
  const cache = new Map();
  const load = (file) => {
    file = path.resolve(__dirname, "../web-src/app", file);
    if (cache.has(file)) return cache.get(file);
    const exports = {};
    cache.set(file, exports);
    const code = ts.transpileModule(fs.readFileSync(file, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText;
    const requireTs = (name) => name.endsWith("/i18n.js")
      ? { getUiLocale: () => "en", uiText: (en) => en }
      : load(path.resolve(path.dirname(file), name.replace(/\.js$/, ".ts")));
    new Function("exports", "require", "window", code)(exports, requireTs, window);
    return exports;
  };
  const makeGroup = (key) => {
    let model = null;
    let mode = "hidden";
    return {
      key, currentFilePath: null, currentFileSavedContent: null, openTabs: [],
      isDirty: false, isComposing: false, viewStates: new Map(),
      editor: { setModel: (value) => { model = value; }, getModel: () => model,
        getValue: () => model.getValue(), focus: noop, saveViewState: () => ({ cursor: 1 }) },
      viewer: { getViewerMode: () => mode, getUnbuiltPdfPath: () => null, hideViewer: () => { mode = "hidden"; },
        showUnsupportedViewer: () => { mode = "unsupported"; },
        showPdfViewer: () => { mode = "pdf"; }, showImageViewer: () => { mode = "image"; } },
    };
  };
  const monaco = {
    // Deliberately include an unfamiliar extension/name registered as LaTeX:
    // sniffed files must still be forced to plaintext.
    languages: { getLanguages: () => [{ id: "latex", extensions: [".ltjruby"], filenames: ["latexmkrc"] }] },
    editor: {
      createModel: (content, language) => ({
        content: content.replace(/^\uFEFF/, ""), bom: content.startsWith("\uFEFF") ? "\uFEFF" : "", language,
        getValue(_eol, preserveBOM = false) { return (preserveBOM ? this.bom : "") + this.content; },
        setValue(value) { this.bom = value.startsWith("\uFEFF") ? "\uFEFF" : ""; this.content = value.replace(/^\uFEFF/, ""); },
        edit(value) { this.content = value; }, getLanguageId() { return this.language; },
      }),
      setModelLanguage: (model, language) => { model.language = language; },
    },
  };
  const issues = [];
  const pending = [];
  const runtime = {
    editorGroups: { primary: makeGroup("primary"), secondary: makeGroup("secondary") },
    monacoModels: new Map(), dirtyFiles: new Set(),
    state: { activeEditorGroup: "primary", splitViewEnabled: false },
    deps: {
      getMonacoApi: () => monaco, updateIssues: (...args) => issues.push(args),
      updateFallback: (message) => assert.fail(message),
      setBlockPreviewActive: noop, setAutoDetectedUi: noop,
      fileTree: { setSelection: noop, render: noop, setTreeFocus: noop },
      outline: { render: noop }, editorTabs: { render: noop },
      buildOps: { updateSynctexButtonState: noop },
      postToNative: (message) => {
        pending.push(message.type === "openFile"
          ? fixture.handlers.handleOpenFile(message.path, { previewRequestId: message.previewRequestId, openRequestId: message.openRequestId })
          : fixture.handlers.handleSaveFile(message.path, message.content, message));
        return true;
      },
    },
  };
  const core = load("editor-session/core-ops.ts").createEditorSessionCoreOps(runtime);
  const buffer = load("editor-session/buffer-ops.ts").createEditorSessionBufferOps(runtime, core);
  const tabs = load("editor-session/tab-state-ops.ts").createEditorSessionTabStateOps(runtime);
  const ops = load("editor-session-file-ops.ts").createEditorSessionFileOps({
    ...runtime, ...core, ...buffer, ...tabs,
    state: { pendingOpenRequests: [], pendingReveal: null, pendingSave: null, autoSaveTimer: null },
    setSplitViewEnabled: noop, clearJumpHighlight: noop,
    updateBreadcrumbs: noop, updateMiniOutline: noop, revealLine: noop,
  });
  fixture.receive((type, payload) => {
    if (type === "openFileResult") ops.handleOpenFileResult(payload);
    if (type === "saveResult") ops.handleSaveResult(payload);
  });
  // (the tab's own close button: editor-session/tab-ops.ts)
  const { closeTab } = load("editor-session/tab-ops.ts").createEditorSessionTabOps(runtime, core,
    { setSplitViewEnabled: noop, updateBreadcrumbs: noop, updateMiniOutline: noop }, buffer,
    { requestOpenFile: (...args) => ops.requestOpenFile(...args), openPaper: (...args) => ops.openPaper(...args) });
  return { runtime, core, buffer, tabs, ops, issues, closeTab,
    finishRequests: () => Promise.all(pending.splice(0)),
    open: async (name) => { ops.requestOpenFile(name, "primary"); await Promise.all(pending.splice(0)); },
  };
};

test("a late automatic PDF read cannot claim the tab of a newer manuscript", async (t) => {
  const f = await fixture(t);
  const r = renderer(f);
  await f.write("main.pdf", "%PDF-main");
  await f.write("letter.pdf", "%PDF-letter");
  const read = f.workspace.readBinaryFile.bind(f.workspace);
  let release;
  const delayed = new Promise(resolve => { release = resolve; });
  f.workspace.readBinaryFile = async name => {
    if (name === "main.pdf") await delayed;
    return read(name);
  };
  r.ops.openFirstPreview("main.pdf", true);
  const first = r.finishRequests();
  r.ops.cancelPendingFirstPreview();
  r.ops.openFirstPreview("letter.pdf", true);
  await r.finishRequests();
  release();
  await first;
  assert.deepEqual(r.runtime.editorGroups.secondary.openTabs, ["letter.pdf"]);
  assert.equal(r.runtime.editorGroups.secondary.currentFilePath, "letter.pdf");
  assert.deepEqual(r.issues, []);
});

// The PDF a Build (or a Jump) puts beside a manuscript is that manuscript's
// paper, as the one shown unasked is: another manuscript's takes its place.
// A chapter built on its own used to keep the pane, and the book's Live
// paper of the next chapter had nowhere to go.
test("a paper the Build or a Jump opens gives way to the next manuscript's; a PDF the person opened stays", async (t) => {
  const f = await fixture(t);
  const r = renderer(f);
  for (const name of ["chapter.pdf", "book.pdf", "other.pdf"]) await f.write(name, `%PDF-${name}`);
  const group = r.runtime.editorGroups.secondary;
  const firstPreview = async (name) => { r.ops.openFirstPreview(name, true); await r.finishRequests(); };
  // (main sends the Build's PDF unasked)
  await f.handlers.handleOpenFile("chapter.pdf", { buildPreview: "built" });
  assert.equal(group.currentFilePath, "chapter.pdf");
  await firstPreview("book.pdf");
  assert.deepEqual(group.openTabs, ["book.pdf"]);
  assert.equal(group.currentFilePath, "book.pdf");
  // the same PDF built again stays the paper
  await f.handlers.handleOpenFile("book.pdf", { buildPreview: "built" });
  await firstPreview("chapter.pdf");
  assert.deepEqual(group.openTabs, ["chapter.pdf"]);
  // a Jump's
  assert.equal(r.ops.openPaper("other.pdf", "secondary"), true);
  await r.finishRequests();
  assert.deepEqual(group.openTabs, ["chapter.pdf", "other.pdf"], "a paper Build or Jump adds closes no tab itself");
  await firstPreview("book.pdf");
  assert.deepEqual(group.openTabs, ["chapter.pdf", "book.pdf"]);
  assert.equal(group.currentFilePath, "book.pdf");
  // the person's own: also once a Build shows its PDF in that tab again
  r.ops.requestOpenFile("chapter.pdf", "secondary", true);
  await r.finishRequests();
  await f.handlers.handleOpenFile("chapter.pdf", { buildPreview: "built" });
  await firstPreview("other.pdf");
  assert.equal(group.currentFilePath, "chapter.pdf");
  assert.deepEqual(group.openTabs, ["chapter.pdf", "book.pdf"]);
  assert.deepEqual(r.issues, []);
});

// The person's own tab of a PDF is theirs whatever a Build or a Jump does
// beside it, or in it: the mark of the automatic paper never lands on it.
test("a PDF tab the person opened is never the automatic paper: not beside a Build's, not after a Build of it", async (t) => {
  const f = await fixture(t);
  const r = renderer(f);
  for (const name of ["chapter.pdf", "book.pdf", "other.pdf", "fig.pdf"]) await f.write(name, `%PDF-${name}`);
  const group = r.runtime.editorGroups.secondary;
  const firstPreview = async (name) => { r.ops.openFirstPreview(name, true); await r.finishRequests(); };
  const byHand = async (name) => { r.ops.requestOpenFile(name, "secondary", true); await r.finishRequests(); };
  // their book.pdf, a chapter built by itself beside it, then the book's paper
  await byHand("book.pdf");
  await f.handlers.handleOpenFile("chapter.pdf", { buildPreview: "built" });
  assert.deepEqual(group.openTabs, ["book.pdf", "chapter.pdf"]);
  await firstPreview("book.pdf");
  assert.deepEqual(group.openTabs, ["book.pdf"], "the Build's tab gave way, the paper is in the person's");
  assert.equal(group.currentFilePath, "book.pdf");
  await firstPreview("other.pdf");
  assert.deepEqual([group.openTabs, group.currentFilePath], [["book.pdf"], "book.pdf"], "and stays theirs");
  // the same beside a Jump's
  assert.equal(r.ops.openPaper("chapter.pdf", "secondary"), true);
  await r.finishRequests();
  await firstPreview("book.pdf");
  await firstPreview("other.pdf");
  assert.deepEqual([group.openTabs, group.currentFilePath], [["book.pdf"], "book.pdf"]);
  // a Jump that brings their tab to the front
  await byHand("fig.pdf");
  assert.equal(r.ops.openPaper("book.pdf", "secondary"), true);
  await r.finishRequests();
  await firstPreview("other.pdf");
  assert.deepEqual([group.openTabs, group.currentFilePath], [["book.pdf", "fig.pdf"], "book.pdf"]);
  // a Build's tab they then open themselves, built again
  await f.handlers.handleOpenFile("chapter.pdf", { buildPreview: "built" });
  await byHand("fig.pdf");
  await byHand("chapter.pdf");
  await f.handlers.handleOpenFile("chapter.pdf", { buildPreview: "built" });
  await firstPreview("other.pdf");
  assert.equal(group.currentFilePath, "chapter.pdf");
  assert.deepEqual(group.openTabs, ["book.pdf", "fig.pdf", "chapter.pdf"]);
  assert.deepEqual(r.issues, []);
});

// The automatic paper is no tab of the person's when a Build's has stood
// beside it: back in front, it is the automatic one again.
test("the automatic paper that a chapter was built beside is still the automatic one when it comes back", async (t) => {
  const f = await fixture(t);
  const r = renderer(f);
  for (const name of ["chapter.pdf", "book.pdf", "other.pdf"]) await f.write(name, `%PDF-${name}`);
  const group = r.runtime.editorGroups.secondary;
  const firstPreview = async (name) => { r.ops.openFirstPreview(name, true); await r.finishRequests(); };
  await firstPreview("book.pdf");
  await f.handlers.handleOpenFile("chapter.pdf", { buildPreview: "built" });
  assert.deepEqual([group.openTabs, group.currentFilePath], [["book.pdf", "chapter.pdf"], "chapter.pdf"]);
  await firstPreview("book.pdf");
  assert.deepEqual([group.openTabs, group.currentFilePath], [["book.pdf"], "book.pdf"]);
  await firstPreview("other.pdf");
  assert.deepEqual([group.openTabs, group.currentFilePath], [["other.pdf"], "other.pdf"], "another manuscript's takes its place");
  assert.deepEqual(r.issues, []);
});

// Closing a tab brings its neighbour to the front as a selection would:
// that made the app's paper beside it the person's.
test("a paper the app put in the pane is still one when the tab in front of it is closed", async (t) => {
  const f = await fixture(t);
  const r = renderer(f);
  for (const name of ["chapter.pdf", "book.pdf", "other.pdf", "fig.pdf"]) await f.write(name, `%PDF-${name}`);
  const group = r.runtime.editorGroups.secondary;
  const firstPreview = async (name) => { r.ops.openFirstPreview(name, true); await r.finishRequests(); };
  const close = async (name) => { r.closeTab(group, name); await r.finishRequests(); };
  await firstPreview("book.pdf");
  await f.handlers.handleOpenFile("chapter.pdf", { buildPreview: "built" });
  await close("chapter.pdf");
  assert.deepEqual([group.openTabs, group.currentFilePath], [["book.pdf"], "book.pdf"]);
  await firstPreview("other.pdf");
  assert.deepEqual([group.openTabs, group.currentFilePath], [["other.pdf"], "other.pdf"]);
  // two Builds' tabs side by side
  await f.handlers.handleOpenFile("chapter.pdf", { buildPreview: "built" });
  await f.handlers.handleOpenFile("book.pdf", { buildPreview: "built" });
  await close("book.pdf");
  assert.equal(group.currentFilePath, "chapter.pdf");
  await firstPreview("other.pdf");
  assert.equal(group.currentFilePath, "other.pdf");
  assert.ok(!group.openTabs.includes("chapter.pdf"));
  // the person's own tab that comes to the front this way stays theirs
  r.ops.requestOpenFile("fig.pdf", "secondary", true);
  await r.finishRequests();
  await f.handlers.handleOpenFile("chapter.pdf", { buildPreview: "built" });
  await close("chapter.pdf");
  await firstPreview("book.pdf");
  assert.equal(group.currentFilePath, "fig.pdf");
  assert.deepEqual(r.issues, []);
});

test("a Build's PDF that answers the person's own opening of it, still being read, is theirs", async (t) => {
  const f = await fixture(t);
  const r = renderer(f);
  for (const name of ["chapter.pdf", "other.pdf"]) await f.write(name, `%PDF-${name}`);
  const group = r.runtime.editorGroups.secondary;
  const delay = delayFirstRead(f.workspace, "readBinaryFile", "chapter.pdf");
  r.ops.requestOpenFile("chapter.pdf", "secondary", true);
  const mine = r.finishRequests();
  await delay.started;
  await f.handlers.handleOpenFile("chapter.pdf", { buildPreview: "built" });
  delay.release();
  await mine;
  r.ops.openFirstPreview("other.pdf", true);
  await r.finishRequests();
  assert.equal(group.currentFilePath, "chapter.pdf");
  assert.deepEqual(group.openTabs, ["chapter.pdf"]);
});

// One mark for the automatic paper was not enough: a Build's tab that lost it
// to another Build's, or to a figure the person opened beside it, came back
// as the person's at its next Build and held the pane as before.
test("a Build's tab is its manuscript's paper at every Build of it, whatever was shown in between", async (t) => {
  const f = await fixture(t);
  const r = renderer(f);
  for (const name of ["chapter.pdf", "book.pdf", "other.pdf", "fig.pdf"]) await f.write(name, `%PDF-${name}`);
  const group = r.runtime.editorGroups.secondary;
  const firstPreview = async (name) => { r.ops.openFirstPreview(name, true); await r.finishRequests(); };
  for (const name of ["chapter.pdf", "other.pdf", "chapter.pdf"]) await f.handlers.handleOpenFile(name, { buildPreview: "built" });
  assert.deepEqual(group.openTabs, ["chapter.pdf", "other.pdf"], "a Build closes no tab");
  await firstPreview("book.pdf");
  assert.deepEqual([group.openTabs, group.currentFilePath], [["other.pdf", "book.pdf"], "book.pdf"]);
  // a figure the person looks at beside it
  await f.handlers.handleOpenFile("chapter.pdf", { buildPreview: "built" });
  r.ops.requestOpenFile("fig.pdf", "secondary", true);
  await r.finishRequests();
  await f.handlers.handleOpenFile("chapter.pdf", { buildPreview: "built" });
  await firstPreview("book.pdf");
  assert.equal(group.currentFilePath, "book.pdf");
  assert.ok(group.openTabs.includes("fig.pdf") && !group.openTabs.includes("chapter.pdf"));
  // closed, the tab is forgotten: opened by the person later, it is theirs
  await f.handlers.handleOpenFile("chapter.pdf", { buildPreview: "built" });
  r.closeTab(group, "chapter.pdf");
  await r.finishRequests();
  r.ops.requestOpenFile("chapter.pdf", "secondary", true);
  await r.finishRequests();
  await f.handlers.handleOpenFile("chapter.pdf", { buildPreview: "built" });
  await firstPreview("book.pdf");
  assert.equal(group.currentFilePath, "chapter.pdf");
  assert.deepEqual(r.issues, []);
});

// Pause after capturing the bytes, as a delayed IPC reply would.
const delayFirstRead = (workspace, method, file) => {
  const read = workspace[method].bind(workspace);
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let count = 0;
  workspace[method] = async (name, ...args) => {
    const result = await read(name, ...args);
    if (name === file && ++count === 1) {
      started.resolve();
      await gate.promise;
    }
    return result;
  };
  return { started: started.promise, release: gate.resolve, count: () => count };
};

test("reopening a manuscript uses its newest bytes even if an older read returns last", async (t) => {
  const f = await fixture(t);
  const r = renderer(f);
  await f.write("main.tex", "old");
  await f.write("other.tex", "other");
  const delay = delayFirstRead(f.workspace, "readFile", "main.tex");
  const first = r.open("main.tex");
  await delay.started;
  await r.open("other.tex");
  await f.write("main.tex", "new");
  await r.open("main.tex");
  delay.release();
  await first;
  assert.equal(r.core.getActiveFileSnapshot().path, "main.tex");
  assert.equal(r.runtime.monacoModels.get("main.tex").model.getValue(), "new");
  assert.deepEqual(r.issues, []);
});

test("reselecting the current source preserves a paper edit's shared background read", async (t) => {
  const f = await fixture(t);
  const r = renderer(f);
  await f.write("main.tex", "root");
  await f.write("chapter.tex", "chapter");
  await r.open("main.tex");
  const delay = delayFirstRead(f.workspace, "readFile", "chapter.tex");
  const first = r.open("chapter.tex");
  await delay.started;
  r.ops.requestOpenFile("chapter.tex", "primary");
  r.ops.requestOpenFileInBackground("chapter.tex", "primary", false);
  r.ops.requestOpenFile("main.tex", "primary");
  delay.release();
  await first;
  await r.finishRequests();
  assert.equal(delay.count(), 1);
  assert.equal(r.core.getActiveFileSnapshot().path, "main.tex");
  assert.deepEqual(r.runtime.editorGroups.primary.openTabs, ["main.tex"]);
  assert.equal(r.runtime.monacoModels.get("chapter.tex").model.getValue(), "chapter");
});

test("turning off Live restores the saved PDF only while that PDF remains selected", async (t) => {
  const f = await fixture(t);
  const r = renderer(f);
  await f.write("main.pdf", "%PDF-main");
  await f.write("other.pdf", "%PDF-other");
  const group = r.runtime.editorGroups.secondary;
  group.currentFilePath = "main.pdf";
  group.viewer.getUnbuiltPdfPath = () => "main.pdf";
  const delay = delayFirstRead(f.workspace, "readBinaryFile", "main.pdf");
  assert.equal(r.ops.requestOpenFile("main.pdf", "secondary", true), true);
  const restore = r.finishRequests();
  await delay.started;
  r.ops.requestOpenFile("other.pdf", "secondary");
  await r.finishRequests();
  delay.release();
  await restore;
  assert.equal(group.currentFilePath, "other.pdf");
  assert.equal(group.viewer.getViewerMode(), "pdf");
  assert.deepEqual(r.issues, []);
});

test("unknown extension, extensionless and dotfiles open through main and renderer; binary stays unsupported", async (t) => {
  const f = await fixture(t);
  const r = renderer(f);
  for (const name of ["canon.ltjruby", "latexmkrc", "extensionless", ".arbitrary", "file.IDX"]) {
    const content = "日本語\r\n\\documentclass{article}\r\n";
    await f.write(name, content);
    await r.open(name);
    assert.equal(r.runtime.editorGroups.primary.viewer.getViewerMode(), "hidden");
    const entry = r.runtime.monacoModels.get(name);
    assert.equal(entry.model.getValue(), content);
    assert.equal(entry.model.getLanguageId(), "plaintext");
    assert.equal(r.core.getActiveFileSnapshot().path, name);
    assert.equal(r.runtime.dirtyFiles.size, 0);
  }
  await f.write("blob.unknown", Buffer.from([0x41, 0, 0xff]));
  await r.open("blob.unknown");
  assert.equal(r.runtime.editorGroups.primary.viewer.getViewerMode(), "unsupported");
  assert.equal(r.runtime.monacoModels.has("blob.unknown"), false);
  assert.equal(r.core.getActiveFileSnapshot(), null);
  const { openRequestId, ...unsupported } = f.messages.at(-1).payload;
  assert.ok(Number.isSafeInteger(openRequestId));
  assert.deepEqual(unsupported, { path: "blob.unknown", kind: "unsupported" });
  assert.deepEqual(r.issues, []);
  assert.equal(await f.workspace.detectRootFile(), null);
});

test("unknown text is editable, autosaved, reopened and temporary; UTF-8 BOM and CRLF survive saves", async (t) => {
  const f = await fixture(t);
  const r = renderer(f);
  for (const bom of ["", "\uFEFF"]) {
    const name = bom ? "bom.ltjruby" : "canon.ltjruby";
    await f.write(name, bom + "日本語\r\n");
    await r.open(name);
    assert.equal(r.runtime.dirtyFiles.has(name), false);
    const entry = r.runtime.monacoModels.get(name);
    // A literal leading U+FEFF is document content, distinct from the encoding
    // BOM. Both must survive (including when there was no encoding BOM).
    entry.model.edit("\uFEFF日本語・編集\r\n");
    r.buffer.cacheCurrentBuffer(r.core.getActiveGroup());
    assert.equal(r.runtime.dirtyFiles.has(name), true);
    assert.equal(r.ops.getSaveStatus().kind, "dirty");
    assert.equal(await r.ops.saveCurrentFile(), true);
    assert.deepEqual(await fsp.readFile(path.join(f.root, name)), Buffer.from(bom + "\uFEFF日本語・編集\r\n"));
    assert.equal(r.runtime.dirtyFiles.has(name), false);
    entry.model.edit("日本語・自動保存\r\n");
    r.buffer.cacheCurrentBuffer(r.core.getActiveGroup());
    assert.equal(await r.ops.saveDirtyFiles(), true);
    assert.deepEqual(await fsp.readFile(path.join(f.root, name)), Buffer.from(bom + "日本語・自動保存\r\n"));
    await f.write("main.tex", "document");
    await r.open("main.tex");
    assert.equal(r.core.getActiveGroup().openTabs.includes(name), false);
    await r.open(name);
    assert.equal(r.runtime.monacoModels.get(name).model.getLanguageId(), "plaintext");
    assert.equal(r.core.getActiveGroup().openTabs.includes("main.tex"), true);
  }
  assert.deepEqual(r.issues, []);
});

test("known source files reject invalid UTF-8 without losing bytes; special viewers and unknown files keep their own handling", async (t) => {
  const f = await fixture(t);
  const invalid = Buffer.from([0xff, 0x41]);
  for (const name of ["known.tex", "known.lua", "known.md"]) {
    await f.write(name, invalid);
    const result = await f.open(name);
    assert.deepEqual(result, { path: name, error: WorkspaceError.invalidEncoding });
    assert.deepEqual(await fsp.readFile(path.join(f.root, name)), invalid);
    const valid = "A literal replacement character: \uFFFD";
    await f.write(name, valid);
    assert.deepEqual(await f.open(name), { path: name, kind: "text", content: valid, fileIdentity: name });
  }
  for (const [name, kind] of [["figure.svg", "image"], ["figure.pdf", "pdf"]]) {
    await f.write(name, "valid UTF-8 text");
    assert.equal((await f.open(name)).kind, kind);
  }
  await f.write("invalid.unknown", invalid);
  assert.deepEqual(await f.open("invalid.unknown"), { path: "invalid.unknown", kind: "unsupported" });
  await f.write("huge.unknown", "");
  await fsp.truncate(path.join(f.root, "huge.unknown"), MAX_UNKNOWN_TEXT_FILE_BYTES + 1);
  assert.deepEqual(await f.open("huge.unknown"), { path: "huge.unknown", kind: "unsupported" });
  await f.write("known.lua", Buffer.from([0]));
  assert.equal((await f.open("known.lua")).kind, "unsupported");
});

test("opening unknown text leaves file listing, search and collaboration classification unchanged", async (t) => {
  const f = await fixture(t);
  for (const name of ["main.tex", "canon.ltjruby", "latexmkrc", ".arbitrary", "hidden.aux", "skip.idx"]) {
    await f.write(name, "needle\n");
  }
  const listed = await f.workspace.listFiles();
  assert.equal(listed.includes("hidden.aux"), false);
  assert.equal(listed.includes("canon.ltjruby"), true);
  const manifest = new WorkspaceManifest(f.root);
  await manifest.scan();
  assert.equal(manifest.get("canon.ltjruby").kind, "binary");
  assert.equal(manifest.get("latexmkrc").kind, "binary");
  assert.equal(manifest.get("skip.idx"), null);
  const before = JSON.stringify([...manifest.entries]);
  await f.open("canon.ltjruby");
  await f.open("latexmkrc");
  assert.deepEqual(await f.workspace.listFiles(), listed);
  assert.deepEqual((await new SearchService().search(f.root, "needle")).map((entry) => entry.path), ["main.tex"]);
  await manifest.scan();
  assert.equal(JSON.stringify([...manifest.entries]), before);
});
