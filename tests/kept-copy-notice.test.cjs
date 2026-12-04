"use strict";
// "The last save did not finish" (tex64-internal #135): when the editor says
// so (web-src/app/kept-copy-notice.ts), and where its ▸ leads.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");

const load = (file) => {
  const code = fs.readFileSync(require.resolve(file), "utf8");
  const exported = {};
  new Function("exports", ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2019 },
  }).outputText)(exported);
  return exported;
};
const { createKeptCopyNotices } = load("../web-src/app/kept-copy-notice.ts");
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

test("a copy kept for the file on screen is told once", () => {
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

test("the same copy is not told twice in one launch, however often the file is opened or shown", () => {
  const { notices, shown, screen } = harness();
  notices.opened("main.tex", [COPY]);
  notices.opened("main.tex", [COPY]);
  screen.active = "chapter.tex";
  notices.shown("chapter.tex");
  screen.active = "main.tex";
  notices.shown("main.tex");
  notices.opened("main.tex", [COPY]);
  assert.deepEqual(shown, [["main.tex", COPY]]);
  // a copy kept later in the same launch is new
  notices.opened("main.tex", [COPY, OTHER_COPY]);
  assert.deepEqual(shown, [["main.tex", COPY], ["main.tex", OTHER_COPY]]);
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

test("a copy that settled before its file came on screen is not told", () => {
  const { notices, shown, screen } = harness({ active: "chapter.tex" });
  notices.opened("main.tex", [COPY]);
  notices.opened("main.tex", []);
  screen.active = "main.tex";
  notices.shown("main.tex");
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

test("the ▸ opens the help item in the reader's language", () => {
  assert.equal(tex64Url(INTERRUPTED_SAVE_HELP_PATH, "en"), "https://tex64.com/docs/troubleshooting#interrupted-save");
  assert.equal(tex64Url(INTERRUPTED_SAVE_HELP_PATH, "ja"), "https://tex64.com/ja/docs/troubleshooting#interrupted-save");
});
