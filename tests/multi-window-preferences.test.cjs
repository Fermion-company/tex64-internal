"use strict";
// tex64-internal #137: the preferences a second window (File > New Window)
// changed are kept after it closes: only the keys it changed, per key the
// later change winning, whichever window closes first.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const ts = require("typescript");
const prefs = require("../electron/services/window-preferences.cjs");

const renderer = (() => {
  const source = fs.readFileSync(path.join(__dirname, "../web-src/app/preference-times.ts"), "utf8");
  const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
  const module = { exports: {} };
  new Function("module", "exports", output)(module, module.exports);
  return module.exports;
})();

// A browser storage: its own prototype, so each window can be hooked as the app does.
const createStorage = (entries = []) => {
  class Storage {
    constructor() { this.map = new Map(entries); }
    getItem(key) { return this.map.has(key) ? this.map.get(key) : null; }
    setItem(key, value) { this.map.set(String(key), String(value)); }
    removeItem(key) { this.map.delete(String(key)); }
  }
  return new Storage();
};
// A window: its storage, hooked at its renderer's start, with its own clock.
const openWindow = (entries, clock) => {
  const storage = createStorage(entries);
  renderer.installPreferenceTimes(storage, () => clock.now);
  return storage;
};

test("the renderer and main keep the same preference list", () => {
  assert.equal(renderer.PREFERENCE_TIMES_KEY, prefs.PREFERENCE_TIMES_KEY);
  assert.deepEqual(renderer.PREFERENCE_KEYS, prefs.PREFERENCE_KEYS);
  assert.deepEqual(renderer.PREFERENCE_PREFIXES, prefs.PREFERENCE_PREFIXES);
  for (const key of ["tex64.editor.fontFamily", "tex64.editor.feature.preview.realtime", "tex64.compileEngine",
    "tex64.custom-env-registry", "tex64.appearance.theme", "tex64.ui.locale.v1"]) {
    assert.equal(prefs.isPreferenceKey(key), true, key);
  }
  // a window's own layout and state are not preferences
  for (const key of ["tex64.editorSplitRatio", "tex64.activeTab", "tex64.sidebar.panelWidth.v1", "tex64.appMode.v1",
    "tex64.feedback.queue.v1", "tex64.update.lastAutoCheckAt.v1", prefs.PREFERENCE_TIMES_KEY]) {
    assert.equal(prefs.isPreferenceKey(key), false, key);
  }
});

test("only a write that changes a preference is stamped", () => {
  const clock = { now: 100 };
  const storage = openWindow([["tex64.editor.fontFamily", "Menlo"]], clock);
  storage.setItem("tex64.editor.fontFamily", "Menlo"); // stored back as read
  storage.setItem("tex64.activeTab", "files");
  assert.equal(storage.getItem(prefs.PREFERENCE_TIMES_KEY), null);
  clock.now = 200;
  storage.setItem("tex64.editor.fontFamily", "Osaka");
  clock.now = 300;
  storage.removeItem("tex64.custom-env-registry"); // not there: nothing changes
  storage.setItem("tex64.compileEngine", "uplatex");
  assert.deepEqual(JSON.parse(storage.getItem(prefs.PREFERENCE_TIMES_KEY)),
    { "tex64.editor.fontFamily": 200, "tex64.compileEngine": 300 });
});

const startFirst = (entries, journals, clock) => {
  // what the preload does when the first window starts (preload.cjs)
  const storage = createStorage(entries);
  const values = Object.fromEntries(prefs.ENTRY_PREFERENCE_KEYS.map((key) => [key, storage.getItem(key)]).filter(([, value]) => value !== null));
  const answer = prefs.resolvePreferenceChanges(prefs.takePreferenceJournals(journals), storage.getItem(prefs.PREFERENCE_TIMES_KEY), values);
  for (const [key, value] of answer.apply) {
    if (typeof value === "string") storage.setItem(key, value); else storage.removeItem(key);
  }
  storage.setItem(prefs.PREFERENCE_TIMES_KEY, JSON.stringify(answer.times));
  renderer.installPreferenceTimes(storage, () => clock.now);
  return storage;
};
// what main does when a second window closes (main.cjs keepWindowPreferences):
// one record per window process
let windowNumber = 0;
const closeSecond = (storage, seed, journals, clock) => {
  storage.journal ??= `prefs-${clock.now}-${++windowNumber}-${require("node:crypto").randomUUID()}.json`;
  return prefs.writePreferenceJournal(journals, prefs.changedPreferences({ seed, entries: [...storage.map], startedAt: 0, now: clock.now }),
    { now: clock.now, name: storage.journal });
};

