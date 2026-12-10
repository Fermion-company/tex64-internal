"use strict";
// "The last save did not finish" (tex64-internal #135): when the editor says
// so and of which file (web-src/app/kept-copy-notice.ts), what its buttons do
// to it (web-src/app/editor-notice.ts), and where its ▸ leads.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
const { chromium } = require("playwright");

const transpile = (file) => ts.transpileModule(fs.readFileSync(require.resolve(file), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2019 },
}).outputText;
const load = (file) => {
  const exported = {};
  new Function("exports", transpile(file))(exported);
  return exported;
};
const { createKeptCopyNotices, keptCopyNoticeText } = load("../web-src/app/kept-copy-notice.ts");
const { INTERRUPTED_SAVE_HELP_PATH, tex64Url } = load("../web-src/app/platform-links.ts");

const COPY = ".tex64-recovery.tmp-41-1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed";
const OTHER_COPY = ".tex64-recovery.tmp-42-1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bee";

const harness = ({ active = "main.tex", accept = true } = {}) => {
  const shown = [];
  const screen = { active, accept };
  const notices = createKeptCopyNotices({
    activePath: () => screen.active,
    show: (path, copy) => {
      if (!screen.accept) return false;
      shown.push([path, copy]);
      return true;
    },
  });
  return { notices, shown, screen };
};

test("a copy kept for the file on screen is told when the file is opened", () => {
  const { notices, shown } = harness();
  notices.opened("main.tex", [COPY]);
  assert.deepEqual(shown, [["main.tex", COPY]]);
});

test("opening files with nothing kept says nothing", () => {
  const { notices, shown, screen } = harness();
  notices.opened("main.tex", undefined);
  notices.opened("main.tex", []);
  screen.active = "chapter.tex";
  notices.opened("chapter.tex", undefined);
  notices.shown("chapter.tex");
  notices.shown("main.tex");
  // what the host sends is checked, not trusted
  notices.opened("main.tex", "not a list");
  notices.opened("main.tex", [null, 3, ""]);
  assert.deepEqual(shown, []);
});

test("while the file stays open it is told once, however often it comes back on screen", () => {
  const { notices, shown, screen } = harness();
  notices.opened("main.tex", [COPY]);
  for (let i = 0; i < 3; i++) {
    screen.active = "chapter.tex";
    notices.shown("chapter.tex");
    screen.active = "main.tex";
    notices.shown("main.tex");
  }
  assert.deepEqual(shown, [["main.tex", COPY]]);
});

test("each opening tells it again until Show in Finder is pressed; then not again this launch", () => {
  const { notices, shown } = harness();
  notices.opened("main.tex", [COPY]);
  notices.opened("main.tex", [COPY]);
  assert.deepEqual(shown, [["main.tex", COPY], ["main.tex", COPY]]);
  notices.revealed(COPY);
  notices.opened("main.tex", [COPY]);
  notices.shown("main.tex");
  assert.equal(shown.length, 2);
  // a copy kept later for the same file is new
  notices.opened("main.tex", [COPY, OTHER_COPY]);
  assert.deepEqual(shown.at(-1), ["main.tex", OTHER_COPY]);
});

test("a file opened behind another tab waits until it is the one on screen", () => {
  const { notices, shown, screen } = harness({ active: "chapter.tex" });
  notices.opened("main.tex", [COPY]);
  assert.deepEqual(shown, []);
  screen.active = "appendix.tex";
  notices.shown("appendix.tex");
  assert.deepEqual(shown, []);
  screen.active = "main.tex";
  notices.shown("main.tex");
  assert.deepEqual(shown, [["main.tex", COPY]]);
});

test("a copy that settled, or was shown in Finder, before its file came on screen is not told", () => {
  const { notices, shown, screen } = harness({ active: "chapter.tex" });
  notices.opened("main.tex", [COPY]);
  notices.opened("main.tex", []);
  notices.opened("refs.bib", [OTHER_COPY]);
  notices.revealed(OTHER_COPY);
  for (const path of ["main.tex", "refs.bib"]) {
    screen.active = path;
    notices.shown(path);
  }
  assert.deepEqual(shown, []);
});

