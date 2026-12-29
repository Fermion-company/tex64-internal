import { getEditorModelPath } from "../editor-session/model-path.js";
import { isTexFilePath } from "../files.js";
import type { IndexEntry } from "../types.js";
import { pickCitationEntries } from "../index-utils.js";

import type { FileExcerptResult, FilePreviewResult, HoverState } from "./types.js";
import {
  extractListKey,
  extractSingleKey,
  findCommandMatchAt,
} from "./command-key-match.js";
import { extractBibEntryText, formatBibEntryMarkdown, parseBibFields } from "./bib-utils.js";
import { renderExcerpt, sliceExcerptAroundLine } from "./excerpt-utils.js";
import { buildImagePreviewHtml, createHtmlHoverContent } from "./hover-html.js";
import { buildMathPreviewHtml, trackFormulaHoverPointer, typesetMathHover } from "./math-preview.js";
import { findMathAt } from "./math-scan.js";
import { extractMathEnvFromExcerpt, extractRefTargetSummary, findLabelColumn } from "./ref-target-preview.js";
import {
  buildColorSwatchHtml,
  collectDefinedColors,
  resolveColorSpec,
  rgbToHex,
} from "./color-hover.js";
import {
  resolveGraphicsCandidates,
  resolveTexIncludeCandidates,
  isPreviewableImagePath,
  isPdfPath,
} from "./path-candidates.js";
import { renderPdfFirstPageThumbnail } from "./pdf-thumbnail.js";
import { findCommandTokenAt, findMacroDefinitionInLines } from "./macro-definition.js";
import { buildPackageHoverMarkdown } from "./package-hover.js";
import { rememberStableHoverAnchor } from "./stable-hover.js";
import { getHoverLine, getCursorIndex } from "./utils.js";
import { getUiLocale } from "../i18n.js";
import { editorSettings } from "../editor-settings/editor-settings-store.js";

