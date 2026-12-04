"use strict";
// tex64-internal #133: a Jump from a document without a PDF, made while
// another document builds, waits for that Build and then builds its own. It
// is made only while the reader is still there; otherwise it is dropped and
// the other Build's own automatic Jump is not held back.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const { chromium } = require("playwright");

const root = path.resolve(__dirname, "..");
const modules = Object.fromEntries(["build-ops-ui", "jump-build-rules"].map((name) => [name, ts.transpileModule(
  fs.readFileSync(path.join(root, "web-src/app", `${name}.ts`), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText]));

const openPage = async (t) => {
  const browser = await chromium.launch({
    headless: true,
    args: process.env.TEX64_TEST_CHROMIUM_SINGLE_PROCESS ? ["--single-process", "--disable-gpu"] : [],
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  await page.route("http://jump-parked.test/**", (route) => route.fulfill({ contentType: "text/html", body:
    `<!doctype html><button id="build"><span class="build-button-label">Build</span></button><button id="jump">Jump</button>` }));
  await page.goto("http://jump-parked.test/");
  await page.evaluate((sources) => {
    const noop = () => {};
    const stubs = {
      i18n: { uiText: (en) => en, getUiLocale: () => "en", setLocalizedAttribute: (el, name, value) => el.setAttribute(name, value) },
      "collab/session": { collabSession: { getState: () => ({ active: false }), onChange: () => noop } },
      "build-log-view": { countMarkedLines: () => 0, renderBuildLog: () => null, segmentBuildLog: () => [] },
      "editor-notice": { hideEditorNotice: noop, showEditorNotice: noop },
      explain: { explainedHeading: (heading) => [heading] },
      files: { isTexFilePath: (file) => /\.tex$/i.test(file ?? "") },
    };
    const loaded = new Map();
    const load = (name) => {
      if (stubs[name]) return stubs[name];
      if (loaded.has(name)) return loaded.get(name);
      const exports = {};
      loaded.set(name, exports);
      new Function("exports", "require", sources[name])(exports, (rel) => load(rel.replace(/^\.\//, "").replace(/\.js$/, "")));
      return exports;
    };
    const messages = [];
    const group = { key: "primary", currentFilePath: "b.tex", openTabs: ["a.tex", "b.tex"], editor: null,
      viewer: { getViewerMode: () => "pdf", syncPdf: noop, livePaperShown: () => false } };
    const state = { lastBuilt: null };
    const build = load("build-ops-ui").initBuildOpsUi({ dom: {
      buildButton: document.getElementById("build"), synctexButton: document.getElementById("jump"),
    } }, {
      getActiveGroup: () => group,
      getActiveFilePath: () => group.currentFilePath,
      getWorkspaceFiles: () => ["a.tex", "b.tex", "a.pdf"],
      getRootFilePath: () => null,
      getWorkspaceRootKey: () => "/ws",
      getLastBuildMainFile: () => state.lastBuilt,
      getStoredCursorPosition: () => null,
      cacheCurrentBuffer: noop,
      postToNative: (message) => { messages.push(message); return true; },
      updateIssues: noop, setPendingBuildIssuesFocus: noop,
      getEditorGroups: () => [group],
      getSplitViewEnabled: () => true, setSplitViewEnabled: noop,
      settings: {
        getRuntimeStatusSummary: () => ({ hasAnyResult: true, runtimeReady: true }),
        getPdfViewerMode: () => "tab", buildFormatSettingsPayload: () => ({}),
        getAutoSynctexOnBuildEnabled: () => true, checkEnvironmentStatus: noop,
      },
    });
    build.setupActionButtons();
    window.harness = {
      // a.tex's Build runs, with its previous PDF on screen
      buildA: () => {
        build.handleBuildPreviewState({ state: "building", targetFile: "a.tex", pdfPath: "a.pdf", previousPdf: true });
        build.setBuildState("building");
      },
      finishA: () => {
        build.handleBuildPreviewState({ state: "success", targetFile: "a.tex", pdfPath: "a.pdf" });
        state.lastBuilt = "a.tex";
        build.setBuildState("success");
      },
      jump: () => document.getElementById("jump").click(),
      // main: b.tex has no PDF yet
      needsBuild: () => {
        const request = messages.filter(({ type }) => type === "synctex:forward").at(-1);
        build.handleSynctexForwardResult({ ok: false, code: "NEEDS_BUILD", targetFile: "b.tex", requestId: request.requestId });
      },
      leave: (next) => { group.currentFilePath = next; group.openTabs = group.openTabs.filter((tab) => tab === next); },
      forwards: () => messages.filter(({ type }) => type === "synctex:forward").map(({ path, source }) => `${source}:${path}`),
      builds: () => messages.filter(({ type }) => type === "build").map(({ targetFile, mainFile }) => targetFile ?? mainFile),
    };
  }, modules);
  return page;
};

test("the reader left the document: its parked Jump is dropped and the other Build's own Jump goes ahead", async (t) => {
  const page = await openPage(t);
  await page.evaluate(() => { harness.buildA(); harness.jump(); harness.needsBuild(); });
  await page.evaluate(() => { harness.leave("a.tex"); harness.finishA(); });
  await page.waitForTimeout(50);
  assert.deepEqual(await page.evaluate(() => harness.forwards()), ["manual:b.tex", "auto-build:a.tex"]);
  assert.deepEqual(await page.evaluate(() => harness.builds()), []);
});

test("the reader is still there: the parked Jump asks again and builds its document", async (t) => {
  const page = await openPage(t);
  await page.evaluate(() => { harness.buildA(); harness.jump(); harness.needsBuild(); harness.finishA(); });
  await page.waitForTimeout(50);
  const forwards = await page.evaluate(() => harness.forwards());
  assert.equal(forwards.at(-1), "manual:b.tex", "asked again");
  await page.evaluate(() => harness.needsBuild());
  await page.waitForTimeout(50);
  assert.deepEqual(await page.evaluate(() => harness.builds()), ["b.tex"]);
});
