"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
const compile = name => ts.transpileModule(fs.readFileSync(require.resolve(name), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

const proxy = () => {
  const exported = {}, updates = [];
  new Function("exports", "require", compile("../web-src/app/issues-proxy.ts"))(exported, () => ({ uiText: en => en }));
  return { updates, ...exported.createIssuesProxy((count, summary, status, issues) => updates.push({ count, summary, status, issues })) };
};

test("runtime reason appears once, survives build results and clears on recovery without losing other issues", () => {
  const p = proxy();
  const build = { severity: "error", message: "Undefined control sequence" };
  p.updateIssuesProxy(1, build.message, "error", [build]);
  p.setLiveRuntimeError("primary", "ld: tapi error: malformed file");
  assert.deepEqual(p.updates.at(-1).issues, [build, { severity: "warning", message: "ld: tapi error: malformed file" }]);
  const count = p.updates.length;
  p.setLiveRuntimeError("primary", "ld: tapi error: malformed file");
  assert.equal(p.updates.length, count);
  p.setLiveRuntimeError("secondary", "ld: tapi error: malformed file");
  assert.equal(p.updates.at(-1).issues.length, 2);
  p.updateIssuesProxy(0, "", "success", []);
  assert.deepEqual(p.updates.at(-1).issues, [{ severity: "warning", message: "ld: tapi error: malformed file" }]);
  p.setLiveRuntimeError("primary", null);
  assert.equal(p.updates.at(-1).issues.length, 1);
  p.setLiveRuntimeError("secondary", null);
  assert.equal(p.updates.at(-1).issues.length, 0);
  assert.equal(p.getLastIssueSnapshot().count, 0);
});

test("viewer accepts structured boot errors only from its current PDF session and clears them on navigation", () => {
  const exported = {}, listeners = [], errors = [];
  class Element { constructor() { this.style = {}; this.classList = { add() {}, remove() {} }; } }
  class Frame extends Element {
    constructor() { super(); this.src = ""; this.contentWindow = { postMessage() {} }; }
    setAttribute() {}
    removeAttribute() { this.src = ""; }
  }
  new Function("exports", "require", "window", "document", "HTMLElement", "HTMLIFrameElement", "HTMLImageElement", compile("../web-src/app/viewer.ts"))(
    exported, () => ({ IMAGE_MIME_TYPES: new Map(), getFileExtension: () => "pdf" }),
    { atob: globalThis.atob, location: { href: "http://localhost/" }, addEventListener: (type, fn) => { if (type === "message") listeners.push(fn); } },
    { activeElement: null }, Element, Frame, class extends Element {},
  );
  const frame = new Frame();
  const viewer = exported.createViewer({ editorViewer: null, editorViewerImage: null, editorViewerPdf: frame,
    editorHost: null, onLiveRuntimeError: message => errors.push(message) });
  const send = (error, source = frame.contentWindow) => listeners.forEach(fn => fn({ source,
    data: { source: "tex64-pdf", payload: { type: "live-runtime-error", payload: error } } }));
  viewer.showPdfViewer("main.pdf", Buffer.from("%PDF").toString("base64"));
  const error = { code: "TDOM_SHIM_UNAVAILABLE", message: "cc not found" };
  send(error);
  assert.ok(!errors.includes(error.message));
  viewer.setLivePreview("http://127.0.0.1:1234", 1, { workspaceRoot: "/project", pdfPath: "main.pdf" });
  send(error, {});
  assert.ok(!errors.includes(error.message));
  send(error);
  assert.equal(errors.at(-1), error.message);
  send(null);
  assert.equal(errors.at(-1), null);
  send(error);
  viewer.setLivePreview(null, 2);
  assert.equal(errors.at(-1), null);
  send(error);
  assert.equal(errors.at(-1), null);
});

test("a chapter built on its own by mistake: its errors go when the document that reads it is edited, and come back when it is in front (#145)", () => {
  const p = proxy();
  const error = { severity: "error", message: "chapters/ch1.tex:1: LaTeX Error: Missing \\begin{document}." };
  const messages = () => p.updates.at(-1).issues.map(({ message }) => message);
  p.updateIssuesProxy(0, "Building...", "info", []);
  p.noteFailedBuild("chapters/ch1.tex");
  p.updateIssuesProxy(1, error.message, "error", [error]);
  p.setLiveRuntimeError("preview-startup", "Close the formula with $.");
  // before main says who reads the chapter: nothing is taken down
  p.documentEdited("main.tex", "main.tex");
  assert.deepEqual(messages(), [error.message, "Close the formula with $."]);
  p.setFailedBuildReaders("chapters/ch1.tex", ["main.tex"]);
  p.documentEdited("chapters/ch1.tex", "main.tex"); // the chapter itself
  assert.equal(messages()[0], error.message);
  p.documentEdited("main.tex", "main.tex");
  assert.deepEqual(messages(), ["Close the formula with $."], "Live's own reason stays");
  // the chapter in front again: its own failed Build's errors
  p.documentShown("chapters/ch1.tex", "main.tex");
  assert.equal(messages()[0], error.message);
  // a Build of the document that reads it succeeded: that failure is over
  p.updateIssuesProxy(0, "Built", "success", []);
  p.noteBuilt("main.tex");
  p.documentShown("chapters/ch1.tex", "main.tex");
  assert.deepEqual(messages(), ["Close the formula with $."]);
});

test("an independent document's failed Build stays until its next Build, and comes back when it is in front (#145 audit)", () => {
  const p = proxy();
  const error = { severity: "error", message: "hw1.tex:3: Undefined control sequence." };
  const messages = () => p.updates.at(-1).issues.map(({ message }) => message);
  p.noteFailedBuild("hw1.tex");
  p.updateIssuesProxy(1, error.message, "error", [error]);
  p.setFailedBuildReaders("hw1.tex", []);
  p.documentEdited("hw2.tex", "hw2.tex");
  assert.deepEqual(messages(), [error.message], "typing in hw2 leaves hw1's error");
  // hw2 is built: its result is shown; hw1 in front again shows hw1's error
  p.updateIssuesProxy(0, "Built", "success", []);
  p.noteBuilt("hw2.tex");
  p.documentShown("hw2.tex", "hw2.tex");
  assert.deepEqual(messages(), []);
  p.documentShown("hw1.tex", "hw1.tex");
  assert.deepEqual(messages(), [error.message]);
  // issues that are not a failed Build's are never taken down this way
  p.updateIssuesProxy(1, "Saving failed.", "error", [{ severity: "error", message: "Saving failed." }]);
  p.documentEdited("other.tex", "other.tex");
  assert.deepEqual(messages(), ["Saving failed."]);
  // hw1 built: it does not come back
  p.noteBuilt("hw1.tex");
  p.documentShown("hw1.tex", "hw1.tex");
  assert.deepEqual(messages(), ["Saving failed."]);
});
