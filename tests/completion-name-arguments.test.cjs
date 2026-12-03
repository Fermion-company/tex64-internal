"use strict";
// tex64-internal #134: user snippets in arguments. The only change from
// v0.1.34 is the text a link shows (\href{url}{…}, \hyperref[label]{…}); every
// other context keeps v0.1.34's answer. The table is the audit's 60 contexts
// (testing/issues-20261129/audit/cc-compare.mjs).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const load = () => {
  const source = fs.readFileSync(path.join(__dirname, "../web-src/app/completion-context.ts"), "utf8");
  const exports = {};
  new Function("exports", ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText)(exports);
  return exports;
};

// v0.1.34 (3364baa3 web-src/app/completion-context.ts), as it was.
const V0134_COMMANDS = ["begin", "end", "[A-Za-z]*ref", "[A-Za-z]*cite[A-Za-z]*", "input", "include", "includeonly",
  "includegraphics", "includepdf", "includestandalone", "subfile", "import", "subimport", "inputfrom", "subinputfrom",
  "includefrom", "subincludefrom", "bibliography", "addbibresource", "lstinputlisting", "verbatiminput", "inputminted"];
const v0134 = new RegExp(`\\\\(?:${V0134_COMMANDS.join("|")})\\*?(?:\\[[^\\]]*\\])*(?:\\{[^{}]*\\})*\\{[^{}]*$`);

const CONTEXTS = [
  "\\href{https://e.com}{it", "\\hyperref[sec:a]{it", "\\hyperref{it", "\\hyperref{u}{c}{n}{it", "\\href{it", "\\href[opt]{it",
  "\\begin{it", "\\begin{tabular}{it", "\\begin{tabular}{l", "\\begin{minipage}[t]{it", "\\begin{tcolorbox}[title=it", "\\begin{figure}[it",
  "\\begin{frame}{it", "\\begin{theorem}[it", "\\end{it",
  "\\label{it", "\\ref{it", "\\eqref{it", "\\cref{a,it", "\\cite{it", "\\cite[p.~3]{it", "\\cite[see][p.~3]{it", "\\cites{a}{it", "\\cites(pre)(post)[a]{b}[c]{it", "\\textcite{a} it",
  "\\includegraphics{it", "\\includegraphics[width=3cm]{it", "\\includegraphics[width=it", "\\input{it", "\\include{it", "\\import{it", "\\import{d/}{it", "\\import{d/}{f}{it", "\\subfile{it",
  "\\bibliography{it", "\\addbibresource{it", "\\includepdf[pages=-]{it", "\\lstinputlisting[language=C]{it",
  "\\ref{a}{it", "\\nameref{a} it", "\\pageref{it", "\\autoref{it", "\\hyperref[it", "\\footref{it", "\\Cref{it",
  "\\textbf{it", "\\section{it", "\\url{it", "\\usepackage{it", "\\documentclass{it", "\\bibliographystyle{it", "\\newcommand{\\foo}{it", "\\setcounter{it",
  "\\pref{it", "\\includeonly{a,it", "\\citeauthor{it", "\\nocite{it", "\\input{a}{it", "\\includegraphics{a}{it", "\\end{tabular}{it",
];
const NOW_OFFERED = new Set(["\\href{https://e.com}{it", "\\hyperref[sec:a]{it"]);

test("snippets are left out where v0.1.34 left them out, except the text of a link", () => {
  const { isNameArgumentContext } = load();
  assert.equal(CONTEXTS.length, 60);
  const differences = CONTEXTS.filter((context) => isNameArgumentContext(context) !== v0134.test(context));
  assert.deepEqual(differences, [...NOW_OFFERED]);
  for (const context of NOW_OFFERED) assert.equal(isNameArgumentContext(context), false, context);
  // and in particular (#134 audit)
  for (const context of ["\\begin{tabular}{it", "\\begin{frame}{it", "\\ref{a}{it", "\\input{a}{it", "\\includegraphics{a}{it",
    "\\end{tabular}{it", "\\hyperref{u}{c}{n}{it", "\\import{d/}{f}{it", "\\import{d/}{it", "\\href{it", "\\href{a}{b}{it"]) {
    assert.equal(isNameArgumentContext(context), true, context);
  }
});
