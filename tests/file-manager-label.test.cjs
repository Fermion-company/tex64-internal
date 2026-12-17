"use strict";
// "Show in Finder" on macOS, "Show in File Explorer" on Windows
// (tex64-internal #135): the label in every UI language
// (web-src/app/file-manager-label.ts over web-src/app/i18n.ts), and that
// nothing else writes the label itself.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const transpile = (file) => ts.transpileModule(fs.readFileSync(require.resolve(file), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2019 },
}).outputText;
// `scope` stands in for the page's globals and for `require`.
const load = (file, scope) => {
  const exported = {};
  new Function("exports", ...Object.keys(scope), transpile(file))(exported, ...Object.values(scope));
  return exported;
};

// i18n.ts touches the page only when the language changes: nothing to translate here.
const i18n = load("../web-src/app/i18n.ts", {
  document: { documentElement: { dataset: {} } },
  localStorage: { setItem() {}, getItem: () => null },
  Text: class {}, Document: class {}, DocumentFragment: class {}, Element: class {},
});
const labelOn = (platform) => load("../web-src/app/file-manager-label.ts", {
  require: () => i18n,
  navigator: { platform },
}).revealInFileManagerLabel;

const LABELS = {
  en: ["Show in Finder", "Show in File Explorer"],
  ja: ["Finderで表示", "エクスプローラーで表示"],
  zh: ["在 Finder 中显示", "在文件资源管理器中显示"],
  ko: ["Finder 에서 보기", "파일 탐색기에서 보기"],
  fr: ["Afficher dans le Finder", "Afficher dans l’Explorateur de fichiers"],
  de: ["Im Finder anzeigen", "Im Datei-Explorer anzeigen"],
  es: ["Mostrar en Finder", "Mostrar en el Explorador de archivos"],
};

test("the label names Finder on macOS and File Explorer on Windows, in every language", (t) => {
  t.after(() => i18n.setUiLocale("en"));
  const onMac = labelOn("MacIntel");
  const onWindows = labelOn("Win32");
  for (const [locale, [finder, explorer]] of Object.entries(LABELS)) {
    i18n.setUiLocale(locale);
    assert.equal(onMac(), finder, `${locale} on macOS`);
    assert.equal(onWindows(), explorer, `${locale} on Windows`);
  }
});

test("a platform can be named instead of read from the page", () => {
  const label = labelOn("MacIntel");
  assert.equal(label("Win32"), "Show in File Explorer");
  assert.equal(label("MacIntel"), "Show in Finder");
});

test("only file-manager-label.ts writes the label; the notice and the file tree ask it", () => {
  const root = path.join(__dirname, "../web-src");
  const sources = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.name.endsWith(".ts")) sources.push(file);
    }
  };
  walk(root);
  const own = new Set(["file-manager-label.ts", "i18n.ts"]);
  const writers = sources.filter((file) => !own.has(path.basename(file)) &&
    /uiText\(\s*["']Show in (Finder|File Explorer)["']/.test(fs.readFileSync(file, "utf8")));
  assert.deepEqual(writers.map((file) => path.relative(root, file)), []);
  for (const asker of ["main-init.ts", "app/file-tree-ui.ts"]) {
    assert.match(fs.readFileSync(path.join(root, asker), "utf8"), /\brevealInFileManagerLabel\(\)/, asker);
  }
});
