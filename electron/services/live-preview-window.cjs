"use strict";

/**
 * Realtime preview of one chapter of a long document.
 *
 * Past the length Live is offered for (live-preview-page-limit.cjs) a
 * document whose body reads its chapters from files keeps Live for the file
 * being edited: the engine is given the real root with every other chapter
 * file replaced by an empty one, so it typesets a document of chapter size.
 * The file before the chapter carries the state the chapter starts from in
 * the whole document: every LaTeX counter, and the page number its first
 * page has in the last Build.
 *
 * That state is read from one extra run of the whole document (the probe):
 * LuaLaTeX in draft mode, with the Build's auxiliary files so that it breaks
 * pages as the Build did, and a hook that writes the counters down whenever
 * a file is read. It is kept per Build paper under the project's .tex64.
 *
 * Measured on a 389-page book (16 GB Mac): the chapter alone compiles in
 * 25 s against 100 s and more for the book, and its pages break exactly as
 * in the Build.
 *
 * A book no Build has left a paper of would be opened whole before anyone
 * knew its length (5 minutes and no page for a 435-page book, and then the
 * limit). It is told by the text of its chapters (isLong), and the chapter in
 * front starts from the headings before it until the first Build.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");

const PROBE_RECORD_EXT = ".t64w";
const OWN_SHEET = "texsfwindow@own";
const PROBE_TIMEOUT_MS = 30 * 60_000;
const UNIT_RE = /^\s*\\(subfile|include|input)\s*\{([^{}]+)\}\s*$/;
const NESTED_RE = /\\(?:subfile|include|input)\s*\{\s*(?:\\subfix\s*\{([^{}]+)\}\s*|([^{}]+))\}/g;
// What a Build leaves that only a viewer or a build tool reads.
const NOT_AUXILIARY_RE = /\.(?:pdf|synctex(?:\.gz)?|log|fls|fdb_latexmk|tex|sty|cls|xdv|dvi)$/i;

// Written when a file is read after \begin{document}:
//   F{path}{file}{counter}{value}{counter}{value}…   every counter, at that point,
//                                and as `texsfwindow@own` the sheet that what was read
//                                before it ends on (0: not known, floats are still to come)
//   P{path}{file}{page}{sheet}   where the first paragraph after it was shipped:
//                                the page counter and the sheet's place in the paper
//   E{sheets}                    the length of the paper
// One line, no `%` and no space that could reach the page: the same code is
// read from a file by the probe and from the command line by a Build
// (buildRecordArgs). Nothing is opened or named before \begin{document}, so
// the job keeps the name of the document.
//
// No quote of any kind either: latexmk hands the command line to a shell
// inside double quotes (Lua strings are written [[…]]).
//
// It must not change what is typeset. A \write at the start of a paragraph
// did (LuaTeX-ja spaces a paragraph's first character by what stands before
// it; a 389-page book came out with other line breaks). So the first
// paragraph after a file is read only sets a LuaTeX attribute, which puts
// nothing in any list, and each shipout looks for that attribute in its
// page.
const PROBE_LUA = "texsfwindow={names={},pending={}}" +
  "function texsfwindow.scan(h,a,f)for n in node.traverse(h)do local v=node.has_attribute(n,a)" +
  "if v and texsfwindow.pending[v]then f[v]=true end " +
  "if n.id==node.id([[hlist]])or n.id==node.id([[vlist]])then texsfwindow.scan(n.head,a,f)end end end " +
  "function texsfwindow.ship(b)if next(texsfwindow.pending)==nil then return end " +
  "local f={}texsfwindow.scan(tex.box[b].head,luatexbase.attributes.texsfwindowattr,f)" +
  "for v in pairs(f)do texsfwindow.pending[v]=nil " +
  String.raw`tex.sprint([[\string\texsfwindowpage{]])tex.sprint(-2,texsfwindow.names[v][1])tex.sprint([[}{]])` +
  "tex.sprint(-2,texsfwindow.names[v][2])tex.sprint([[}]])end end";
const PROBE_TEX = String.raw`\makeatletter\@ifundefined{AddToHookNext}{}{\@ifundefined{ReadonlyShipoutCounter}{}{\@ifundefined{directlua}{}{` +
  String.raw`\directlua{${PROBE_LUA}}` +
  String.raw`\def\texsfwindow@elt#1{{#1}{\the\csname c@#1\endcsname}}` +
  // (no `#` inside \AtBeginDocument: hook code keeps it for its own arguments)
  String.raw`\def\texsfwindowpage#1#2{\immediate\write\texsfwindow{P{#1}{#2}{\the\c@page}{\the\numexpr\ReadonlyShipoutCounter+1\relax}}}` +
  String.raw`\AtBeginDocument{\newwrite\texsfwindow\newattribute\texsfwindowattr\newcount\texsfwindowcount` +
  String.raw`\immediate\openout\texsfwindow=\jobname${PROBE_RECORD_EXT}\relax` +
  String.raw`\AddToHook{file/before}{\begingroup\let\@elt\texsfwindow@elt` +
  String.raw`\immediate\write\texsfwindow{F{\detokenize\expandafter{\CurrentFilePath}}{\detokenize\expandafter{\CurrentFile}}\cl@@ckpt` +
  String.raw`{${OWN_SHEET}}{\ifx\@deferlist\@empty\the\numexpr\ReadonlyShipoutCounter+\ifhmode1\else\ifdim\pagetotal>\z@1\else0\fi\fi\relax\else0\fi}}\endgroup` +
  String.raw`\global\advance\texsfwindowcount1\relax` +
  String.raw`\directlua{texsfwindow.names[\the\texsfwindowcount]={[==[\detokenize\expandafter{\CurrentFilePath}]==],[==[\detokenize\expandafter{\CurrentFile}]==]}}` +
  String.raw`\edef\texsfwindow@next{\noexpand\AddToHookNext{para/begin}{\global\texsfwindowattr=\the\texsfwindowcount\relax` +
  String.raw`\noexpand\directlua{texsfwindow.pending[\the\texsfwindowcount]=true}}}\texsfwindow@next}` +
  String.raw`\AddToHook{shipout/before}{\directlua{texsfwindow.ship(\number\ShipoutBox)}}` +
  String.raw`\AddToHook{enddocument/afterlastpage}{\immediate\write\texsfwindow{E{\the\ReadonlyShipoutCounter}}}}}}}\makeatother`;

const BRACED = String.raw`\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\}`;
const LABELLED = String.raw`(?:\s*\\label\s*\{[^{}]*\})*`;
const headingRe = (names) => new RegExp(String.raw`\\(${names})(\*?)\s*(?:\[[^\[\]]*\]\s*)?${BRACED}${LABELLED}`, "g");
// What a root prints itself, by the pages it is on: the front of the book, a
// part (a page of its own, before the next file is read), and a heading whose
// text is the file after it.
const FRONT_RE = /\\(?:maketitle|tableofcontents|listof[a-z]+)(?![A-Za-z@])|\\begin\s*\{(titlepage|abstract)\}[\s\S]*?\\end\s*\{\1\}/g;
const PART_RE = headingRe("part");
const HEADING_RE = headingRe("chapter|section|subsection");

/** The root's body between its chapters: [[from, to]], one before each unit and one after the last. */
const rootSegments = (rootText, units) => {
  const begin = /^[^%\n]*\\begin\s*\{document\}/m.exec(rootText);
  if (!begin) return [];
  const segments = [];
  let from = begin.index + begin[0].length, at = rootText.indexOf("\n", from) + 1;
  while (at > 0 && segments.length < units.length) {
    const end = rootText.indexOf("\n", at) < 0 ? rootText.length : rootText.indexOf("\n", at);
    const match = UNIT_RE.exec(stripComment(rootText.slice(at, end)));
    if (match?.[1] === units[segments.length].command && match[2].trim() === units[segments.length].name) {
      segments.push([from, at]);
      from = end;
    }
    if (end === rootText.length) break;
    at = end + 1;
  }
  segments.push([from, rootText.length]);
  return segments;
};