test("a notice that could not be put up is tried again", () => {
  const { notices, shown, screen } = harness({ accept: false });
  notices.opened("main.tex", [COPY]);
  assert.deepEqual(shown, []);
  screen.accept = true;
  notices.shown("main.tex");
  assert.deepEqual(shown, [["main.tex", COPY]]);
});

test("the notice names the file, without its folders, before the sentence", () => {
  const sentence = "The last save did not finish.";
  assert.equal(keptCopyNoticeText("main.tex", sentence), "main.tex: The last save did not finish.");
  assert.equal(keptCopyNoticeText("chapters/intro.tex", sentence), "intro.tex: The last save did not finish.");
  assert.equal(keptCopyNoticeText("chapters\\intro.tex", sentence), "intro.tex: The last save did not finish.");
  // the sentence arrives in the reader's language and is kept as it is
  assert.equal(keptCopyNoticeText("図/本文.tex", "前回の保存が完了していません。"), "本文.tex: 前回の保存が完了していません。");
  assert.equal(keptCopyNoticeText("", sentence), sentence);
  // and that is what the editor puts up
  assert.match(
    fs.readFileSync(require.resolve("../web-src/main-init.ts"), "utf8"),
    /showEditorNotice\(null, keptCopyNoticeText\(path, uiText\("The last save did not finish\."/,
  );
});

test("the ▸ opens the help item in the reader's language", () => {
  assert.equal(tex64Url(INTERRUPTED_SAVE_HELP_PATH, "en"), "https://tex64.com/docs/troubleshooting#interrupted-save");
  assert.equal(tex64Url(INTERRUPTED_SAVE_HELP_PATH, "ja"), "https://tex64.com/ja/docs/troubleshooting#interrupted-save");
});

test("the ▸ leaves the notice up and starts its time again; Show in Finder closes it", async (t) => {
  const browser = await chromium.launch({
    headless: true,
    args: process.env.TEX64_TEST_CHROMIUM_SINGLE_PROCESS ? ["--single-process", "--disable-gpu"] : [],
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  await page.setContent("<!doctype html><body></body>");
  await page.evaluate((source) => {
    // a clock the test moves by hand
    let now = 0;
    let next = 1;
    const timers = new Map();
    window.setTimeout = (run, ms) => { timers.set(next, { run, at: now + ms }); return next++; };
    window.clearTimeout = (id) => { timers.delete(id); };
    window.advance = (ms) => {
      now += ms;
      for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.run(); }
    };
    const notice = {};
    new Function("exports", source)(notice);
    window.runs = [];
    window.showKept = () => notice.showEditorNotice(null, "The last save did not finish.", {
      owner: "kept-copy",
      durationMs: 10000,
      action: { label: "Show in Finder", run: () => window.runs.push("reveal") },
      help: { label: "Help", run: () => window.runs.push("help") },
    }).shown;
  }, transpile("../web-src/app/editor-notice.ts"));
  const up = () => page.evaluate(() => document.querySelectorAll(".editor-notice").length === 1);

  assert.equal(await page.evaluate(() => window.showKept()), true);
  await page.evaluate(() => window.advance(9000));
  await page.locator(".editor-notice-help").click();
  assert.equal(await up(), true);
  assert.deepEqual(await page.evaluate(() => window.runs), ["help"]);
  // 10 s from the ▸, not from when it came up
  await page.evaluate(() => window.advance(9000));
  assert.equal(await up(), true);
  await page.locator(".editor-notice-help").click();
  await page.evaluate(() => window.advance(9999));
  assert.equal(await up(), true);
  // the action can still be taken after reading the help
  await page.locator(".editor-notice-action").click();
  assert.equal(await up(), false);
  assert.deepEqual(await page.evaluate(() => window.runs), ["help", "help", "reveal"]);

  // left alone, it goes after its time
  await page.evaluate(() => window.showKept());
  await page.evaluate(() => window.advance(9999));
  assert.equal(await up(), true);
  await page.evaluate(() => window.advance(1));
  assert.equal(await up(), false);
});
