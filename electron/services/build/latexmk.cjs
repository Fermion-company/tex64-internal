const fs = require("fs");
const path = require("path");
const { activeTexSource } = require("../tex-build-target.cjs");

// Jump and the realtime preview both read SyncTeX. While the realtime preview
// is running, a profile argument that switches SyncTeX off is dropped, so the
// default `-synctex=1` above stays in force.
const keepSynctexForLive = (extraArgs, liveActive) => {
  let live = false;
  try { live = typeof liveActive === "function" && liveActive() === true; } catch { live = false; }
  if (!live) return extraArgs;
  return extraArgs.filter((arg) => !/^--?synctex=(?:0|-?0+)$/.test(String(arg)));
};

const appendLatexmkTrace = ({ command, args, cwd, result }) => {
  const tracePath = String(process.env.TEX64_LATEXMK_TRACE_FILE ?? "").trim();
  if (!tracePath || !path.isAbsolute(tracePath)) return;
  try {
    const header = JSON.stringify({
      at: new Date().toISOString(),
      command,
      args,
      cwd,
      status: result?.status ?? null,
      cancelled: result?.cancelled === true,
      timedOut: result?.timedOut === true,
    });
    fs.appendFileSync(tracePath, `${header}\n${result?.output ?? ""}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  } catch (error) {
    console.warn("[build] Could not write latexmk trace:", error?.message ?? error);
  }
};

// TeX wraps its log at 79 columns, which cuts long file paths in two and leaves the
// problem list with half a path. A wide line keeps "path:line: message" whole.
const unwrapTexLog = (env) => {
  if (!env.max_print_line) env.max_print_line = "10000";
  return env;
};

const prependKpathseaSearchPath = (env, name, directories) => {
  const entries = directories
    .filter(Boolean)
    .map((directory) => `${path.resolve(directory).split(path.sep).join("/")}//`);
  const existing = typeof env[name] === "string" ? env[name] : "";
  // A trailing empty entry asks kpathsea to keep its built-in default paths.
  env[name] = [...new Set(entries), existing].join(path.delimiter);
};

// latexmk reads any argument that starts with "-" as an option, so a file
// named "-pdflatex=cmd;#.tex" (from an imported zip, say) would set its
// commands. Such a name goes as ./name.
const fileArgument = (fileName) => (String(fileName).startsWith("-") ? `./${fileName}` : fileName);

// TeX looks for `../name` and `./name` from the folder it runs in (and from the
// output folder), never along TEXINPUTS.
const NAMED_FILES_RE =
  /\\(?:documentclass|documentstyle|LoadClass|usepackage|RequirePackage)\s*(?:\[([^\]]*)\])?\s*\{([^{}]*)\}|\\(?:input|include|subfile|subfileinclude|InputIfFileExists|includegraphics|bibliography|addbibresource)\s*(?:\[[^\]]*\])?\s*\{([^{}]*)\}/g;
const NAME_EXTENSIONS = ["", ".tex", ".cls", ".sty", ".bib", ".pdf", ".png", ".jpg", ".jpeg", ".eps"];

/** Whether the main file has to be typeset in its own folder: it names a file
 * that way which is there from its folder, not from the workspace. A chapter
 * of a book in subfiles names the book so. */