/**
 * The root's text for the window of `units[index]`. What the root prints
 * itself elsewhere in the book is on sheets the Build paper has, and is
 * blanked, letter for letter: every line and offset of the root stays where
 * it is. The index at its end (it would hold the chapter's entries alone) is
 * blanked in every window: the engine reads the command from the root's text.
 */
const windowRootText = (rootText, units = [], index = 0) => {
  const text = rootText.replace(/\\printindex(?![A-Za-z@]|\s*\[)/g, "\\relax     ");
  const segments = rootSegments(text, units);
  if (segments.length !== units.length + 1) return text;
  const blank = (all) => all.replace(/[^\n]/g, " ");
  let out = text.slice(0, segments[0][0]);
  segments.forEach(([from, to], at) => {
    let part = text.slice(from, to);
    if (at !== index || at > 0) part = part.replace(FRONT_RE, blank);
    if (at !== index + 1 && (at !== index || at > 0)) part = part.replace(PART_RE, blank);
    if (at !== index && !(at === units.length && index === at - 1)) part = part.replace(HEADING_RE, blank);
    out += part + (at < units.length ? text.slice(to, segments[at + 1][0]) : "");
  });
  return out;
};

/** The headings the root itself has before `units[index]`, counted: they are set in its window. */
const headingsBefore = (rootText, units, index) => {
  const segment = rootSegments(rootText, units)[index];
  const counts = new Map();
  if (segment) {
    const text = rootText.slice(...segment).split("\n").map(stripComment).join("\n");
    for (const [, name, star] of text.matchAll(HEADING_RE)) if (!star) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts;
};

const stripComment = (line) => {
  for (let i = 0; i < line.length; i++) {
    if (line[i] !== "%") continue;
    let slashes = 0;
    for (let j = i - 1; j >= 0 && line[j] === "\\"; j--) slashes++;
    if (slashes % 2 === 0) return line.slice(0, i);
  }
  return line;
};

const withTexExtension = (name) => (/\.[A-Za-z0-9]+$/.test(name) ? name : `${name}.tex`);

/** The chapter files a root reads on lines of their own, in order. */
const rootUnits = (rootPath, rootText) => {
  const begin = rootText.search(/^[^%\n]*\\begin\s*\{document\}/m);
  if (begin < 0) return [];
  const units = [];
  const seen = new Set();
  for (const line of rootText.slice(begin).split("\n").slice(1)) {
    const visible = stripComment(line);
    if (/\\end\s*\{document\}/.test(visible)) break;
    const match = UNIT_RE.exec(visible);
    if (!match) continue;
    const filePath = path.resolve(path.dirname(rootPath), withTexExtension(match[2].trim()));
    // a file read twice has no single place in the document
    if (seen.has(filePath)) return [];
    seen.add(filePath);
    units.push({ command: match[1], name: match[2].trim(), filePath });
  }
  return units.length >= 2 ? units : [];
};

/** A chapter file with nothing in it but `inner`, read the way its command reads it. */
const hollowUnit = (unit, text, inner = "") => {
  if (unit.command !== "subfile" || typeof text !== "string") return inner ? `${inner}\n` : "";
  const begin = /^[^%\n]*\\begin\s*\{document\}/m.exec(text);
  if (!begin) return inner ? `${inner}\n` : "";
  return `${text.slice(0, begin.index + begin[0].length)}\n${inner ? `${inner}\n` : ""}\\end{document}\n`;
};

/**
 * The \newlabel lines of a Build's .aux, with those of the .aux files it reads
 * (one per \include), and the values a class left there of the whole document
 * (\gdef\name{…}: how many chapters it has, say). The .aux of a chapter set by
 * itself has them of that chapter. The kernel's own (\@abspage@last) are of the
 * run that reads them, and what is made of commands (a table's column widths)
 * of the place it was written for.
 */
const buildLabels = (auxPath, readText = readTextOrNull) => {
  const lines = [];
  const collect = (file, depth) => {
    const text = readText(file);
    if (typeof text !== "string") return;
    for (const line of text.split("\n")) {
      if (/^\\(?:newlabel\{|gdef ?\\(?!@)[A-Za-z@]+ ?\{[^#\\]*$)/.test(line) && bracesBalanced(line)) lines.push(line);
      const read = depth < 2 ? /^\\@input\{([^{}]+\.aux)\}\s*$/.exec(line) : null;
      if (read) collect(path.resolve(path.dirname(auxPath), read[1]), depth + 1);
    }
  };
  collect(auxPath, 0);
  return lines;
};

const bracesBalanced = (line) => {
  let depth = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\") { i++; continue; }
    if (line[i] === "{") depth++;
    else if (line[i] === "}" && --depth < 0) return false;
  }
  return depth === 0;
};

// The file of labels defines only those the document does not have yet. The
// definition sits in the file, not in the chapter's text: no `#` reaches the
// engine's blocks.
const LABELS_HEAD = String.raw`\makeatletter
\def\newlabel#1#2{\@ifundefined{r@#1}{\global\@namedef{r@#1}{#2}}{}}`;

// A path LaTeX can read inside \input{…} as it stands.
const texReadablePath = (filePath) => !/[%#{}\\~^&$"]/.test(filePath);

/**
 * The state a chapter starts from, as one line of LaTeX. `labelsPath` is a
 * file of the Build's \newlabel lines: the numbers and pages of every other
 * chapter, as of that Build. A label the document has defined itself (from
 * its own run) keeps its own value; a value of the whole document does not.
 */
const seedText = (seed, labelsPath = null) => {
  const labels = labelsPath && texReadablePath(labelsPath)
    ? `\\begingroup\\input{${labelsPath}}\\endgroup`
    : "";
  const counters = seed.counters.filter(([name]) => name !== "page" && /^[A-Za-z0-9@:._*-]+$/.test(name))
    .map(([name, value]) => `\\ifcsname c@${name}\\endcsname\\setcounter{${name}}{${value}}\\fi`);
  return `${labels}\\clearpage\\setcounter{page}{${seed.page}}${counters.join("")}${seed.replay ?? ""}`;
};

const braceGroups = (line, from) => {
  const groups = [];
  let depth = 0;
  let start = -1;
  for (let i = from; i < line.length; i++) {
    if (line[i] === "{") { if (depth === 0) start = i + 1; depth++; }
    else if (line[i] === "}") { depth--; if (depth === 0) groups.push(line.slice(start, i)); if (depth < 0) break; }
  }
  return groups;
};

/** The probe's record: for each file, the counters it was read with and where its first paragraph went. */
const parseProbeRecord = (text, rootDir) => {
  const files = new Map();
  let sheets = null;
  const keyOf = (dir, file) => path.resolve(rootDir, dir.trim(), withTexExtension(file.trim()));
  for (const line of String(text ?? "").split("\n")) {
    const groups = braceGroups(line, 1);
    if (line[0] === "E") sheets = Number(groups[0]);
    if (line[0] !== "F" && line[0] !== "P") continue;
    if (groups.length < 2 || !groups[1].trim()) continue;
    const key = keyOf(groups[0], groups[1]);
    if (line[0] === "F") {
      // the first read of a file is its place in the document
      if (files.has(key)) continue;
      const entry = { counters: [], page: null, sheet: null };
      for (let i = 2; i + 1 < groups.length; i += 2) {
        const value = Number(groups[i + 1]);
        if (!Number.isInteger(value)) continue;
        if (groups[i] === OWN_SHEET) entry.own = value;
        else entry.counters.push([groups[i], value]);
      }
      files.set(key, entry);
    } else {
      const entry = files.get(key);
      const page = Number(groups[2]);
      const sheet = Number(groups[3]);
      if (entry && entry.page === null && Number.isInteger(page) && Number.isInteger(sheet)) {
        entry.page = page;
        entry.sheet = sheet;
      }
    }
  }
  return { files, sheets: Number.isInteger(sheets) ? sheets : null };
};

/**
 * The overlays that leave only `units[index]` in the document.
 * `seeds` maps a unit's file to { counters, page }; the first unit needs none.
 */
const windowOverlays = ({ units, index, seeds, readText, labelsPath = null, rootText = "", contents = null }) => {
  const overlays = new Map();
  let seed = index > 0 ? seeds.get(units[index].filePath) : null;
  if (index > 0 && !seed) return null;
  const set = seed && headingsBefore(rootText, units, index);
  // (counted once more as the window sets them)
  if (set?.size) seed = { ...seed, counters: seed.counters.map(([name, value]) => [name, value - (set.get(name) ?? 0)]) };
  units.forEach((unit, at) => {
    if (at === index) return;
    const inner = at === index - 1 ? seedText(seed, labelsPath) + (contents?.before ?? "") : at === index + 1 ? contents?.after ?? "" : "";
    overlays.set(unit.filePath, hollowUnit(unit, readText(unit.filePath), inner));
  });
  return overlays;
};

const CONTENTS = ["toc", "lof", "lot"];
const PRINTS_CONTENTS_RE = /\\(?:tableofcontents|listof[a-z]+)(?![A-Za-z@])/;

/**
 * The lines of the Build's contents files (.toc, .lof, .lot) that are of the
 * chapters before `units[index]` and after it: { ext: [before, after] }. The
 * lines are in the order of the book, and the number each ends on is a page.
 */
const contentsAround = ({ units, index, seeds, rootPath, readText }) => {
  const around = {};
  for (const ext of CONTENTS) {
    const text = readText(rootPath.replace(/\.tex$/i, `.${ext}`));
    if (typeof text !== "string") continue;
    const sides = [[], []];
    let at = 0;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      const page = /^\\contentsline\s*\{/.test(line) ? Number(braceGroups(line, 0)[2]) : NaN;
      while (Number.isInteger(page)) {
        const next = units.findIndex((unit, i) => i > at && seeds.has(unit.filePath));
        if (next < 0 || page < seeds.get(units[next].filePath).page) break;
        at = next;
      }
      if (at !== index) sides[at < index ? 0 : 1].push(line);
    }
    around[ext] = sides.map((lines) => lines.join("\n"));
  }
  return around;
};

/**
 * The sheets of the Build paper that stand before and after `units[index]`:
 * 1…before, and afterFrom…pages. The chapter itself (with whatever the root
 * prints before the first chapter) is what the engine typesets.
 */
const outerSheets = ({ units, index, seeds, paper, rootPath, rootText = "" }) => {
  const before = index > 0 ? (seeds.get(units[index].filePath)?.sheet ?? 0) - 1 : 0;
  const later = units.slice(index + 1).map((unit) => seeds.get(unit.filePath));
  if (endsWithIndex(rootText)) later.push(seeds.get(indexPath(rootPath)));
  const next = later.find((seed) => Number.isInteger(seed?.sheet));
  let afterFrom = next?.sheet ?? paper.pages + 1;
  if (before < 0 || afterFrom <= before || afterFrom > paper.pages + 1) return null;
  if (next && next === later[0]) afterFrom = Math.max(Math.min(afterFrom, before + 2), afterFrom - sheetsAhead(next));
  return { pdfPath: rootPath.replace(/\.tex$/i, ".pdf"), pages: paper.pages, before, afterFrom };
};

// The index the root prints last is no part of the chapter before it.
const indexPath = (rootPath) => rootPath.replace(/\.tex$/i, ".ind");
const endsWithIndex = (rootText) =>
  /\\printindex\s*\}*\s*\\end\s*\{document\}/.test(rootText.split("\n").map(stripComment).join("\n"));

/** How many sheets a file puts out before the one its first paragraph is on:
 * the blank one a part or a chapter leaves to begin on a right-hand page. The
 * window of the chapter before has none of them. A record of an earlier
 * version has the page numbers alone: two on from the page under way when the
 * file was read, and a right-hand one, is that blank sheet. */
const sheetsAhead = ({ own, sheet, page, counters }) => {
  if (Number.isInteger(own)) return own > 0 ? Math.max(0, sheet - 1 - own) : 0;
  const at = new Map(counters ?? []).get("page");
  return Number.isInteger(at) && page - at === 2 && page % 2 === 1 ? 1 : 0;
};

/** What the Build had counted where a chapter begins (a page is no count of the text): [[name, value]]. */
const countersAt = (seed) => (seed?.counters ?? []).filter(([name, value]) => value && name !== "page");

/** A chapter's file as the root names it. */
const unitName = (rootPath, unitPath) => path.relative(path.dirname(rootPath), unitPath).split(path.sep).join("/");

const readTextOrNull = (filePath) => {
  try { return fs.readFileSync(filePath, "utf8"); } catch { return null; }
};

/** The unit `filePath` belongs to: the unit itself, or a file the unit reads. */
const unitIndexOf = (filePath, units, readText = readTextOrNull, rootDir = null) => {
  const direct = units.findIndex((unit) => unit.filePath === filePath);
  if (direct >= 0) return direct;
  for (let index = 0; index < units.length; index++) {
    const seen = new Set();
    const reads = (file, depth) => {
      if (depth > 4 || seen.has(file)) return false;
      seen.add(file);
      const text = readText(file);
      if (typeof text !== "string") return false;
      for (const match of text.matchAll(NESTED_RE)) {
        const name = withTexExtension((match[1] ?? match[2]).trim());
        // \input resolves against the root's folder, \subfile against the file's own
        for (const base of new Set([rootDir ?? path.dirname(units[index].filePath), path.dirname(file)])) {
          const child = path.resolve(base, name);
          if (child === filePath || reads(child, depth + 1)) return true;
        }
      }
      return false;
    };
    if (reads(units[index].filePath, 0)) return index;
  }
  return -1;
};

// ---- a book no Build has left a paper of -----------------------------------
// What a page takes of the source, in columns (a CJK letter has two). The
// documents TeX Live ships with their sources take 1,000 to 2,800 a page, a
// few with tables or bibliographies 5,900; none of more than 600,000 columns
// is within 200 pages.
const COLUMNS_PER_PAGE = 3_000;
const WIDE_RE = /[\u1100-\u11ff\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60]/g;
const environmentsRe = (names) => new RegExp(String.raw`\\begin\s*\{(${names})\}[\s\S]*?\\end\s*\{\1\}`, "g");
// Commands of a drawing, and text that is on no page here.
const NO_TEXT_RE = environmentsRe("tikzpicture|pspicture|comment|filecontents\\*?");
// Where a heading is an example of one.
const VERBATIM_RE = environmentsRe("[vV]erbatim\\*?|lstlisting|minted|comment|filecontents\\*?");

/** A file's text without its comments, with the text of the files it reads where it reads them. */
const readWhole = (file, rootDir, readText, seen = new Set(), depth = 0) => {
  if (depth > 4 || seen.has(file)) return "";
  seen.add(file);
  const text = readText(file);
  if (typeof text !== "string") return "";
  return text.split("\n").map(stripComment).join("\n").replace(NESTED_RE, (_, relative, name) => {
    const child = withTexExtension((relative ?? name).trim());
    for (const base of new Set([rootDir, path.dirname(file)])) {
      const inner = readWhole(path.resolve(base, child), rootDir, readText, seen, depth + 1);
      if (inner) return `\n${inner}\n`;
    }
    return " ";
  });
};

/** Whether the chapters of a root hold more text than `pages` pages do. */
const isLongText = ({ rootPath, rootText, pages, readText = readTextOrNull }) => {
  const seen = new Set();
  let columns = 0;
  for (const unit of rootUnits(rootPath, rootText)) {
    const text = readWhole(unit.filePath, path.dirname(rootPath), readText, seen).replace(NO_TEXT_RE, "");
    columns += text.length + (text.match(WIDE_RE)?.length ?? 0);
    if (columns > pages * COLUMNS_PER_PAGE) return true;
  }
  return false;
};

const NUMBERED_RE = /^[ \t]*\\(?:(part|chapter|section|subsection|subsubsection)(\*?)\s*[[{]|(appendix|frontmatter|mainmatter|backmatter)(?![A-Za-z@])|setcounter\s*\{(part|chapter|section)\}\s*\{\s*(-?\d+)\s*\})/gm;
const ifCounter = (name, command) => `\\ifcsname c@${name}\\endcsname${command}\\fi`;
const setTo = (name, value) => ifCounter(name, `\\setcounter{${name}}{${value}}`);

// A \part of the project's own that begins the chapters anew by itself. (By
// the counters' own list, \@addtoreset or \counterwithin, \stepcounter does.)
const PART_RESETS_RE = /\\(?:(?:re|provide)?newcommand|(?:New|Renew|Provide|Declare)DocumentCommand|[gex]?def|cs_(?:g?set|new)\w*:Np[nx])\*?\s*\{?\s*\\@?s?part(?![A-Za-z@])[\s\S]{0,2000}?\\setcounter\s*\{chapter\}\s*\{\s*0\s*\}/;
const partResetsChapters = (rootPath, rootText, readText) => {
  const rootDir = path.dirname(rootPath);
  const list = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } };
  const here = list(rootDir);
  // (packages of the document's: beside the root, or in a folder there)
  const dirs = [rootDir, ...here.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).slice(0, 50)
    .map((entry) => path.join(rootDir, entry.name))];
  const styles = dirs.flatMap((dir, at) => (at ? list(dir) : here)
    .filter((entry) => /\.(?:sty|cls)$/i.test(entry.name)).map((entry) => path.join(dir, entry.name))).slice(0, 200);
  return [rootText, ...styles.map((file) => readText(file) ?? "")]
    .some((text) => /\\setcounter\s*\{chapter\}/.test(text) && PART_RESETS_RE.test(text.split("\n").map(stripComment).join("\n")));
};

/**
 * What each unit starts from as far as the sources tell: the headings before
 * it. They are counted by the document (`replay`: \stepcounter for each), for
 * only its class knows what begins anew where: the chapters of some books do
 * in every part. The page is not known: a unit starts on a right-hand one.
 * `guessed` says that no Build has numbered it.
 */
const seedsFromHeadings = ({ units, rootPath, rootText, readText }) => {
  const segments = rootSegments(rootText, units);
  const rootDir = path.dirname(rootPath);
  const seeds = new Map();
  let steps = []; // [level, command] in the order of the book; level 0: a part
  let main = true;
  const resets = partResetsChapters(rootPath, rootText, readText);
  const LEVELS = ["part", "chapter", "section", "subsection", "subsubsection"];
  const read = (text) => [...text.replace(VERBATIM_RE, "").matchAll(NUMBERED_RE)];
  const count = (found) => {
    for (const [, name, star, place, counter, value] of found) {
      if (place === "appendix") steps = [...steps.filter(([level]) => level === 0), [1, setTo("chapter", 0) + setTo("section", 0)]];
      else if (place) main = place === "mainmatter";
      else if (!star && (main || name !== "chapter")) {
        const level = LEVELS.indexOf(name ?? counter);
        // (a chapter begins the sections anew; whether a part does the chapters, the class says)
        if (level > 0) steps = steps.filter(([before]) => before <= level);
        steps.push([level, name ? ifCounter(name, `\\stepcounter{${name}}`) : setTo(counter, value)]);
        if (name === "part" && resets) steps = [...steps.filter(([before]) => before === 0), [1, setTo("chapter", 0)]];
      }
    }
  };
  units.forEach((unit, at) => {
    const before = segments[at] ? read(rootText.slice(...segments[at]).split("\n").map(stripComment).join("\n")) : [];
    // the window sets the headings the root itself has before its chapter, but for a part's
    count(before.filter(([, name]) => !name || name === "part"));
    seeds.set(unit.filePath, { counters: [], page: 1, sheet: null, guessed: true,
      replay: LEVELS.slice(0, 3).map((name) => setTo(name, 0)).join("") + steps.map(([, command]) => command).join("") });
    count(before.filter(([, name]) => name && name !== "part"));
    count(read(readWhole(unit.filePath, rootDir, readText)));
  });
  return seeds;
};

// ---- the record from the Build itself -------------------------------------
// A Build of such a book is a whole-document run already. With these latexmk
// arguments it writes the probe's record as it goes, and no probe is needed:
// the code is put in front of the document on LuaLaTeX's own command line
// (latexmk's %P), whatever that command is in the project's latexmkrc.
const buildRecordArgs = () => [
  "-e", `$pre_tex_code = q{${PROBE_TEX}}; $lualatex =~ s/%S/%P/ unless $lualatex =~ /%P/;`,
];

const OWN_PRETEX_RE = /pre_?tex|%P/;

/**
 * Whether a Build of `rootPath` should carry the record: a LuaLaTeX book in
 * chapters whose last paper is past the Live length (before the first one, a
 * book long by its text), and whose project does not use latexmk's pretex for
 * something of its own.
 */
const wantsBuildRecord = async ({ projectRoot, rootPath, engine, extraArgs = [], limit, countPages, readText = readTextOrNull }) => {
  if (engine !== "lualatex" || !/\.tex$/i.test(rootPath)) return false;
  if (extraArgs.some((arg) => OWN_PRETEX_RE.test(String(arg)))) return false;
  for (const dir of new Set([projectRoot, path.dirname(rootPath)])) {
    for (const name of [".latexmkrc", "latexmkrc"]) {
      const rc = readText(path.join(dir, name));
      if (typeof rc === "string" && OWN_PRETEX_RE.test(rc)) return false;
    }
  }
  const rootText = readText(rootPath);
  if (typeof rootText !== "string" || !rootUnits(rootPath, rootText).length) return false;
  let pages = null;
  try { pages = await countPages(rootPath.replace(/\.tex$/i, ".pdf")); } catch { /* no paper yet */ }
  return Number.isInteger(pages) ? pages > limit : isLongText({ rootPath, rootText, pages: limit, readText });
};

const buildRecordFile = (projectRoot, rootPath) => {
  const id = crypto.createHash("sha256").update(path.relative(projectRoot, rootPath)).digest("hex").slice(0, 16);
  return path.join(projectRoot, ".tex64", "live-window", `${id}.build.json`);
};

/** Keeps what a Build wrote down, with the paper it belongs to. */
const saveBuildRecord = ({ projectRoot, rootPath, pdfPath, recordPath }) => {
  try {
    const record = fs.readFileSync(recordPath, "utf8");
    const stats = fs.statSync(pdfPath);
    const file = buildRecordFile(projectRoot, rootPath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ paper: { mtimeMs: stats.mtimeMs, size: stats.size }, record }));
    return true;
  } catch { return false; }
};

const loadBuildRecord = (projectRoot, rootPath, paper) => {
  try {
    const saved = JSON.parse(fs.readFileSync(buildRecordFile(projectRoot, rootPath), "utf8"));
    return saved?.paper?.mtimeMs === paper.mtimeMs && saved.paper.size === paper.size && typeof saved.record === "string"
      ? saved.record : null;
  } catch { return null; }
};

/** The chapters' starting states in a record, if the run it came from broke pages as the paper did. */
const seedsFromRecord = (record, units, paper, rootPath) => {
  const parsed = parseProbeRecord(record, path.dirname(rootPath));
  const seeds = new Map();
  if (parsed.sheets === paper.pages) {
    for (const unit of units) {
      const entry = parsed.files.get(unit.filePath);
      if (entry && entry.page !== null) seeds.set(unit.filePath, entry);
    }
    const index = seeds.size ? parsed.files.get(indexPath(rootPath)) : null;
    if (index && index.page !== null) seeds.set(indexPath(rootPath), index);
  }
  return { seeds, sheets: parsed.sheets };
};

const defaultRunProbe = ({ rootPath, workDir, env, signal }) => new Promise((resolve, reject) => {
  const rootDir = path.dirname(rootPath);
  const jobName = path.basename(rootPath).replace(/\.tex$/i, "");
  // The code goes on the command line, as in a Build: a file read before
  // the document is one more file in the run, and a document can tell.
  const child = spawn("lualatex", [
    "-draftmode", "-interaction=nonstopmode", `-output-directory=${workDir}`, `-jobname=${jobName}`,
    `${PROBE_TEX}\\input{${path.basename(rootPath)}}`,
  ], {
    cwd: rootDir,
    env,
    stdio: "ignore",
    windowsHide: true,
    signal,
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), PROBE_TIMEOUT_MS);
  child.once("error", (error) => { clearTimeout(timer); reject(error); });
  child.once("exit", () => {
    clearTimeout(timer);
    // LaTeX errors do not matter here; what the run wrote down does
    try { resolve(fs.readFileSync(path.join(workDir, `${jobName}${PROBE_RECORD_EXT}`), "utf8")); }
    catch (error) { reject(error); }
  });
});

class LivePreviewWindow {
  constructor({ runProbe = defaultRunProbe, readText = readTextOrNull, stat = fs.promises.stat, env = () => process.env } = {}) {
    this.runProbe = runProbe;
    this.readText = readText;
    this.stat = stat;
    this.env = env;
    this.generation = 0;
    this.states = new Map(); // rootPath -> { paperKey, seeds, sheets, probing, abort, unitPath }
  }

  cacheFile(projectRoot, rootPath) {
    const id = crypto.createHash("sha256").update(path.relative(projectRoot, rootPath)).digest("hex").slice(0, 16);
    return path.join(projectRoot, ".tex64", "live-window", `${id}.json`);
  }

  // The files are written relative to the root: a project moved, renamed or
  // copied keeps the times and sizes `paperKey` is made of. Absolute paths
  // (earlier versions wrote them) that name no unit here are another folder's.
  // Without a `paperKey`: of whichever Build was the last.
  loadCached(projectRoot, rootPath, paperKey, units) {
    try {
      const saved = JSON.parse(fs.readFileSync(this.cacheFile(projectRoot, rootPath), "utf8"));
      if (paperKey !== null && saved?.paperKey !== paperKey || !Array.isArray(saved?.seeds)) return null;
      const rootDir = path.dirname(rootPath);
      const seeds = new Map(saved.seeds.map(([file, seed]) => [path.resolve(rootDir, file), seed]));
      if (seeds.size && !units.some((unit) => seeds.has(unit.filePath))) return null;
      return { seeds, sheets: saved.sheets ?? null };
    } catch { return null; }
  }

  // The chapter Live was last on, kept per root: a book opened again with its
  // root in front starts there, not in its first chapter. A file of its own:
  // the saved state is hundreds of kilobytes, and rewritten per Build only.
  unitFile(projectRoot, rootPath) {
    return this.cacheFile(projectRoot, rootPath).replace(/\.json$/, ".chapter");
  }

  loadUnit(projectRoot, rootPath) {
    try {
      const file = fs.readFileSync(this.unitFile(projectRoot, rootPath), "utf8").trim();
      return file ? path.resolve(path.dirname(rootPath), file) : null;
    } catch { return null; }
  }

  saveUnit(projectRoot, rootPath, unitPath) {
    try {
      const file = this.unitFile(projectRoot, rootPath);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${path.relative(path.dirname(rootPath), unitPath)}\n`);
    } catch { /* the next session starts in the first chapter */ }
  }

  // The Build's labels beside the saved state, written once per Build paper.
  labelsFile(projectRoot, rootPath, state) {
    if (state.labelsFor === state.paperKey) return state.labelsPath;
    state.labelsFor = state.paperKey;
    state.labelsPath = null;
    try {
      const lines = buildLabels(rootPath.replace(/\.tex$/i, ".aux"), this.readText);
      if (lines.length) {
        const file = this.cacheFile(projectRoot, rootPath).replace(/\.json$/, ".labels.tex");
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, `${LABELS_HEAD}\n${lines.join("\n")}\n`);
        state.labelsPath = file;
      }
    } catch { /* the chapter's references to other chapters stay unresolved */ }
    return state.labelsPath;
  }

  // The entries of the other chapters, for a window that prints a table of
  // contents: LaTeX sends its .toc to these files, so that the table is as
  // long as the Build's and the pages after it have the Build's numbers.
  contentsFor(projectRoot, rootPath, windowText, state, units, index) {
    const here = this.readText(units[index].filePath) ?? "";
    if (!PRINTS_CONTENTS_RE.test(windowText) && !PRINTS_CONTENTS_RE.test(here)) return null;
    const lines = { before: "", after: "" };
    try {
      for (const [ext, sides] of Object.entries(contentsAround({ units, index, seeds: state.seeds, rootPath, readText: this.readText }))) {
        for (const [i, side] of ["before", "after"].entries()) {
          const file = this.cacheFile(projectRoot, rootPath).replace(/\.json$/, `.${ext}-${index}-${side}.tex`);
          if (!sides[i] || !texReadablePath(file)) continue;
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, `${sides[i]}\n`);
          lines[side] += `\\addtocontents{${ext}}{\\string\\input{${file}}}`;
        }
      }
    } catch { return null; /* the table has the chapter's own entries alone */ }
    return lines;
  }

  saveCached(projectRoot, rootPath, paperKey, result) {
    try {
      const file = this.cacheFile(projectRoot, rootPath);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const rootDir = path.dirname(rootPath);
      const seeds = [...result.seeds].map(([unit, seed]) => [path.relative(rootDir, unit), seed]);
      fs.writeFileSync(file, JSON.stringify({ paperKey, sheets: result.sheets, seeds }));
    } catch { /* the next session probes again */ }
  }

  // The Build's auxiliary files make the probe break pages as the Build did.
  prepareWorkDir(rootPath, units) {
    const rootDir = path.dirname(rootPath);
    const jobName = path.basename(rootPath).replace(/\.tex$/i, "");
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tex64-live-window-"));
    for (const name of fs.readdirSync(rootDir)) {
      if (!name.startsWith(`${jobName}.`) || NOT_AUXILIARY_RE.test(name)) continue;
      try { fs.copyFileSync(path.join(rootDir, name), path.join(workDir, name)); } catch { /* not a file */ }
    }
    for (const unit of units) {
      const relative = path.relative(rootDir, unit.filePath);
      if (relative.startsWith("..") || path.isAbsolute(relative)) continue;
      fs.mkdirSync(path.join(workDir, path.dirname(relative)), { recursive: true });
      if (unit.command !== "include") continue;
      const aux = relative.replace(/\.tex$/i, ".aux");
      try { fs.copyFileSync(path.join(rootDir, aux), path.join(workDir, aux)); } catch { /* never built */ }
    }
    return workDir;
  }

  startProbe({ rootPath, projectRoot, units, paper, paperKey, state }) {
    const abort = new AbortController();
    state.abort = abort;
    state.probing = (async () => {
      let workDir = null;
      try {
        workDir = this.prepareWorkDir(rootPath, units);
        const record = await this.runProbe({ rootPath, workDir, env: this.env(), signal: abort.signal });
        // Only a probe that broke pages as the Build did knows the Build's page numbers.
        const result = seedsFromRecord(record, units, paper, rootPath);
        if (this.states.get(rootPath) === state && !abort.signal.aborted) {
          state.paperKey = paperKey;
          state.seeds = result.seeds;
          state.sheets = result.sheets;
          this.saveCached(projectRoot, rootPath, paperKey, result);
        }
      } catch (error) {
        if (!abort.signal.aborted) console.warn("[live-window] probe failed:", error?.message ?? error);
        if (this.states.get(rootPath) === state && !abort.signal.aborted) {
          state.paperKey = paperKey;
          state.seeds ??= new Map();
        }
      } finally {
        state.probing = null;
        state.abort = null;
        if (workDir) fs.rm(workDir, { recursive: true, force: true }, () => {});
      }
    })();
  }

  /** Whether a root no Build has left a paper of holds more than `pages` pages, by its text. */
  isLong({ rootPath, rootText, pages }) {
    return isLongText({ rootPath, rootText, pages, readText: this.readText });
  }

  /**
   * How to keep Live for a document past the limit.
   * @returns null when it cannot be windowed, { pending: true } while its
   * state is being read, or { overlays, unitPath } for the engine.
   * activePath: the file in front, or files in the order to ask for.
   * unbuilt: a window is wanted where there is no paper as well. Nothing is
   * probed for it, nor for a paper whose auxiliary files are gone (a run of
   * the whole book without them has other pages): it starts from what the last
   * Build said, or the headings.
   */
  async plan({ rootPath, rootText, projectRoot, activePath = null, paper, mayProbe = true, unbuilt = false }) {
    if (!rootPath || !projectRoot || typeof rootText !== "string" || !paper?.pages && !unbuilt) return null;
    const units = rootUnits(rootPath, rootText);
    if (!units.length) return null;
    let paperKey = null;
    if (paper?.pages) {
      const generation = this.generation;
      const auxStat = await this.stat(rootPath.replace(/\.tex$/i, ".aux")).catch(() => null);
      if (generation !== this.generation) return null;
      if (auxStat) paperKey = `${paper.mtimeMs}:${paper.size}:${paper.pages}:${auxStat.mtimeMs}`;
    }
    let state = this.states.get(rootPath);
    if (!state) {
      state = { paperKey: null, seeds: null, sheets: null, probing: null, abort: null,
        unitPath: this.loadUnit(projectRoot, rootPath) };
      state.savedUnit = state.unitPath;
      this.states.set(rootPath, state);
    }
    if (paperKey === null) {
      if (units.some((unit) => !state.seeds?.has(unit.filePath))) {
        const known = state.seeds ?? this.loadCached(projectRoot, rootPath, null, units)?.seeds;
        const counted = seedsFromHeadings({ units, rootPath, rootText, readText: this.readText });
        state.seeds = new Map([...counted].map(([file, seed]) => {
          const last = known?.get(file);
          return [file, last && !last.guessed ? last : seed];
        }));
      }
    } else if (state.paperKey !== paperKey && !state.probing) {
      const cached = this.loadCached(projectRoot, rootPath, paperKey, units);
      // what the Build itself wrote down, when it carried the record
      const record = cached ? null : loadBuildRecord(projectRoot, rootPath, paper);
      const built = record ? seedsFromRecord(record, units, paper, rootPath) : null;
      if (cached) Object.assign(state, { paperKey, ...cached });
      else if (built?.seeds.size) {
        Object.assign(state, { paperKey, ...built });
        this.saveCached(projectRoot, rootPath, paperKey, built);
      } else if (mayProbe) this.startProbe({ rootPath, projectRoot, units, paper, paperKey, state });
    }
    // A newer Build's state is still being read: the chapter keeps the
    // numbers of the Build before it until then.
    if (!state.seeds) return state.probing || state.paperKey !== paperKey ? { pending: true } : null;
    let index = -1;
    for (const file of [activePath].flat()) {
      if (index < 0 && file) index = unitIndexOf(path.resolve(file), units, this.readText, path.dirname(rootPath));
    }
    if (index < 0) {
      index = units.findIndex((unit) => unit.filePath === state.unitPath);
      // (a chapter of an earlier session, of which this Build says nothing)
      if (index < 0 || !state.seeds.has(units[index].filePath)) index = 0;
    }
    // Asked on every keystroke: the same chapter of the same root with the
    // same state is the same set of files.
    const made = state.made;
    const kept = made && made.rootText === rootText && made.index === index && made.seeds === state.seeds;
    const windowText = kept ? made.windowText : windowRootText(rootText, units, index);
    const overlays = kept ? made.overlays
      : windowOverlays({ units, index, seeds: state.seeds, readText: this.readText, rootText,
        labelsPath: this.labelsFile(projectRoot, rootPath, state),
        // (the entries are divided among the chapters by the Build's page numbers)
        contents: units.some((unit) => state.seeds.get(unit.filePath)?.guessed) ? null
          : this.contentsFor(projectRoot, rootPath, windowText, state, units, index) });
    if (!overlays) return state.probing ? { pending: true } : null;
    state.made = { rootText, windowText, index, seeds: state.seeds, overlays };
    state.unitPath = units[index].filePath;
    if (state.savedUnit !== state.unitPath) {
      state.savedUnit = state.unitPath;
      this.saveUnit(projectRoot, rootPath, state.unitPath);
    }
    // the Build paper's sheets around the chapter, while the state in hand is that paper's
    const outer = paperKey !== null && state.paperKey === paperKey ? outerSheets({ units, index, seeds: state.seeds, paper, rootPath, rootText }) : null;
    return { overlays, rootText: windowText, unitPath: state.unitPath, pending: Boolean(state.probing), unbuilt: paperKey === null,
      // (named, so that the viewer can tell another chapter from another Build)
      outer: outer && { ...outer, chapter: unitName(rootPath, state.unitPath), counters: countersAt(state.seeds.get(state.unitPath)) } };
  }

  /** The sheets of the last Build each chapter is on, as the root last planned
   * reads them: [{ chapter, before, afterFrom, counters }]. The reader may type in any of
   * them while the engine opens the book with one. */
  chapterSheets(rootPath, paper) {
    const state = this.states.get(rootPath);
    if (!state?.made || !state.seeds) return [];
    const units = rootUnits(rootPath, state.made.rootText);
    return units.flatMap((unit, index) => {
      const outer = state.seeds.has(unit.filePath) && outerSheets({ units, index, seeds: state.seeds, paper, rootPath, rootText: state.made.rootText });
      return outer ? [{ chapter: unitName(rootPath, unit.filePath), before: outer.before, afterFrom: outer.afterFrom,
        counters: countersAt(state.seeds.get(unit.filePath)) }] : [];
    });
  }

  /** The chapter `filePath` belongs to as the root last planned reads them; null: none. */
  chapterOf(rootPath, filePath) {
    const made = this.states.get(rootPath)?.made;
    const units = made ? rootUnits(rootPath, made.rootText) : [];
    return units[unitIndexOf(filePath, units, this.readText, path.dirname(rootPath))]?.filePath ?? null;
  }

  stop() {
    this.generation += 1;
    for (const state of this.states.values()) state.abort?.abort();
    this.states.clear();
  }
}

module.exports = {
  LivePreviewWindow, rootUnits, hollowUnit, seedText, parseProbeRecord, seedsFromRecord, windowOverlays, contentsAround, unitIndexOf, windowRootText, outerSheets, buildLabels, PROBE_TEX,
  buildRecordArgs, wantsBuildRecord, saveBuildRecord, loadBuildRecord, PROBE_RECORD_EXT,
};