const scenario = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tex64-window-prefs-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clock = { now: 1000 };
  const first = openWindow([
    ["tex64.editor.fontFamily", "Menlo"], ["tex64.compileEngine", "lualatex"], ["tex64.editor.fontSize", "14"],
    ["tex64.activeTab", "files"],
  ], clock);
  // File > New Window: the second starts from a copy of the first's storage
  const seed = [...first.map];
  const second = openWindow(seed, clock);
  return { dir, clock, first, second, seed };
};

test("the second window closes first: what it changed reaches the first window, the first window's later change wins", (t) => {
  const { dir, clock, first, second, seed } = scenario(t);
  clock.now = 2000;
  second.setItem("tex64.editor.fontFamily", "Osaka");
  second.setItem("tex64.compileEngine", "uplatex");
  second.setItem("tex64.activeTab", "outline"); // its own state
  clock.now = 3000;
  first.setItem("tex64.compileEngine", "xelatex"); // changed in the first window after
  first.setItem("tex64.editor.fontSize", "16"); // changed only in the first window
  clock.now = 3500;
  closeSecond(second, seed, [dir], clock);
  // the first window quits and starts again
  const restarted = startFirst([...first.map], [dir], clock);
  assert.equal(restarted.getItem("tex64.editor.fontFamily"), "Osaka");
  assert.equal(restarted.getItem("tex64.compileEngine"), "xelatex", "its own later change stays");
  assert.equal(restarted.getItem("tex64.editor.fontSize"), "16", "not undone by the copy the second started from");
  assert.equal(restarted.getItem("tex64.activeTab"), "files");
  assert.deepEqual(fs.readdirSync(dir), [], "taken once");
});

test("the first window closes first: the second's later changes are taken at the next start", (t) => {
  const { dir, clock, first, second, seed } = scenario(t);
  clock.now = 2000;
  first.setItem("tex64.compileEngine", "pdflatex");
  const firstOnDisk = [...first.map]; // the first window quits here
  clock.now = 3000;
  second.setItem("tex64.compileEngine", "uplatex");
  second.removeItem("tex64.editor.fontSize");
  clock.now = 4000;
  closeSecond(second, seed, [dir], clock);
  const restarted = startFirst(firstOnDisk, [dir], clock);
  assert.equal(restarted.getItem("tex64.compileEngine"), "uplatex", "the later change wins");
  assert.equal(restarted.getItem("tex64.editor.fontSize"), null, "a removed preference is removed");
  assert.equal(restarted.getItem("tex64.editor.fontFamily"), "Menlo");
});

test("two second windows: per key the later change wins, nothing else is touched", (t) => {
  const { dir, clock, first, seed } = scenario(t);
  const a = openWindow(seed, clock);
  const b = openWindow(seed, clock);
  clock.now = 2000;
  b.setItem("tex64.editor.fontFamily", "B");
  clock.now = 2500;
  a.setItem("tex64.editor.fontFamily", "A");
  a.setItem("tex64.appearance.theme", "dark");
  clock.now = 3000;
  closeSecond(a, seed, [dir], clock);
  clock.now = 3100;
  closeSecond(b, seed, [dir], clock);
  const restarted = startFirst([...first.map], [dir], clock);
  assert.equal(restarted.getItem("tex64.editor.fontFamily"), "A");
  assert.equal(restarted.getItem("tex64.appearance.theme"), "dark");
  assert.equal(restarted.getItem("tex64.compileEngine"), "lualatex");
});

