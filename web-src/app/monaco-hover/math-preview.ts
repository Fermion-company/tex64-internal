const stripMathDelimiters = (latex: string) => {
  const value = latex.trim();
  if (!value) {
    return "";
  }
  if (value.startsWith("\\(") && value.endsWith("\\)") && value.length > 4) {
    return value.slice(2, -2).trim();
  }
  if (value.startsWith("\\[") && value.endsWith("\\]") && value.length > 4) {
    return value.slice(2, -2).trim();
  }
  if (value.startsWith("$$") && value.endsWith("$$") && value.length > 4) {
    return value.slice(2, -2).trim();
  }
  if (value.startsWith("$") && value.endsWith("$") && !value.startsWith("$$") && value.length > 2) {
    return value.slice(1, -1).trim();
  }
  return value;
};

const normalizeLatexForMathLive = (latex: string) => {
  let value = latex.trim();
  if (!value) {
    return value;
  }

  // \label / \tag / numbering suppressors are document-level metadata that
  // MathLive either ignores or renders as literal text; drop them so the
  // hover preview shows only the formula itself.
  value = value.replace(/\\label\s*\{[^{}]*\}/g, "");
  value = value.replace(/\\tag\s*\*?\s*\{[^{}]*\}/g, "");
  value = value.replace(/\\(?:nonumber|notag)\b/g, "");

  // MathLive has weak support for alignat/flalign; map them to aligned for stable hover previews.
  value = value.replace(/\\begin\{alignat\*?\}\s*\{[^}]*\}/g, "\\begin{aligned}");
  value = value.replace(/\\end\{alignat\*?\}/g, "\\end{aligned}");

  const hadFlalign = /\\begin\{flalign\*?\}/.test(value) || /\\end\{flalign\*?\}/.test(value);
  if (hadFlalign) {
    value = value.replace(/\\begin\{flalign\*?\}/g, "\\begin{aligned}");
    value = value.replace(/\\end\{flalign\*?\}/g, "\\end{aligned}");
    // flalign commonly uses redundant && anchors that degrade in MathLive; collapse to aligned-style anchors.
    value = value.replace(/&&+/g, "&");
    value = value.replace(/&\s*(\\\\)/g, "$1");
    value = value.replace(/&\s*$/gm, "");
  }

  return value;
};

