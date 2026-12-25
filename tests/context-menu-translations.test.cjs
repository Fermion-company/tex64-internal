"use strict";
// Every right-click menu speaks the UI language: the file tree, the sidebar
// tabs, the editor and the math input. The labels are read from the source, so
// a new item without its translations fails here.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const root = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const transpile = (source) => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2019 },
}).outputText;
// `scope` stands in for the page's globals and for `require`.
const load = (file, scope = {}) => {
  const exported = {};
  new Function("exports", ...Object.keys(scope), transpile(read(file)))(exported, ...Object.values(scope));
  return exported;
};
const loadI18n = () => load("web-src/app/i18n.ts", {
  document: { documentElement: { dataset: {} } },
  localStorage: { setItem() {}, getItem: () => null },
  Text: class {}, Document: class {}, DocumentFragment: class {}, Element: class {},
});

const LOCALES = ["ja", "zh", "ko", "fr", "de", "es"];
// Names, and words these languages share with English.
const SAME = new Set(["Git", "Axiom", "fr:Accent", "fr:Argument", "de:Argument", "de:Integral", "es:Integral"]);
const isTranslated = (locale, english, shown) =>
  Boolean(shown) && (shown !== english || SAME.has(english) || SAME.has(`${locale}:${english}`));

const appSources = () => {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const file = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(file);
      else if (entry.name.endsWith(".ts")) files.push(file);
    }
  };
  walk("web-src/app");
  return [...files, "web-src/main-init.ts"];
};

const uiTextCalls = (node, found = []) => {
  if (ts.isCallExpression(node) && node.expression.getText() === "uiText") {
    found.push(node.arguments.map((argument) => (ts.isStringLiteralLike(argument) ? argument.text : null)));
  }
  node.forEachChild((child) => { uiTextCalls(child, found); });
  return found;
};

// A menu item is an object with a label and one of: type "action" (our own
// menu), contextMenuGroupId (the editor's), onMenuSelect (the math input's).
const menuLabels = () => {
  const items = [];
  for (const file of appSources()) {
    const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
    const visit = (node) => {
      if (ts.isObjectLiteralExpression(node)) {
        const property = (name) => node.properties.find((entry) => entry.name?.getText() === name);
        const label = property("label");
        const type = property("type")?.initializer?.getText() ?? "";
        if (label && (/^"action"/.test(type) || property("contextMenuGroupId") || property("onMenuSelect"))) {
          items.push({
            file,
            text: (label.initializer ?? label.name).getText(),
            calls: label.initializer ? uiTextCalls(label.initializer) : [],
          });
        }
      }
      node.forEachChild(visit);
    };
    visit(source);
  }
  return items;
};

// Labels that are not a uiText() literal at the item itself.
const OTHER_LABELS = {
  path: "a file's own path (the Build target menu)",
  label: "passed in by addWrap: the Text Style items, listed below",
  "revealInFileManagerLabel()": "tests/file-manager-label.test.cjs",
  'aiText("ask_axiom")': "checked below",
  "`${visible ? \"✓ \" : \"\"}${getTabLabel(key)}`": "checked below",
};
const TEXT_STYLES = [["Bold", "太字"], ["Italic", "斜体"], ["Emphasize", "強調"], ["Monospace", "等幅"]];

test("every item of our right-click menus is translated in every UI language", (t) => {
  const i18n = loadI18n();
  t.after(() => i18n.setUiLocale("en"));
  const items = menuLabels();
  const unknown = items.filter((item) => !item.calls.length && !(item.text in OTHER_LABELS));
  assert.deepEqual(unknown.map((item) => `${item.file}: ${item.text}`), [], "labels that go through no translation");
  const editorItems = uiTextCalls(ts.createSourceFile("menu.ts", read("web-src/app/editor-context-menu.ts"), ts.ScriptTarget.Latest, true));
  const labels = [...items.flatMap((item) => item.calls), ...editorItems, ...TEXT_STYLES];
  // The scan really reaches each menu.
  for (const known of ["Copy relative path", "Snippets…", "Resolve comment", "Symbol keyboard", "Text Style"]) {
    assert.ok(labels.some(([english]) => english === known), `${known} was not found in the source`);
  }
  const missing = [];
  for (const locale of LOCALES) {
    i18n.setUiLocale(locale);
    for (const [english, japanese] of labels) {
      assert.ok(english, "a menu label is not a plain string");
      if (!isTranslated(locale, english, i18n.uiText(english, japanese ?? undefined))) missing.push(`${locale}: ${english}`);
    }
  }
  assert.deepEqual([...new Set(missing)], []);
});