test("a second window that started without a copy reports only what it changed itself", () => {
  const changes = prefs.changedPreferences({
    seed: null, startedAt: 500, now: 900,
    entries: [["tex64.editor.fontFamily", "Osaka"], ["tex64.compileEngine", "lualatex"],
      [prefs.PREFERENCE_TIMES_KEY, JSON.stringify({ "tex64.editor.fontFamily": 600, "tex64.compileEngine": 100 })]],
  });
  assert.deepEqual(changes, [{ key: "tex64.editor.fontFamily", value: "Osaka", at: 600 }]);
});

test("the preload sends the lists main merges into", () => {
  const preload = fs.readFileSync(path.join(__dirname, "../electron/preload.cjs"), "utf8");
  for (const key of prefs.ENTRY_PREFERENCE_KEYS) assert.ok(preload.includes(`"${key}"`), key);
});

test("lists merge entry by entry: what the first window added meanwhile stays (#137 audit)", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tex64-window-prefs-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clock = { now: 1000 };
  const envs = (...names) => JSON.stringify(names.map((name) => ({ name, kind: "math" })));
  const format = (fields) => JSON.stringify({ enabled: true, indentStyle: "spaces-2", customVerbatim: ["code"], ...fields });
  const first = openWindow([
    ["tex64.custom-env-registry", envs("align")], ["tex64.disabled-env-registry", JSON.stringify(["eqnarray"])],
    ["tex64.editor.formatSettings", format({})],
  ], clock);
  const seed = [...first.map];
  const second = openWindow(seed, clock);
  clock.now = 2000;
  second.setItem("tex64.custom-env-registry", envs("align", "cases2"));
  second.setItem("tex64.disabled-env-registry", JSON.stringify([]));
  second.setItem("tex64.editor.formatSettings", format({ indentStyle: "tab" }));
  clock.now = 3000; // later, in the first window
  first.setItem("tex64.custom-env-registry", envs("align", "mymatrix"));
  first.setItem("tex64.editor.formatSettings", format({ customVerbatim: ["code", "minted"] }));
  closeSecond(second, seed, [dir], clock);
  const restarted = startFirst([...first.map], [dir], clock);
  assert.deepEqual(JSON.parse(restarted.getItem("tex64.custom-env-registry")).map(({ name }) => name), ["align", "mymatrix", "cases2"]);
  assert.deepEqual(JSON.parse(restarted.getItem("tex64.disabled-env-registry")), []);
  assert.deepEqual(JSON.parse(restarted.getItem("tex64.editor.formatSettings")),
    { enabled: true, indentStyle: "tab", customVerbatim: ["code", "minted"] });
});

test("a close that did not go ahead, then a preference changed back: nothing of it is applied (#137 audit)", (t) => {
  const { dir, clock, first, second, seed } = scenario(t);
  clock.now = 2000;
  second.setItem("tex64.compileEngine", "uplatex");
  closeSecond(second, seed, [dir], clock); // the quit was cancelled
  clock.now = 2500;
  second.setItem("tex64.compileEngine", "lualatex"); // changed back
  closeSecond(second, seed, [dir], clock); // the real close
  const restarted = startFirst([...first.map], [dir], clock);
  assert.equal(restarted.getItem("tex64.compileEngine"), "lualatex");
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("a record read while it is being written is kept for the next start", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tex64-window-prefs-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const name = `prefs-1000-7-${require("node:crypto").randomUUID()}.json`;
  fs.writeFileSync(path.join(dir, name), '[{"key":"tex64.compileEngine","value":"upla');
  assert.deepEqual(prefs.takePreferenceJournals([dir]), []);
  assert.deepEqual(fs.readdirSync(dir), [name], "not discarded");
  fs.writeFileSync(path.join(dir, name), JSON.stringify([{ key: "tex64.compileEngine", value: "uplatex", at: 5 }]));
  assert.deepEqual(prefs.takePreferenceJournals([dir]), [{ key: "tex64.compileEngine", value: "uplatex", at: 5 }]);
  // written whole: never as a half file under its own name
  const written = prefs.writePreferenceJournal([dir], [{ key: "tex64.compileEngine", value: "xelatex", at: 6 }], { name });
  assert.equal(path.basename(written), name);
  assert.deepEqual(fs.readdirSync(dir), [name]);
});