const sanitizeGeneratedMathHtml = (html: string) =>
  html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/\son\w+=(["']).*?\1/gi, "")
    .replace(/\shref=(["'])\s*javascript:[\s\S]*?\1/gi, "")
    .trim();

const MATHML_NS = "http://www.w3.org/1998/Math/MathML";
const DOUBLE_BAR_TOKENS = new Set(["∥", "‖", "||", "\\|", "\\Vert", "\\lVert", "\\rVert"]);
const INVISIBLE_MATH_SPACING = /^[\s\u00a0\u2009\u200a\u2062]+$/;

const normalizeMathMlNodes = (root: Element) => {
  const doc = root.ownerDocument;
  if (!doc) {
    return;
  }
  for (const node of Array.from(root.querySelectorAll("mo, mi, mtext"))) {
    const rawText = node.textContent ?? "";
    const collapsed = rawText.replace(/\u2062/g, "").replace(/\s+/g, "").trim();
    if (!collapsed && INVISIBLE_MATH_SPACING.test(rawText)) {
      node.remove();
      continue;
    }
    if (!DOUBLE_BAR_TOKENS.has(collapsed)) {
      continue;
    }
    const row = doc.createElementNS(MATHML_NS, "mrow");
    const left = doc.createElementNS(MATHML_NS, "mo");
    left.textContent = "|";
    const right = doc.createElementNS(MATHML_NS, "mo");
    right.textContent = "|";
    row.append(left, right);
    node.replaceWith(row);
  }
};

const normalizeMathMlForSvg = (mathMl: string) => {
  if (typeof document === "undefined" || typeof XMLSerializer === "undefined") {
    return null;
  }
  const source = mathMl.replace(/&nbsp;/gi, "&#160;");
  const host = document.createElement("div");
  host.innerHTML = source;
  let root = host.querySelector("math");
  if (!root) {
    host.innerHTML = `<math xmlns="${MATHML_NS}" display="block">${source}</math>`;
    root = host.querySelector("math");
  }
  if (!root) {
    return null;
  }
  normalizeMathMlNodes(root);
  const serialized = new XMLSerializer().serializeToString(root).trim();
  return serialized || null;
};

declare const katex: {
  render: (latex: string, element: HTMLElement, options: Record<string, unknown>) => void;
} | undefined;

// A pinned preview can open directly under the pointer in a narrow split.
let pointerX = 0;
let pointerY = 0;
let passThroughRow: { top: number; bottom: number } | null = null;

export function trackFormulaHoverPointer(event: PointerEvent) {
  pointerX = event.clientX;
  pointerY = event.clientY;
  if (passThroughRow && (pointerY < passThroughRow.top || pointerY >= passThroughRow.bottom)) {
    document.querySelector(".tex64-hover-over-source")?.classList.remove("tex64-hover-over-source");
    passThroughRow = null;
  }
}

export function scrollFormulaHover(event: WheelEvent) {
  if (event.ctrlKey || !event.cancelable) return;
  const delta = event.deltaX || (event.shiftKey ? event.deltaY : 0);
  if (!delta) return;
  const target = event.target instanceof Element ? event.target.closest(".tex64-hover-formula") : null;
  const host = event.currentTarget;
  const formula = target ?? (passThroughRow && host instanceof Element ? host.querySelector(".tex64-hover-over-source") : null);
  if (!(formula instanceof HTMLElement) || !formula.isConnected || formula.scrollWidth <= formula.clientWidth) return;
  const rect = formula.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX >= rect.right ||
      event.clientY < rect.top || event.clientY >= rect.bottom) return;
  const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? parseFloat(getComputedStyle(formula).fontSize)
    : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? formula.clientWidth : 1;
  formula.scrollLeft += delta * unit;
  event.preventDefault();
  event.stopPropagation();
}

function coversSourceText(host: HTMLElement, card: DOMRect) {
  const range = document.createRange();
  for (const line of host.querySelectorAll(".view-lines .view-line")) {
    const row = line.getBoundingClientRect();
    if (row.bottom <= card.top || row.top >= card.bottom || !line.textContent?.trim()) continue;
    range.selectNodeContents(line);
    if (Array.from(range.getClientRects()).some(r => r.width && r.left < card.right && r.right > card.left)) return true;
  }
  return false;
}

const overlapsRow = (card: DOMRect, row: DOMRect) => row.top < card.bottom && row.bottom > card.top;

// The preview is an overlay: showing it never moves the source. Moving the
// source took the formula away from under the pointer, which closed the
// preview, moved the source back and opened it again.
function placeOverSource(preview: Element) {
  if (!preview.isConnected) return;
  const widget = preview.closest(".monaco-resizable-hover");
  if (!widget) return;
  const host = widget.closest<HTMLElement>(".editor-host");
  let card = widget.getBoundingClientRect();
  const hoveredLine = document.elementsFromPoint(pointerX, pointerY)
    .map((element) => element.closest(".view-line"))
    .find((line) => line && line.closest(".monaco-editor") === widget.closest(".monaco-editor"));
  let coversText = Boolean(host && card.width && card.height && coversSourceText(host, card));
  if (host && coversText) {
    // The upper corner is taken by source text: use the lower one when it is
    // free, or when the upper one hides the line being read.
    const row = hoveredLine?.getBoundingClientRect() ?? null;
    preview.classList.add("tex64-hover-low");
    const low = widget.getBoundingClientRect();
    const lowCovers = coversSourceText(host, low);
    if (!lowCovers || (row && overlapsRow(card, row) && !overlapsRow(low, row))) {
      card = low;
      coversText = lowCovers;
    } else {
      preview.classList.remove("tex64-hover-low");
    }
  }
  if (passThroughRow) {
    document.querySelector(".tex64-hover-over-source")?.classList.remove("tex64-hover-over-source");
    passThroughRow = null;
  }
  const underPointer = pointerX >= card.left && pointerX < card.right && pointerY >= card.top && pointerY < card.bottom;
  if (!underPointer) {
    // A click meant for the text below goes to the text. A formula wider than
    // the card keeps the pointer: it is scrolled there.
    if (coversText && preview.scrollWidth <= preview.clientWidth) preview.classList.add("tex64-hover-over-text");
    return;
  }
  if (!hoveredLine) return;
  preview.classList.add("tex64-hover-over-source");
  const line = hoveredLine.getBoundingClientRect();
  passThroughRow = { top: line.top, bottom: line.bottom };
}

// Monaco sanitizes arbitrary Markdown HTML. Once its preview image loads,
// typeset the expression with the same bundled fonts as the rest of TeX64.
// The image remains the fallback for commands unsupported by KaTeX.
export const typesetMathHover = (event: Event) => {
  const image = event.target;
  if (!(image instanceof HTMLImageElement) || !image.src.endsWith("#tex64-math") ||
      !image.closest(".monaco-hover")) return;
  if (typeof katex === "undefined") {
    requestAnimationFrame(() => placeOverSource(image));
    return;
  }
  const formula = document.createElement("span");
  formula.className = "tex64-hover-formula";
  try {
    katex.render(normalizeLatexForMathLive(image.alt), formula, {
      displayMode: true, throwOnError: true, trust: false, strict: "ignore",
    });
  } catch {
    requestAnimationFrame(() => placeOverSource(image));
    return;
  }
  image.replaceWith(formula);
  requestAnimationFrame(() => placeOverSource(formula));
};

export const buildMathPreviewHtml = (latex: string) => {
  const MathLiveGlobal = (window as any).MathLive;
  const convertToMathMl = MathLiveGlobal?.convertLatexToMathMl;
  const stripped = stripMathDelimiters(latex);
  if (!stripped) {
    return null;
  }
  const normalized = normalizeLatexForMathLive(stripped);
  if (!normalized) {
    return null;
  }
  try {
    const renderLatex =
      /^\\begin\{/.test(normalized) || /^\\displaystyle\b/.test(normalized)
        ? normalized
        : `\\displaystyle ${normalized}`;
    if (typeof convertToMathMl !== "function") {
      return null;
    }
    const mathMlRaw = convertToMathMl(renderLatex);
    if (typeof mathMlRaw !== "string" || !mathMlRaw.trim()) {
      return null;
    }
    const sanitized = sanitizeGeneratedMathHtml(mathMlRaw);
    if (!sanitized) {
      return null;
    }
    const renderRoot = normalizeMathMlForSvg(sanitized);
    if (!renderRoot) {
      return null;
    }

    // Measure and draw with the same typography. Let the SVG viewBox scale
    // both axes together when Monaco opens the preview in a narrow pane.
    const typography = "font:20px math;line-height:normal;display:inline-block;white-space:nowrap;";
    const probe = document.createElement("div");
    probe.style.cssText = typography + "position:fixed;left:-10000px;visibility:hidden;";
    probe.innerHTML = renderRoot;
    document.body.appendChild(probe);
    let rect: DOMRect;
    try {
      rect = probe.getBoundingClientRect();
    } finally {
      probe.remove();
    }
    if (!rect.width || !rect.height) return null;
    const width = Math.ceil(rect.width) + 4;
    const height = Math.ceil(rect.height) + 4;
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
      `<foreignObject x="2" y="2" width="${width - 2}" height="${height - 2}">`,
      `<div xmlns="http://www.w3.org/1999/xhtml" style="${typography}color:black;">${renderRoot}</div>`,
      "</foreignObject></svg>",
    ].join("");
    const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}#tex64-math`;
    const alt = stripped.replace(/&/g, "&amp;").replace(/\r?\n/g, "&#10;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    return `<img src="${dataUrl}" alt="${alt}" />`;
  } catch {
    return null;
  }
};