export const registerHoverProvider = (
  monaco: {
    languages?: {
      [key: string]: unknown;
      registerHoverProvider?: (
        languageId: string,
        provider: {
          provideHover: (
            model: {
              getLineContent: (lineNumber: number) => string;
              getLineCount?: () => number;
            },
            position: { lineNumber: number; column: number }
          ) => unknown;
        }
      ) => void;
    };
    Range?: new (line: number, column: number, endLine: number, endColumn: number) => unknown;
  },
  deps: {
    getActiveFilePath: () => string | null;
    getWorkspaceFiles: () => string[];
    getRootFilePath?: () => string | null;
    getWorkspaceRoot?: () => string | null;
    getIndexLabels: () => IndexEntry[];
    getIndexCitations: () => IndexEntry[];
    requestFilePreview?: (path: string) => Promise<FilePreviewResult>;
    requestFileExcerpt?: (
      path: string,
      line: number,
      options?: { radius?: number; maxLines?: number }
    ) => Promise<FileExcerptResult>;
  },
  state: HoverState
) => {
  if (state.registered || typeof monaco.languages?.registerHoverProvider !== "function") {
    return;
  }

  const hoverResultCache = new Map<string, unknown>();
  let workspaceRoot: string | null = null;
  const MAX_HOVER_CACHE_SIZE = 512;

  const rememberHoverResult = <T>(key: string, value: T): T => {
    hoverResultCache.set(key, value as unknown);
    if (hoverResultCache.size > MAX_HOVER_CACHE_SIZE) {
      const firstKey = hoverResultCache.keys().next().value;
      if (typeof firstKey === "string") {
        hoverResultCache.delete(firstKey);
      }
    }
    return value;
  };

  const getCachedHoverResult = (key: string) =>
    hoverResultCache.has(key) ? hoverResultCache.get(key) : null;

  const buildHoverTokenKey = (payload: {
    activePath: string;
    lineNumber: number;
    endLineNumber?: number;
    startIndex: number;
    endIndex: number;
    kind: string;
    extra?: string;
  }) =>
    [
      payload.activePath,
      String(payload.lineNumber),
      String(payload.endLineNumber ?? payload.lineNumber),
      `${payload.startIndex}:${payload.endIndex}`,
      payload.kind,
      payload.extra ?? "",
    ].join("|");

  const createAnchorRange = (
    lineNumber: number,
    startIndex: number,
    endIndex?: number,
    endLineNumber?: number
  ) => {
    if (!monaco.Range) {
      return undefined;
    }
    const startColumn = Math.max(1, startIndex + 1);
    const endColumn = Math.max(
      startColumn + 1,
      (typeof endIndex === "number" ? endIndex : startIndex + 1) + 1
    );
    const safeEndLine = Number.isFinite(endLineNumber)
      ? Math.max(lineNumber, Math.floor(endLineNumber ?? lineNumber))
      : lineNumber;
    const lastColumn = safeEndLine > lineNumber && typeof endIndex === "number"
      ? Math.max(1, endIndex + 1)
      : endColumn;
    return new monaco.Range(lineNumber, startColumn, safeEndLine, lastColumn);
  };

  const getModelLineCountSafe = (
    m: { getLineCount?: () => number },
    fallback: number
  ) => {
    const count = m.getLineCount?.();
    return Number.isFinite(count) ? Math.max(1, Math.floor(count as number)) : fallback;
  };

  const requestPreview = (path: string) =>
    deps.requestFilePreview?.(path).catch((error) => ({
      ok: false,
      error: error instanceof Error ? error.message : String(error ?? "preview failed"),
    } as FilePreviewResult)) ?? Promise.resolve({ ok: false } as FilePreviewResult);

  const provideHover = (
    model: { getLineContent: (lineNumber: number) => string; getLineCount?: () => number },
    position: { lineNumber: number; column: number }
  ) => {
    const root = deps.getWorkspaceRoot?.() ?? null;
    if (root !== workspaceRoot) {
      workspaceRoot = root;
      hoverResultCache.clear();
    }
    const activePath = getEditorModelPath(model) ?? deps.getActiveFilePath();
    if (!isTexFilePath(activePath)) {
      return null;
    }
    const line = model.getLineContent(position.lineNumber);
    const cursorIndex = getCursorIndex(position);
    const effectiveLine = getHoverLine(line, cursorIndex);
    if (cursorIndex >= effectiveLine.length) return null;

    // Off in Settings: what stands inside the formula (a \\ref, a macro) still
    // answers below.
    const formulaPreview = editorSettings.isEnabled("hover.formula");
    const mathMatch = formulaPreview ? findMathAt(model, position, cursorIndex) : null;
    if (mathMatch) {
      const tokenKey = buildHoverTokenKey({
        activePath,
        lineNumber: mathMatch.startLineNumber,
        endLineNumber: mathMatch.endLineNumber,
        startIndex: mathMatch.startIndex,
        endIndex: mathMatch.endIndex,
        kind: "math",
        extra: mathMatch.latex,
      });
      rememberStableHoverAnchor({
        filePath: activePath,
        startLineNumber: mathMatch.startLineNumber,
        endLineNumber: mathMatch.endLineNumber,
        startIndex: mathMatch.startIndex,
        endIndex: mathMatch.endIndex,
        tokenKey,
      });
      const cached = getCachedHoverResult(tokenKey);
      if (cached) {
        return cached;
      }
      const html = buildMathPreviewHtml(mathMatch.latex);
      if (!html) {
        return null;
      }
      const range = createAnchorRange(
        mathMatch.startLineNumber,
        mathMatch.startIndex,
        mathMatch.endIndex,
        mathMatch.endLineNumber
      );
      return rememberHoverResult(tokenKey, {
        contents: [createHtmlHoverContent(html)],
        range,
      });
    }

    const packageMatch = findCommandMatchAt(
      effectiveLine,
      cursorIndex,
      /\\(usepackage|RequirePackage)(?:\[[^\]]*\])?\{([^}]+)\}/g,
      extractListKey
    );
    if (packageMatch) {
      const tokenKey = buildHoverTokenKey({
        activePath,
        lineNumber: position.lineNumber,
        startIndex: packageMatch.startIndex,
        endIndex: packageMatch.endIndex,
        kind: packageMatch.command,
        extra: packageMatch.key,
      });
      rememberStableHoverAnchor({
        filePath: activePath,
        startLineNumber: position.lineNumber,
        startIndex: packageMatch.startIndex,
        endIndex: packageMatch.endIndex,
        tokenKey,
      });
      const cached = getCachedHoverResult(tokenKey);
      if (cached) {
        return cached;
      }
      const value = buildPackageHoverMarkdown(packageMatch.key);
      if (!value) {
        return null;
      }
      const range = createAnchorRange(position.lineNumber, packageMatch.startIndex, packageMatch.endIndex);
      return rememberHoverResult(tokenKey, { contents: [{ value }], range });
    }

    const classMatch = findCommandMatchAt(
      effectiveLine,
      cursorIndex,
      /\\(documentclass)(?:\[[^\]]*\])?\{([^}]+)\}/g,
      extractSingleKey
    );
    if (classMatch) {
      const tokenKey = buildHoverTokenKey({
        activePath,
        lineNumber: position.lineNumber,
        startIndex: classMatch.startIndex,
        endIndex: classMatch.endIndex,
        kind: "documentclass",
        extra: classMatch.key,
      });
      rememberStableHoverAnchor({
        filePath: activePath,
        startLineNumber: position.lineNumber,
        startIndex: classMatch.startIndex,
        endIndex: classMatch.endIndex,
        tokenKey,
      });
      const cached = getCachedHoverResult(tokenKey);
      if (cached) {
        return cached;
      }
      const value = buildPackageHoverMarkdown(classMatch.key);
      if (!value) {
        return null;
      }
      const range = createAnchorRange(position.lineNumber, classMatch.startIndex, classMatch.endIndex);
      return rememberHoverResult(tokenKey, { contents: [{ value }], range });
    }

    // ── Color swatch hover (\textcolor / \color / \definecolor / …) ──
    let colorModelOption: string | null = null;
    const colorUseMatch = findCommandMatchAt(
      effectiveLine,
      cursorIndex,
      /\\(textcolor|color|colorbox|pagecolor|rowcolor|cellcolor|arrayrulecolor)(?:\[([^\]]*)\])?\{([^}]+)\}/g,
      (match, index) => {
        const command = match[1] ?? "";
        const model = match[2] ?? null;
        const content = match[3] ?? "";
        const braceIndex = match[0].length - content.length - 2;
        if (braceIndex < 0 || typeof match.index !== "number") {
          return null;
        }
        const contentStart = match.index + braceIndex + 1;
        const contentEnd = contentStart + content.length;
        if (index < contentStart || index > contentEnd) {
          return null;
        }
        const key = content.trim();
        if (!key) {
          return null;
        }
        colorModelOption = model && model.trim() ? model.trim() : null;
        const leading = content.match(/^\s*/)?.[0]?.length ?? 0;
        return {
          command,
          key,
          startIndex: contentStart + leading,
          endIndex: contentStart + leading + key.length,
        };
      }
    );
    let colorDefineMatch: { command: string; key: string; startIndex: number; endIndex: number } | null =
      null;
    let colorDefineModel: string | null = null;
    let colorDefineSpec = "";
    if (!colorUseMatch) {
      const defineRegex =
        /\\(definecolor|providecolor|colorlet)\s*\{([^{}]+)\}\s*(?:\{([^{}]+)\}\s*)?\{([^{}]+)\}/g;
      colorDefineMatch = findCommandMatchAt(effectiveLine, cursorIndex, defineRegex, (match, index) => {
        if (typeof match.index !== "number") {
          return null;
        }
        const start = match.index;
        const end = start + match[0].length;
        if (index < start || index > end) {
          return null;
        }
        const name = (match[2] ?? "").trim();
        const spec = (match[4] ?? "").trim();
        if (!name || !spec) {
          return null;
        }
        colorDefineModel = match[3] && match[3].trim() ? match[3].trim() : null;
        colorDefineSpec = spec;
        return { command: match[1] ?? "definecolor", key: name, startIndex: start, endIndex: end };
      });
    }
    const colorMatch = colorUseMatch ?? colorDefineMatch;
    if (colorMatch) {
      const definedColors = collectDefinedColors(
        (lineNumber) => model.getLineContent(lineNumber),
        getModelLineCountSafe(model, position.lineNumber)
      );
      const rgb = colorUseMatch
        ? resolveColorSpec(colorMatch.key, colorModelOption, definedColors)
        : definedColors.get(colorMatch.key) ??
          resolveColorSpec(colorDefineSpec, colorDefineModel, definedColors);
      if (rgb) {
        const hex = rgbToHex(rgb);
        const tokenKey = buildHoverTokenKey({
          activePath,
          lineNumber: position.lineNumber,
          startIndex: colorMatch.startIndex,
          endIndex: colorMatch.endIndex,
          kind: `color:${colorMatch.command}`,
          extra: `${colorMatch.key}|${hex}`,
        });
        rememberStableHoverAnchor({
          filePath: activePath,
          startLineNumber: position.lineNumber,
          startIndex: colorMatch.startIndex,
          endIndex: colorMatch.endIndex,
          tokenKey,
        });
        const cached = getCachedHoverResult(tokenKey);
        if (cached) {
          return cached;
        }
        const range = createAnchorRange(position.lineNumber, colorMatch.startIndex, colorMatch.endIndex);
        return rememberHoverResult(tokenKey, {
          contents: [createHtmlHoverContent(buildColorSwatchHtml(rgb, colorMatch.key))],
          range,
        });
      }
    }

    const refMatch = findCommandMatchAt(
      effectiveLine,
      cursorIndex,
      /\\(eqref|ref|pageref|autoref|cref|Cref|namecref|Namecref|nameref|Nameref)\*?\{([^}]+)\}/g,
      (match, index) => /^(?:c|namec)ref$/i.test(match[1])
        ? extractListKey(match, index) : extractSingleKey(match, index)
    );
    if (refMatch) {
      const tokenKey = buildHoverTokenKey({
        activePath,
        lineNumber: position.lineNumber,
        startIndex: refMatch.startIndex,
        endIndex: refMatch.endIndex,
        kind: refMatch.command,
        extra: refMatch.key,
      });
      rememberStableHoverAnchor({
        filePath: activePath,
        startLineNumber: position.lineNumber,
        startIndex: refMatch.startIndex,
        endIndex: refMatch.endIndex,
        tokenKey,
      });
      const entries = deps.getIndexLabels().filter((entry) => entry.key === refMatch.key);
      const seen = new Set<string>();
      const deduped = entries
        .filter((entry) => {
          const token = `${entry.path}:${entry.line}`;
          if (seen.has(token)) {
            return false;
          }
          seen.add(token);
          return true;
        })
        .sort((a, b) => {
          if (a.path !== b.path) {
            return a.path.localeCompare(b.path, getUiLocale());
          }
          return a.line - b.line;
        });
      const primary = deduped.length > 0 ? deduped[0] : null;
      const range = createAnchorRange(position.lineNumber, refMatch.startIndex, refMatch.endIndex);
      if (!primary) {
        return null;
      }

      if (
        typeof deps.requestFileExcerpt === "function" &&
        typeof primary.path === "string" &&
        Number.isFinite(primary.line)
      ) {
        return deps
          .requestFileExcerpt(primary.path, primary.line, { radius: 48, maxLines: 220 })
          .then((excerpt) => {
            const contents: any[] = [{ value: `\`${primary.path}:${primary.line}\`` }];
            const excerptOk = excerpt?.ok && Array.isArray((excerpt as any).lines);
            const excerptData = excerptOk
              ? {
                  startLine: (excerpt as any).startLine ?? primary.line,
                  lines: (excerpt as any).lines as string[],
                  targetLine: primary.line,
                  labelColumn: findLabelColumn(excerpt.lines[primary.line - excerpt.startLine] ?? "", refMatch.key),
                }
              : null;
            // Show WHAT the label points at, not just where: a rendered
            // preview for equations, the heading for sections, the caption
            // for figures/tables. The raw excerpt stays as source context.
            let previewShown = false;
            if (excerptData) {
              const mathLatex = formulaPreview ? extractMathEnvFromExcerpt(excerptData) : null;
              if (mathLatex) {
                const mathHtml = buildMathPreviewHtml(mathLatex);
                if (mathHtml) {
                  contents.push(createHtmlHoverContent(mathHtml));
                  previewShown = true;
                }
              }
              if (!previewShown) {
                const summary = extractRefTargetSummary(excerptData);
                if (summary) {
                  contents.push({ value: `**${summary.text}**` });
                  previewShown = true;
                }
              }
            }
            const snippet = excerptData
              ? (() => {
                  const slice = sliceExcerptAroundLine({
                    startLine: excerptData.startLine,
                    lines: excerptData.lines,
                    targetLine: primary.line,
                    radius: 1,
                    maxLines: 4,
                  });
                  return renderExcerpt({
                    startLine: slice.startLine,
                    lines: slice.lines,
                    highlightLine: primary.line,
                  });
                })()
              : null;
            if (snippet) {
              contents.push({ value: snippet });
            }
            return { contents, range };
          });
      }

      return {
        contents: [{ value: `\`${primary.path}:${primary.line}\`` }],
        range,
      };
    }

    const citeMatch = findCommandMatchAt(
      effectiveLine,
      cursorIndex,
      /\\(cite|citet|citep|citeauthor|citeyear|autocite|parencite|textcite|footcite|supercite)\*?(?:\[[^\]]*\])*\{([^}]+)\}/g,
      extractListKey
    );
    if (citeMatch) {
      const tokenKey = buildHoverTokenKey({
        activePath,
        lineNumber: position.lineNumber,
        startIndex: citeMatch.startIndex,
        endIndex: citeMatch.endIndex,
        kind: citeMatch.command,
        extra: citeMatch.key,
      });
      rememberStableHoverAnchor({
        filePath: activePath,
        startLineNumber: position.lineNumber,
        startIndex: citeMatch.startIndex,
        endIndex: citeMatch.endIndex,
        tokenKey,
      });
      const entries = pickCitationEntries(deps.getIndexCitations()).filter(
        (entry) => entry.key === citeMatch.key
      );
      const primary = entries.length > 0 ? entries[0] : null;
      const range = createAnchorRange(position.lineNumber, citeMatch.startIndex, citeMatch.endIndex);
      if (!primary) {
        return null;
      }

      if (
        typeof deps.requestFileExcerpt === "function" &&
        typeof primary.path === "string" &&
        /\.bib$/i.test(primary.path) &&
        Number.isFinite(primary.line)
      ) {
        return deps
          .requestFileExcerpt(primary.path, primary.line, { radius: 120, maxLines: 260 })
          .then((excerpt) => {
            const excerptLines = excerpt?.ok ? (excerpt as any).lines : null;
            const startLine = excerpt?.ok ? (excerpt as any).startLine : null;
            const text =
              excerpt?.ok && Array.isArray(excerptLines) ? excerptLines.join("\n") : "";
            const entryText = extractBibEntryText(text, citeMatch.key);
            const fields = entryText ? parseBibFields(entryText) : {};
            const where =
              typeof primary.path === "string" && Number.isFinite(primary.line)
                ? `\`${primary.path}:${primary.line}\``
                : "";
            const summaryMarkdown = formatBibEntryMarkdown(fields);

            const contents: any[] = [];
            if (where) contents.push({ value: where });
            if (summaryMarkdown) {
              contents.push({ value: summaryMarkdown });
            }
            if (contents.length === 0) {
              return null;
            }
            return { contents, range };
          });
      }

      return {
        contents: [{ value: `\`${primary.path}:${primary.line}\`` }],
        range,
      };
    }

    const includeGraphicsHit = findCommandMatchAt(
      effectiveLine,
      cursorIndex,
      /\\(includegraphics)(?:\[[^\]]*\])?\{([^}]+)\}/g,
      extractSingleKey
    );
    if (includeGraphicsHit) {
      const tokenKey = buildHoverTokenKey({
        activePath,
        lineNumber: position.lineNumber,
        startIndex: includeGraphicsHit.startIndex,
        endIndex: includeGraphicsHit.endIndex,
        kind: "includegraphics",
        extra: includeGraphicsHit.key,
      });
      rememberStableHoverAnchor({
        filePath: activePath,
        startLineNumber: position.lineNumber,
        startIndex: includeGraphicsHit.startIndex,
        endIndex: includeGraphicsHit.endIndex,
        tokenKey,
      });

      const candidates = resolveGraphicsCandidates(
        activePath,
        includeGraphicsHit.key,
        deps.getWorkspaceFiles(),
        deps.getRootFilePath?.()
      );
      if (candidates.length === 0) {
        return null;
      }
      const previewPath = candidates[0] ?? "";
      const range = createAnchorRange(
        position.lineNumber,
        includeGraphicsHit.startIndex,
        includeGraphicsHit.endIndex
      );
      const contents: any[] = [{ value: `\`${previewPath}\`` }];
      if (candidates.length > 1) {
        contents.push({ value: candidates.slice(1).map((path) => `- ${path}`).join("\n") });
      }

      if (previewPath && isPreviewableImagePath(previewPath)) {
        const pending = requestPreview(previewPath).then((preview) => {
          if (preview?.ok && typeof preview.dataUrl === "string" && preview.dataUrl) {
            contents.push(createHtmlHoverContent(buildImagePreviewHtml(preview.dataUrl)));
          }
          return { contents, range };
        });
        return pending;
      }

      // PDF figures (the most common \includegraphics format): rasterize the
      // first page into a thumbnail via the vendored pdfjs.
      if (previewPath && isPdfPath(previewPath)) {
        const pending = requestPreview(previewPath).then(async (preview) => {
          if (
            preview?.ok &&
            typeof preview.dataUrl === "string" &&
            preview.dataUrl.startsWith("data:application/pdf")
          ) {
            const thumbnail = await renderPdfFirstPageThumbnail(preview.dataUrl);
            if (thumbnail) {
              contents.push(createHtmlHoverContent(buildImagePreviewHtml(thumbnail)));
            }
          }
          return { contents, range };
        });
        return pending;
      }

      return { contents, range };
    }

    const includeHit = findCommandMatchAt(
      effectiveLine,
      cursorIndex,
      /\\(input|include)\{([^}]+)\}/g,
      extractSingleKey
    );
    if (includeHit) {
      const tokenKey = buildHoverTokenKey({
        activePath,
        lineNumber: position.lineNumber,
        startIndex: includeHit.startIndex,
        endIndex: includeHit.endIndex,
        kind: includeHit.command,
        extra: includeHit.key,
      });
      rememberStableHoverAnchor({
        filePath: activePath,
        startLineNumber: position.lineNumber,
        startIndex: includeHit.startIndex,
        endIndex: includeHit.endIndex,
        tokenKey,
      });
      const candidates = resolveTexIncludeCandidates(
        activePath,
        includeHit.key,
        deps.getWorkspaceFiles(),
        deps.getRootFilePath?.()
      );
      if (candidates.length === 0) {
        return null;
      }
      const previewPath = candidates[0] ?? "";
      const range = createAnchorRange(position.lineNumber, includeHit.startIndex, includeHit.endIndex);
      const locations = candidates.map((p) => `- ${p}`).join("\n");

      if (candidates.length > 0 && typeof deps.requestFileExcerpt === "function") {
        return deps.requestFileExcerpt(previewPath, 1, { radius: 8, maxLines: 18 }).then((excerpt) => {
          const contents: any[] = [{ value: `\`${previewPath}:1\`` }];
          if (excerpt?.ok && Array.isArray((excerpt as any).lines)) {
            const slice = sliceExcerptAroundLine({
              startLine: (excerpt as any).startLine ?? 1,
              lines: (excerpt as any).lines,
              targetLine: 1,
              radius: 1,
              maxLines: 4,
            });
            contents.push({
              value: renderExcerpt({
                startLine: slice.startLine,
                lines: slice.lines,
                highlightLine: 1,
              }),
            });
          }
          return { contents, range };
        });
      }

      return {
        contents: [{ value: locations }],
        range,
      };
    }

    // ── User-defined macro hover ──
    // Runs last so all specific hovers (math preview, refs, colors, …) win.
    // Hovering \mymacro in text mode shows its \newcommand/\def definition
    // from the current file. (Inside math the equation preview takes over.)
    const commandToken = findCommandTokenAt(effectiveLine, cursorIndex);
    if (commandToken && commandToken.name.length > 1) {
      const definition = findMacroDefinitionInLines(
        (lineNumber) => model.getLineContent(lineNumber),
        getModelLineCountSafe(model, position.lineNumber),
        commandToken.name
      );
      if (definition && definition.lineNumber !== position.lineNumber) {
        const tokenKey = buildHoverTokenKey({
          activePath,
          lineNumber: position.lineNumber,
          startIndex: commandToken.startIndex,
          endIndex: commandToken.endIndex,
          kind: "macro-definition",
          extra: `${commandToken.name}|${definition.lineNumber}|${definition.text}`,
        });
        rememberStableHoverAnchor({
          filePath: activePath,
          startLineNumber: position.lineNumber,
          startIndex: commandToken.startIndex,
          endIndex: commandToken.endIndex,
          tokenKey,
        });
        const cached = getCachedHoverResult(tokenKey);
        if (cached) {
          return cached;
        }
        const range = createAnchorRange(
          position.lineNumber,
          commandToken.startIndex,
          commandToken.endIndex
        );
        return rememberHoverResult(tokenKey, {
          contents: [
            { value: `\`${activePath}:${definition.lineNumber}\`` },
            { value: `\`\`\`tex\n${definition.text}\n\`\`\`` },
          ],
          range,
        });
      }
    }

    return null;
  };

  ["latex", "plaintext"].forEach((languageId) => {
    monaco.languages?.registerHoverProvider?.(languageId, { provideHover });
  });

  document.addEventListener("pointermove", trackFormulaHoverPointer, { capture: true, passive: true });
  document.addEventListener("load", typesetMathHover, true);
  editorSettings.subscribe((change) => {
    if (change.kind === "flag" && change.id === "hover.formula") hoverResultCache.clear();
  });
  state.registered = true;
};