const runsInOwnFolder = (rootPath, mainFileName) => {
  const folder = path.dirname(path.resolve(rootPath, mainFileName));
  if (folder === path.resolve(rootPath)) return false;
  let source;
  try { source = activeTexSource(fs.readFileSync(path.resolve(rootPath, mainFileName), "utf8")); } catch { return false; }
  const there = (base, name) => NAME_EXTENSIONS.some((extension) => {
    try { return fs.statSync(path.resolve(base, name + extension)).isFile(); } catch { return false; }
  });
  let own = false;
  for (const [, option, declared, read] of source.matchAll(NAMED_FILES_RE)) {
    const book = declared?.trim() === "subfiles" ? option : null;
    for (const name of (book ?? read ?? declared).split(",").map((part) => part.trim())) {
      if (!/^\.\.?\//.test(name) || !there(folder, name)) continue;
      if (book) return true;
      if (there(rootPath, name)) return false;
      own = true;
    }
  }
  return own;
};

module.exports = (BuildService) => {
  BuildService.prototype.runLatexmk = async function (rootPath, mainFileName, engine, options = {}) {
    const latexmkPath = this.findLatexmk();
    if (!latexmkPath) {
      throw new Error("latexmk not found");
    }

    let engineFlag = "-lualatex";
    // `-pdfdvi` alone runs latex and dvipdf; upLaTeX's commands are named
    // here instead of relying on the user's own latexmkrc.
    const engineArgs = [];
    if (engine === "pdflatex") {
      engineFlag = "-pdf";
    } else if (engine === "xelatex") {
      engineFlag = "-xelatex";
    } else if (engine === "uplatex") {
      engineFlag = "-pdfdvi";
      engineArgs.push(
        "-latex=uplatex",
        "-e", "$bibtex=q/upbibtex %O %S/",
        "-e", "$dvipdf=q/dvipdfmx %O -o %D %S/",
        "-e", "$makeindex=q/mendex %O -o %D %S/",
      );
    }

    const args = [];
    args.push("-g");
    const outDir =
      typeof options?.outDir === "string" && options.outDir.trim() ? options.outDir.trim() : null;
    const hasExplicitOutDirArg = options?.hasExplicitOutDirArg === true;
    // Only the staged run, whose output folder can be named from anywhere.
    const ownFolder = options?.stagedOutput === true && !hasExplicitOutDirArg && !!outDir &&
      runsInOwnFolder(rootPath, mainFileName);
    if (ownFolder) args.push("-cd", `-outdir=${path.resolve(rootPath, outDir)}`);
    else if (!hasExplicitOutDirArg && outDir) args.push(`-outdir=${outDir}`);
    args.push(
      engineFlag,
      ...engineArgs,
      "-synctex=1",
      "-interaction=nonstopmode",
      "-halt-on-error",
      "-file-line-error",
      ...keepSynctexForLive(Array.isArray(options?.extraArgs) ? options.extraArgs : [], this.liveActive),
      fileArgument(mainFileName)
    );
    const env = unwrapTexLog({ ...process.env });
    env.PATH = this.extendPath(env.PATH);
    if (options?.stagedOutput === true) {
      const sourceDir = path.dirname(path.resolve(rootPath, mainFileName));
      prependKpathseaSearchPath(env, "TEXINPUTS", [sourceDir, rootPath]);
      prependKpathseaSearchPath(env, "BIBINPUTS", [sourceDir, rootPath]);
      prependKpathseaSearchPath(env, "BSTINPUTS", [sourceDir, rootPath]);
    }
    const result = await this.runProcess(latexmkPath, args, rootPath, env);
    appendLatexmkTrace({ command: latexmkPath, args, cwd: rootPath, result });
    return result;
  };

  BuildService.prototype.runLatexmkClean = async function (
    rootPath,
    mainFileName,
    options = {}
  ) {
    const latexmkPath = this.findLatexmk();
    if (!latexmkPath) {
      throw new Error("latexmk not found");
    }
    const args = [];
    args.push(options.deep === true ? "-C" : "-c");
    const outDir =
      typeof options?.outDir === "string" && options.outDir.trim() ? options.outDir.trim() : null;
    const hasExplicitOutDirArg = options?.hasExplicitOutDirArg === true;
    if (!hasExplicitOutDirArg && outDir) {
      args.push(`-outdir=${outDir}`);
    }
    args.push(...(Array.isArray(options?.extraArgs) ? options.extraArgs : []), fileArgument(mainFileName));
    const env = unwrapTexLog({ ...process.env });
    env.PATH = this.extendPath(env.PATH);
    const result = await this.runProcess(latexmkPath, args, rootPath, env);
    return result;
  };
};
