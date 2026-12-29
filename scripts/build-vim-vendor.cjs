#!/usr/bin/env node
// Bundles monaco-vim (MIT) into one IIFE: Resources/web/vendor/vim.js, exposed
// as window.TeX64Vim. The renderer loads the file only when Vim key bindings
// are switched on. monaco-vim imports monaco-editor as ES modules; this app
// loads Monaco as an AMD global, so both imports are aliased to shims over
// window.monaco, which exists by the time the file is loaded.
const path = require("node:path");
const fs = require("node:fs");
const projectRoot = path.resolve(__dirname, "..");
const esbuild = path.join(projectRoot, "web-src", "math", "fork", "node_modules", "esbuild");
const outFile = path.join(projectRoot, "Resources", "web", "vendor", "vim.js");
const workDir = path.join(projectRoot, "node_modules", ".cache", "tex64-vim-vendor");
fs.mkdirSync(workDir, { recursive: true });

const apiShim = path.join(workDir, "monaco-shim.cjs");
fs.writeFileSync(apiShim, `module.exports = globalThis.monaco;\n`);

// Monaco's own ShiftCommand is not part of its public API. This one covers what
// monaco-vim asks of it: one line in or out by one indent, as one command.
const shiftShim = path.join(workDir, "shift-command.cjs");
fs.writeFileSync(shiftShim, `
class ShiftCommand {
  constructor(range, options) { this.range = range; this.options = options; }
  getEditOperations(model, builder) {
    const line = this.range.startLineNumber;
    const text = model.getLineContent(line);
    const size = this.options.indentSize || this.options.tabSize || 2;
    const { Range } = globalThis.monaco;
    this.selectionId = builder.trackSelection(this.range);
    if (!this.options.isUnshift) {
      if (text) builder.addEditOperation(new Range(line, 1, line, 1), this.options.insertSpaces ? " ".repeat(size) : "\\t");
      return;
    }
    const indent = new RegExp("^(\\\\t| {1," + size + "})").exec(text);
    if (indent) builder.addEditOperation(new Range(line, 1, line, indent[0].length + 1), "");
  }
  computeCursorState(model, helper) { return helper.getTrackedSelection(this.selectionId); }
}
module.exports = { ShiftCommand };
`);

const entryPath = path.join(workDir, "entry.js");
fs.writeFileSync(entryPath, `export { initVimMode, VimMode } from "monaco-vim";\n`);

if (!fs.existsSync(esbuild)) {
  console.error(`[vim:vendor] esbuild not found at ${esbuild}. Run npm run mathlive:build once.`);
  process.exit(1);
}
require(esbuild).buildSync({
  entryPoints: [entryPath],
  bundle: true,
  minify: true,
  format: "iife",
  globalName: "TeX64Vim",
  platform: "browser",
  target: "es2019",
  legalComments: "none",
  // One path for both of the package's own conditions: its CommonJS build
  // would bring a second copy.
  mainFields: ["module", "main"],
  alias: {
    "monaco-editor/esm/vs/editor/editor.api": apiShim,
    "monaco-editor/esm/vs/editor/common/commands/shiftCommand": shiftShim,
  },
  outfile: outFile,
  absWorkingDir: projectRoot,
  nodePaths: [path.join(projectRoot, "node_modules")],
  logLevel: "warning",
});
console.log(`[vim:vendor] wrote ${path.relative(projectRoot, outFile)} (${(fs.statSync(outFile).size / 1024).toFixed(0)} KB)`);