test("the sidebar's menu names its tabs in the UI language", (t) => {
  const i18n = loadI18n();
  t.after(() => i18n.setUiLocale("en"));
  const { getTabLabel } = load("web-src/app/config.ts", { require: () => i18n });
  const tabs = ["files", "search", "blocks", "git", "ai"];
  const names = (locale) => { i18n.setUiLocale(locale); return tabs.map((key) => getTabLabel(key)); };
  const english = names("en");
  assert.deepEqual(english, ["Files", "Search", "Math", "Git", "Axiom"]);
  assert.deepEqual(names("ja"), ["ファイル", "検索", "数式", "Git", "Axiom"]);
  for (const locale of LOCALES) {
    names(locale).forEach((name, index) => assert.ok(isTranslated(locale, english[index], name), `${locale}: ${name}`));
  }
});

test("Ask Axiom is translated in every UI language", () => {
  const row = read("web-src/app/ai-i18n.ts").match(/ask_axiom: \{([^}]*)\}/)[1];
  const texts = Object.fromEntries([...row.matchAll(/(\w+): "([^"]*)"/g)].map(([, locale, text]) => [locale, text]));
  for (const locale of LOCALES) assert.ok(isTranslated(locale, texts.en, texts[locale]), `${locale}: ${texts[locale]}`);
});

// ---- The math input: MathLive's own menu --------------------------------

const { STRINGS } = load("web-src/math/fork/src/editor/l10n-strings.ts");
const menuSource = read("web-src/math/fork/src/editor/default-menu.ts");
// Hidden in TeX64 (web-src/app/blocks/mathlive.ts), so never read.
const HIDDEN = /^menu\.(mode|font-style|color|background-color|cut|copy|paste|select-all)/;
const mathKeys = [
  ...[...menuSource.matchAll(/localize\(\s*'(menu\.[^']+)'/g)].map((match) => match[1]),
  ...[...menuSource.matchAll(/id: 'insert-([^']+)'/g)].map((match) => `menu.insert.${match[1]}`).filter((key) => key in STRINGS.en),
].filter((key) => !HIDDEN.test(key));

test("the math input's menu is translated under the name TeX64 gives each language", () => {
  assert.ok(mathKeys.includes("menu.insert") && mathKeys.includes("menu.insert.sum") && mathKeys.includes("menu.array.add row above"));
  const missing = [];
  for (const locale of LOCALES) {
    for (const key of mathKeys) {
      // Headings are left out of TeX64's menu; Japanese never had them.
      if (locale === "ja" && key.includes(".heading-")) continue;
      if (!isTranslated(locale, STRINGS.en[key], STRINGS[locale]?.[key])) missing.push(`${locale}: ${key}`);
    }
  }
  assert.deepEqual(missing, []);
});

test("adding a row above and below, a column left and right, are not swapped", () => {
  const expected = {
    ja: ["上に行を追加", "下に行を追加", "左に列を追加", "右に列を追加"],
    zh: ["在上方添加行", "在下方添加行", "在左侧添加列", "在右侧添加列"],
    ko: ["위에 행 추가", "아래에 행 추가", "왼쪽에 열 추가", "오른쪽에 열 추가"],
    fr: ["Ajouter une Ligne Avant", "Ajouter une Ligne Après", "Ajouter une Colonne Avant", "Ajouter une Colonne Après"],
    de: ["Zeile oberhalb einfügen", "Zeile unterhalb einfügen", "Spalte links einfügen", "Spalte rechts einfügen"],
    es: ["Añadir Línea Antes", "Añadir Línea Después", "Añadir Columna Antes", "Añadir Columna Después"],
  };
  for (const [locale, labels] of Object.entries(expected)) {
    assert.deepEqual(["row above", "row below", "column before", "column after"].map((what) => STRINGS[locale][`menu.array.add ${what}`]), labels, locale);
  }
});

test("the built math input carries these labels", () => {
  const bundle = read("Resources/web/mathlive/mathlive.min.js");
  const escaped = (text) => text.replace(/[^\x20-\x7e]/g, (char) => {
    const code = char.charCodeAt(0);
    return code < 256 ? `\\x${code.toString(16).toUpperCase().padStart(2, "0")}` : `\\u${code.toString(16).toUpperCase().padStart(4, "0")}`;
  });
  for (const locale of LOCALES) {
    for (const key of mathKeys) {
      const text = STRINGS[locale][key];
      if (text) assert.ok(bundle.includes(escaped(text)) || bundle.includes(text), `${locale} ${key}: run npm run mathlive:build`);
    }
  }
});
