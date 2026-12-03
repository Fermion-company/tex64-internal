"use strict";
// tex64-internal #146 (option A): the target menu beside Build. Driven in
// Chromium with the app's own toolbar markup, theme and context menu; main's
// answer (buildTargetChoices) is stubbed per file.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const { chromium } = require("playwright");

const root = path.resolve(__dirname, "..");
const modules = Object.fromEntries(["build-ops-ui", "jump-build-rules", "context-menu"].map((name) => [name, ts.transpileModule(
  fs.readFileSync(path.join(root, "web-src/app", `${name}.ts`), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText]));
const indexHtml = fs.readFileSync(path.join(root, "Resources/web/index.html"), "utf8");
const topbar = indexHtml.slice(indexHtml.indexOf('<header class="topbar">'), indexHtml.indexOf("</header>") + "</header>".length);
const menu = '<div class="context-menu" id="context-menu" aria-hidden="true"><div class="context-menu-panel" id="context-menu-panel"></div></div>';
const theme = fs.readFileSync(path.join(root, "Resources/web/theme.css"), "utf8");

const openPage = async (t, { width = 1280, height = 220, theme: mode = "dark", locale = "en" } = {}) => {
  const browser = await chromium.launch({
    headless: true,
    args: process.env.TEX64_TEST_CHROMIUM_SINGLE_PROCESS ? ["--single-process", "--disable-gpu"] : [],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width, height } });
  page.setDefaultTimeout(4000);
  await page.route("http://build-target-menu.test/**", (route) => route.fulfill({ contentType: "text/html", body: `
    <!doctype html><html data-theme="${mode}"><head><style>${theme}</style></head>
    <body class="is-ready"><div class="app">${topbar}</div>${menu}</body></html>` }));
  await page.goto("http://build-target-menu.test/");
  await page.evaluate(({ sources, locale }) => {
    const noop = () => {};
    const stubs = {
      i18n: { uiText: (en, ja) => (window.locale === "ja" && ja ? ja : en), getUiLocale: () => window.locale, setLocalizedAttribute: (el, name, value) => el.setAttribute(name, value) },
      "collab/session": { collabSession: { getState: () => ({ active: false }), onChange: () => noop } },
      "build-log-view": { countMarkedLines: () => 0, renderBuildLog: () => null, segmentBuildLog: () => [] },
      "editor-notice": { hideEditorNotice: noop, showEditorNotice: noop },
      explain: { explainedHeading: (heading) => [heading] },
      files: { isTexFilePath: (file) => /\.tex$/i.test(file ?? "") },
    };
    window.locale = locale;
    const loaded = new Map();
    const load = (name) => {
      if (stubs[name]) return stubs[name];
      if (loaded.has(name)) return loaded.get(name);
      const exports = {};
      loaded.set(name, exports);
      new Function("exports", "require", sources[name])(exports, (rel) => load(rel.replace(/^\.\//, "").replace(/\.js$/, "")));
      return exports;
    };
    const dom = {
      buildButton: document.getElementById("build-button"), buildTargetButton: document.getElementById("build-target-button"),
      synctexButton: document.getElementById("synctex-button"), saveButton: document.getElementById("save-button"),
      formatButton: document.getElementById("format-button"),
      contextMenu: document.getElementById("context-menu"), contextMenuPanel: document.getElementById("context-menu-panel"),
    };
    const contextMenu = load("context-menu").initContextMenu({ dom });
    const messages = [];
    const asked = [];
    const answers = new Map();
    const held = [];
    const groups = {
      primary: { key: "primary", currentFilePath: null, openTabs: [], editor: null, viewer: { getViewerMode: () => "editor", syncPdf: noop } },
      secondary: { key: "secondary", currentFilePath: null, openTabs: [], editor: null, viewer: { getViewerMode: () => "editor", syncPdf: noop } },
    };
    const state = { files: [], root: null, lastBuilt: null, workspace: "/ws", hold: false };
    const build = load("build-ops-ui").initBuildOpsUi({ dom }, {
      getActiveGroup: () => groups.primary,
      getActiveFilePath: () => groups.primary.currentFilePath,
      getWorkspaceFiles: () => state.files,
      getRootFilePath: () => state.root,
      getWorkspaceRootKey: () => state.workspace,
      getLastBuildMainFile: () => state.lastBuilt,
      getStoredCursorPosition: () => null,
      cacheCurrentBuffer: noop,
      postToNative: (message) => { messages.push(message); return true; },
      updateIssues: noop, setPendingBuildIssuesFocus: noop,
      getEditorGroups: () => Object.values(groups),
      getSplitViewEnabled: () => true, setSplitViewEnabled: noop,
      contextMenu,
      getBuildTargetChoices: (file, remembered) => {
        asked.push({ file, remembered });
        const answer = { ok: true, workspaceRoot: state.workspace, ...(answers.get(file) ?? { current: file, candidates: [file] }) };
        if (!state.hold) return Promise.resolve(answer);
        return new Promise((resolve) => held.push(() => resolve(answer)));
      },
      settings: {
        getRuntimeStatusSummary: () => ({ hasAnyResult: true, runtimeReady: true }),
        getPdfViewerMode: () => "tab", buildFormatSettingsPayload: () => ({}),
        getAutoSynctexOnBuildEnabled: () => false, checkEnvironmentStatus: noop,
      },
    });
    build.setupActionButtons();
    window.harness = {
      messages, asked,
      answer: (file, value) => answers.set(file, value),
      open: (file) => { groups.primary.currentFilePath = file; build.updateSynctexButtonState(); },
      set: (next) => Object.assign(state, next),
      release: () => { while (held.length) held.shift()(); },
      refresh: () => build.refreshBuildTargets(),
      setBuildState: (value) => build.setBuildState(value),
      builds: () => messages.filter(({ type }) => type === "build").map(({ targetFile, mainFile }) => targetFile ?? `(${mainFile})`),
      control: () => {
        const button = document.getElementById("build-target-button");
        const buildButton = document.getElementById("build-button");
        return { hidden: button.hidden, disabled: button.disabled, label: button.getAttribute("aria-label"), title: buildButton.title };
      },
      buildButton: () => {
        const button = document.getElementById("build-button");
        const visible = (selector) => getComputedStyle(button.querySelector(selector)).display !== "none";
        return { text: button.textContent.trim(), name: button.getAttribute("aria-label"), title: button.title,
          width: Math.round(button.getBoundingClientRect().width), height: Math.round(button.getBoundingClientRect().height),
          play: visible(".build-button-icon"), stop: visible(".build-button-stop"), spinner: visible(".build-button-spinner") };
      },
      lefts: () => Object.fromEntries([...document.querySelectorAll(".top-actions > button")]
        .filter((button) => button.getBoundingClientRect().width > 0)
        .map((button) => [button.id, Math.round(button.getBoundingClientRect().left)])),
      menu: () => [...document.querySelectorAll("#context-menu-panel .context-menu-item")].map((item) => ({
        label: item.textContent, checked: item.getAttribute("aria-checked"), focused: item === document.activeElement,
      })),
      menuOpen: () => document.getElementById("context-menu").classList.contains("is-open"),
    };
  }, { sources: modules, locale });
  return page;
};
const settle = (page) => page.waitForTimeout(220);
const three = { current: "main.tex", candidates: ["main.tex", "slides.tex", "notes.tex"] };

test("one document: the toolbar is as before; the Build tooltip names the target", async (t) => {
  const page = await openPage(t);
  await page.evaluate(() => { harness.set({ files: ["main.tex", "chapters/ch1.tex"] }); harness.answer("chapters/ch1.tex", { current: "main.tex", candidates: ["main.tex"] }); harness.open("chapters/ch1.tex"); });
  await settle(page);
  assert.deepEqual(await page.evaluate(() => harness.control()),
    { hidden: true, disabled: false, label: "Build target", title: "Build target: main.tex" });
  assert.deepEqual(await page.evaluate(() => harness.asked), [{ file: "chapters/ch1.tex", remembered: null }]);
});

test("two or more: the menu lists them in main's order with the current one checked; a choice builds it and is remembered", async (t) => {
  const page = await openPage(t);
  await page.evaluate((answer) => {
    harness.set({ files: ["main.tex", "slides.tex", "notes.tex", "chapters/ch1.tex"] });
    harness.answer("chapters/ch1.tex", answer);
    harness.open("chapters/ch1.tex");
  }, three);
  await settle(page);
  assert.equal((await page.evaluate(() => harness.control())).hidden, false);
  await page.locator("#build-target-button").click();
  await settle(page);
  assert.deepEqual(await page.evaluate(() => harness.menu().map(({ label, checked }) => [label, checked])),
    [["main.tex", "true"], ["slides.tex", "false"], ["notes.tex", "false"]]);
  await page.locator("#context-menu-panel .context-menu-item", { hasText: "slides.tex" }).click();
  await settle(page);
  assert.deepEqual(await page.evaluate(() => harness.builds()), ["slides.tex"]);
  assert.equal(await page.evaluate(() => harness.menuOpen()), false);
  // the next answer is asked with that pick (the chooser's memory)
  assert.deepEqual((await page.evaluate(() => harness.asked)).at(-1), { file: "chapters/ch1.tex", remembered: "slides.tex" });
});

test("right-click on Build offers the same documents, never a chapter on its own", async (t) => {
  const page = await openPage(t);
  await page.evaluate((answer) => {
    harness.set({ files: ["main.tex", "slides.tex", "notes.tex", "chapters/ch1.tex", "chapters/ch2.tex"] });
    harness.answer("chapters/ch1.tex", answer);
    harness.open("chapters/ch1.tex");
  }, three);
  await settle(page);
  await page.locator("#build-button").click({ button: "right" });
  await settle(page);
  assert.deepEqual(await page.evaluate(() => harness.menu().map(({ label }) => label)), ["main.tex", "slides.tex", "notes.tex"]);
});

test("the keyboard: Tab reaches it, ↓ opens on the current one, ↑↓ move, Enter chooses, Esc closes back to it", async (t) => {
  const page = await openPage(t);
  await page.evaluate((answer) => {
    harness.set({ files: ["main.tex", "slides.tex", "notes.tex", "ch.tex"] });
    harness.answer("ch.tex", answer);
    harness.open("ch.tex");
  }, three);
  await settle(page);
  await page.locator("#build-button").focus();
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement.id), "build-target-button");
  await page.keyboard.press("ArrowDown");
  await settle(page);
  assert.deepEqual((await page.evaluate(() => harness.menu())).map(({ focused }) => focused), [true, false, false]);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown"); // wraps
  await page.keyboard.press("ArrowUp");
  assert.deepEqual((await page.evaluate(() => harness.menu())).map(({ focused }) => focused), [false, false, true]);
  await page.keyboard.press("Escape");
  assert.equal(await page.evaluate(() => harness.menuOpen()), false);
  assert.equal(await page.evaluate(() => document.activeElement.id), "build-target-button");
  await page.keyboard.press("Enter");
  await settle(page);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await settle(page);
  assert.deepEqual(await page.evaluate(() => harness.builds()), ["slides.tex"]);
});

test("while Build runs the control is disabled and starts nothing", async (t) => {
  const page = await openPage(t);
  await page.evaluate((answer) => {
    harness.set({ files: ["main.tex", "slides.tex", "notes.tex", "ch.tex"] });
    harness.answer("ch.tex", answer);
    harness.open("ch.tex");
  }, three);
  await settle(page);
  await page.evaluate(() => harness.setBuildState("building"));
  assert.equal((await page.evaluate(() => harness.control())).disabled, true);
  await page.locator("#build-button").click({ button: "right" });
  await settle(page);
  assert.equal(await page.evaluate(() => harness.menuOpen()), false);
  assert.deepEqual(await page.evaluate(() => harness.builds()), []);
  await page.evaluate(() => harness.setBuildState("success"));
  await settle(page);
  assert.equal((await page.evaluate(() => harness.control())).disabled, false);
});

test("an answer for a file no longer in front is dropped; no folder, no control", async (t) => {
  const page = await openPage(t);
  await page.evaluate((answer) => {
    harness.set({ files: ["main.tex", "slides.tex", "notes.tex", "a.tex", "b.tex"], hold: true });
    harness.answer("a.tex", answer);
    harness.answer("b.tex", { current: "b.tex", candidates: ["b.tex"] });
    harness.open("a.tex");
  }, three);
  await settle(page);
  await page.evaluate(() => harness.open("b.tex"));
  await settle(page);
  await page.evaluate(() => { harness.set({ hold: false }); harness.release(); });
  await settle(page);
  assert.deepEqual(await page.evaluate(() => harness.control()),
    { hidden: true, disabled: false, label: "Build target", title: "Build target: b.tex" });
  await page.evaluate(() => { harness.set({ workspace: null }); harness.refresh(); });
  await settle(page);
  assert.equal((await page.evaluate(() => harness.control())).hidden, true);
});

test("Japanese: 「ビルド対象: main.tex」 and the control named ビルド対象", async (t) => {
  const page = await openPage(t, { locale: "ja" });
  await page.evaluate((answer) => {
    harness.set({ files: ["main.tex", "slides.tex", "notes.tex", "ch.tex"] });
    harness.answer("ch.tex", answer);
    harness.open("ch.tex");
  }, three);
  await settle(page);
  const control = await page.evaluate(() => harness.control());
  assert.equal(control.title, "ビルド対象: main.tex");
  assert.equal(control.label, "ビルド対象");
});

test("at the smallest window width the toolbar keeps one row and every button inside it", async (t) => {
  for (const width of [720, 960]) {
    const page = await openPage(t, { width });
    await page.evaluate((answer) => {
      harness.set({ files: ["main.tex", "slides.tex", "notes.tex", "ch.tex"] });
      harness.answer("ch.tex", answer);
      harness.open("ch.tex");
    }, three);
    await settle(page);
    const layout = await page.evaluate(() => {
      const bar = document.querySelector(".topbar").getBoundingClientRect();
      const buttons = [...document.querySelectorAll(".top-actions > button:not([hidden])")].map((button) => button.getBoundingClientRect())
        .filter((rect) => rect.width > 0);
      // Build and its menu share one border: no gap between them
      const joint = document.getElementById("build-target-button").getBoundingClientRect().left -
        document.getElementById("build-button").getBoundingClientRect().right;
      // (buttons differ by a pixel or two in height: one row is one band of centres)
      const centres = buttons.map((rect) => rect.top + rect.height / 2);
      return { joint, height: bar.height, right: bar.right, tops: Math.max(...centres) - Math.min(...centres) <= 4 ? [0] : centres,
        overflow: buttons.some((rect) => rect.right > bar.right + 0.5 || rect.left < bar.left - 0.5) };
    });
    assert.equal(layout.overflow, false, `${width}px`);
    assert.equal(layout.tops.length, 1, `${width}px: one row`);
    assert.equal(layout.joint, -1, `${width}px: one frame`);
  }
});

test("Build is an icon: no word on it, its name and tooltip say what it does; while it runs, a stop icon (#146)", async (t) => {
  for (const locale of ["en", "ja"]) {
    const page = await openPage(t, { locale });
    await page.evaluate((answer) => {
      harness.set({ files: ["main.tex", "slides.tex", "notes.tex", "ch.tex"] });
      harness.answer("ch.tex", answer);
      harness.open("ch.tex");
    }, three);
    await settle(page);
    const idle = await page.evaluate(() => harness.buildButton());
    assert.equal(idle.text, "", `${locale}: no word`);
    assert.equal(idle.name, locale === "ja" ? "ビルド" : "Build");
    assert.equal(idle.title, locale === "ja" ? "ビルド対象: main.tex" : "Build target: main.tex");
    assert.deepEqual([idle.play, idle.stop, idle.spinner], [true, false, false]);
    // as tall as the tools beside it
    const tool = await page.evaluate(() => Math.round(document.getElementById("format-button").getBoundingClientRect().height));
    assert.equal(idle.height, tool);
    await page.evaluate(() => harness.setBuildState("building"));
    const busy = await page.evaluate(() => harness.buildButton());
    assert.equal(busy.text, "");
    assert.equal(busy.name, locale === "ja" ? "ビルドをキャンセル" : "Cancel build");
    assert.equal(busy.title, busy.name);
    assert.deepEqual([busy.play, busy.stop, busy.spinner], [false, true, true]);
    assert.equal(busy.width, idle.width, "one width idle or busy");
    await page.close();
  }
});

test("the menu control appearing moves the toolbar by its own width at most", async (t) => {
  const page = await openPage(t);
  await page.evaluate(() => { harness.set({ files: ["main.tex", "ch.tex"] }); harness.answer("ch.tex", { current: "main.tex", candidates: ["main.tex"] }); harness.open("ch.tex"); });
  await settle(page);
  const before = await page.evaluate(() => harness.lefts());
  await page.evaluate((answer) => { harness.answer("ch.tex", answer); harness.refresh(); }, three);
  await settle(page);
  const after = await page.evaluate(() => harness.lefts());
  const control = await page.evaluate(() => Math.round(document.getElementById("build-target-button").getBoundingClientRect().width));
  for (const [id, left] of Object.entries(before)) assert.ok(Math.abs(after[id] - left) <= control, `${id} moved ${after[id] - left}`);
});

// Pictures for the owner: TEX64_BUILD_TARGET_SHOTS=<folder> node --test tests/build-target-menu.test.cjs
test("screenshots", { skip: !process.env.TEX64_BUILD_TARGET_SHOTS }, async (t) => {
  const folder = path.resolve(process.env.TEX64_BUILD_TARGET_SHOTS);
  fs.mkdirSync(folder, { recursive: true });
  for (const mode of ["light", "dark"]) {
    for (const width of [1280, 720]) {
      for (const [count, answer] of [[1, { current: "main.tex", candidates: ["main.tex"] }], [3, three]]) {
        const page = await openPage(t, { width, theme: mode, height: count === 3 ? 200 : 80 });
        await page.evaluate((value) => {
          harness.set({ files: ["main.tex", "slides.tex", "notes.tex", "chapters/ch1.tex"] });
          harness.answer("chapters/ch1.tex", value);
          harness.open("chapters/ch1.tex");
        }, answer);
        await settle(page);
        const name = `${mode}-${width}-${count}`;
        await page.screenshot({ path: path.join(folder, `${name}.png`) });
        if (count === 3) {
          await page.locator("#build-target-button").click();
          await settle(page);
          await page.screenshot({ path: path.join(folder, `${name}-menu.png`) });
          if (mode === "light" && width === 1280) {
            await page.keyboard.press("Escape");
            await page.evaluate(() => harness.setBuildState("building"));
            await page.mouse.move(0, 0);
            await page.waitForTimeout(250);
            await page.screenshot({ path: path.join(folder, "light-1280-busy.png") });
          }
        }
        await page.close();
      }
    }
  }
});
