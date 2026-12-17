import type { BridgeWindow } from "./types.js";
import { IMAGE_MIME_TYPES, getFileExtension } from "./files.js";

type PdfSourceStatus = { rootPath: string | null; requiresRebuild: boolean; rebuiltPaths: string[] };
const pdfSourceStates = new Map<string, PdfSourceStatus>();
const pdfSourceListeners = new Set<() => void>();
let activePdfWorkspace: string | null = null;
const normalizedPdfPath = (value: string) => value.replace(/\\/g, "/").replace(/\/$/, "");

export const updatePdfSourceState = (value: unknown, activeWorkspace = false) => {
  const payload = value as Partial<PdfSourceStatus> | null;
  if (!payload || (payload.rootPath !== null && typeof payload.rootPath !== "string")) return;
  const root = payload.rootPath ? normalizedPdfPath(payload.rootPath) : null;
  if (activeWorkspace) activePdfWorkspace = root;
  if (root) pdfSourceStates.set(root, {
    rootPath: root,
    requiresRebuild: payload.requiresRebuild === true,
    rebuiltPaths: Array.isArray(payload.rebuiltPaths) ? payload.rebuiltPaths.filter((p): p is string => typeof p === "string").map(normalizedPdfPath) : [],
  });
  for (const listener of pdfSourceListeners) listener();
};

export type ViewerMode = "hidden" | "image" | "pdf" | "unsupported";

export type LivePreviewTarget = { workspaceRoot: string | null; pdfPath: string };

type PdfBuildPreviewState = {
  state: "idle" | "building" | "success" | "failed";
  message?: string;
  pdfPath?: string;
  workspaceRoot?: string;
};

const livePdfPath = (path: string, workspaceRoot: string | null) => {
  let value = path.replace(/\\/g, "/");
  if (!/^(?:\/|[A-Za-z]:\/)/.test(value) && workspaceRoot) {
    value = `${workspaceRoot.replace(/\\/g, "/").replace(/\/+$/, "")}/${value}`;
  }
  const parts: string[] = [];
  for (const part of value.split("/")) {
    if (part === ".") continue;
    if (part === ".." && parts.length && parts[parts.length - 1] !== "..") {
      if (parts[parts.length - 1] !== "") parts.pop();
    } else parts.push(part);
  }
  return parts.join("/");
};

export type PdfSyncPayload = {
  page: number;
  x: number;
  y: number;
  /** Only roughly known (a neighbouring line stood in): shown as a band, not a box. */
  approximate?: boolean;
  /**
   * The Live revision this place was computed for, by the engine's own
   * lookup of that revision's canonical pass (goto-sync `liveRevision`).
   * Absent when the place comes from a Build's SyncTeX.
   */
  liveRevision?: { documentEpoch: number; srcRev: number; canonicalId?: number };
  /** Vertical writing: the line is a column (an approximate place is a vertical band). */
  direction?: "tate";
  pdfPath?: string;
  blockX?: number;
  blockY?: number;
  blockWidth?: number;
  blockHeight?: number;
  blocks?: Array<{ x: number; y: number; width: number; height: number; page?: number }>;
  sourceFile?: string;
  sourceLine?: number;
  sourceColumn?: number;
  // false: scroll there without the highlight (a stand-in position).
  marker?: boolean;
};

export type LivePreviewEditRequest = {
  sessionId: string;
  regionId?: string;
  kind: "text" | "math";
  file: string;
  start: { line: number; column: number };
  end: { line: number; column: number };
  baseValue: string;
  value?: string;
  replacement: string;
  cancel?: boolean;
  finish?: boolean;
  sourceRev?: number;
  sourceText?: string;
};

export type LivePreviewAnchorRequest = Pick<
  LivePreviewEditRequest,
  "sessionId" | "file" | "start" | "end" | "baseValue"
> & {
  requestId: string;
  activationId: string;
  documentEpoch: number;
  sourceText: string;
  sourceRev: number;
  previousSessionId?: string;
};

export type LivePreviewAnchorResult = Pick<
  LivePreviewAnchorRequest,
  "sessionId" | "requestId" | "activationId" | "documentEpoch" | "file" | "sourceRev"
> & {
  ok: boolean;
  sourceText?: string;
  start?: LivePreviewEditRequest["start"];
  end?: LivePreviewEditRequest["end"];
  baseValue?: string;
};

export const parseLiveSourceRequest = (value: unknown) => {
  const payload = value as { file?: unknown; line?: unknown; column?: unknown } | null | undefined;
  const file = typeof payload?.file === "string" ? payload.file : "";
  const line = Number(payload?.line);
  const column = Number(payload?.column);
  if (!file || !Number.isFinite(line) || line < 1) return null;
  return {
    file,
    line: Math.floor(line),
    column: Number.isFinite(column) && column >= 1 ? Math.floor(column) : 1,
  };
};

export const parseLiveAnchorRequest = (value: unknown): LivePreviewAnchorRequest | null => {
  const payload = value as Partial<LivePreviewAnchorRequest> | null | undefined;
  if (!payload || typeof payload.sessionId !== "string" || !payload.sessionId ||
      typeof payload.requestId !== "string" || !payload.requestId ||
      typeof payload.activationId !== "string" || !payload.activationId ||
      !Number.isInteger(payload.documentEpoch) ||
      typeof payload.file !== "string" || !payload.file ||
      typeof payload.baseValue !== "string" || typeof payload.sourceText !== "string" ||
      !Number.isInteger(payload.sourceRev) ||
      ![payload.start?.line, payload.start?.column, payload.end?.line, payload.end?.column]
        .every((item) => typeof item === "number" && Number.isInteger(item) && item >= 1)) return null;
  return payload as LivePreviewAnchorRequest;
};

export const parseLiveEditRequest = (value: unknown): LivePreviewEditRequest | null => {
  const payload = value as Partial<LivePreviewEditRequest> | null | undefined;
  const startLine = Number(payload?.start?.line);
  const startColumn = Number(payload?.start?.column);
  const endLine = Number(payload?.end?.line);
  const endColumn = Number(payload?.end?.column);
  if (typeof payload?.sessionId !== "string" || !payload.sessionId ||
      (payload.kind !== "text" && payload.kind !== "math") ||
      typeof payload.file !== "string" || !payload.file ||
      typeof payload.baseValue !== "string" || typeof payload.replacement !== "string" ||
      !Number.isFinite(startLine) || startLine < 1 ||
      !Number.isFinite(startColumn) || startColumn < 1 ||
      !Number.isFinite(endLine) || endLine < 1 ||
      !Number.isFinite(endColumn) || endColumn < 1) return null;
  return {
    ...payload,
    sourceText: typeof payload.sourceText === "string" ? payload.sourceText : undefined,
    start: { line: Math.floor(startLine), column: Math.floor(startColumn) },
    end: { line: Math.floor(endLine), column: Math.floor(endColumn) },
  } as LivePreviewEditRequest;
};

export type ViewerDeps = {
  editorViewer: HTMLElement | null;
  editorViewerImage: HTMLImageElement | null;
  editorViewerPdf: HTMLIFrameElement | null;
  editorHost: HTMLElement | null;
  onPdfReverseRequest?: (payload: {
    page: number;
    x: number;
    y: number;
    pdfPath: string | null;
    fallbackGeneration?: number;
    // the paper clicked is the one the live preview kept (showKeptPdf)
    kept?: boolean;
    context?: { word: string; prev: string | null; next: string | null };
  }) => void;
  onLiveRuntimeError?: (message: string | null) => void;
  onLiveSourceRequest?: (payload: {
    file: string;
    line: number;
    column: number;
  }) => void;
  onLiveEditRequest?: (payload: LivePreviewEditRequest) => void;
  onLiveEditAnchorRequest?: (
    request: LivePreviewAnchorRequest,
    reply: (result: LivePreviewAnchorResult) => void
  ) => void;
  /** The reader marked a place on the page and wants to talk to Axiom about it. */
  onPdfAskAxiom?: (payload: {
    page: number;
    x: number;
    y: number;
    text: string;
    pdfPath: string | null;
    /** The live preview's own source position; the static viewer has none. */
    source?: { file: string; line: number; column: number } | null;
  }) => void;
  /** The × at the end of the PDF toolbar: close the PDF where it is shown. */
  onPdfClose?: () => void;
};

export const createViewer = (deps: ViewerDeps) => {
  let viewerBlobUrl: string | null = null;
  let viewerMode: ViewerMode = "hidden";
  let pdfViewerReady = false;
  let pdfViewerPath: string | null = null;
  let savedPdfRemoved = false;
  // The PDF shown is the paper the engine kept of the manuscript, not the
  // file the tab is named after (showKeptPdf).
  let keptPdf = false;
  let pdfWorkspaceRoot: string | null = null;
  let pendingPdfSync: PdfSyncPayload | null = null;
  let pdfBuildPreview: PdfBuildPreviewState | null = null;
  // Real-time preview: when set, the pdf viewer swaps its page canvas for the
  // live engine frame (same chrome). Re-sent on every viewer "ready" so it
  // survives the pdf iframe being torn down and recreated. `hold` keeps the
  // same engine frame alive below a Build-owned static PDF; it is part of
  // this state rather than a one-shot message so a viewer that becomes ready
  // later still receives it. `expectedSrcRev` is the revision the engine
  // accepted for the first change after that Build.
  let livePreview: {
    url: string;
    generation: number;
    target: LivePreviewTarget;
    hold: boolean;
    expectedSrcRev: number | null;
  } | null = null;
  const pdfViewerUrl = new URL("pdf-viewer.html", window.location.href).toString();

  const matchingLivePreview = () => livePreview && pdfViewerPath &&
    livePdfPath(pdfViewerPath, livePreview.target.workspaceRoot) ===
      livePdfPath(livePreview.target.pdfPath, livePreview.target.workspaceRoot)
    ? livePreview : null;

  let fallbackPaper: { target: LivePreviewTarget; data: string | null; url?: string; generation?: number } | null = null;
  let sentFallbackPaper: typeof fallbackPaper = null;
  const matchingFallbackPaper = () => {
    if (!pdfViewerPath || !fallbackPaper) return null;
    const { target } = fallbackPaper;
    const root = target.workspaceRoot ? normalizedPdfPath(target.workspaceRoot) : null;
    return root === pdfWorkspaceRoot &&
      livePdfPath(target.pdfPath, target.workspaceRoot) === livePdfPath(pdfViewerPath, pdfWorkspaceRoot) ? fallbackPaper : null;
  };
  const sendFallbackPaper = () => {
    const paper = matchingFallbackPaper();
    if (!pdfViewerReady || !paper || sentFallbackPaper === paper) return;
    if (postPdfMessage({ type: "preview-open", payload: {
      path: pdfViewerPath, data: paper.data, url: paper.url, generation: paper.generation,
    } })) sentFallbackPaper = paper;
  };

  const matchingBuildPreview = () => {
    if (!pdfBuildPreview?.pdfPath || !pdfViewerPath) return null;
    if (
      pdfBuildPreview.workspaceRoot &&
      pdfWorkspaceRoot &&
      livePdfPath(pdfBuildPreview.workspaceRoot, null) !== livePdfPath(pdfWorkspaceRoot, null)
    ) return null;
    const root = pdfBuildPreview.workspaceRoot ?? pdfWorkspaceRoot;
    return livePdfPath(pdfViewerPath, root) === livePdfPath(pdfBuildPreview.pdfPath, root)
      ? pdfBuildPreview
      : null;
  };

  const needsPdfRebuild = () => {
    if (!pdfWorkspaceRoot || !pdfViewerPath) return false;
    const status = pdfSourceStates.get(pdfWorkspaceRoot);
    if (!status?.requiresRebuild) return false;
    const name = normalizedPdfPath(pdfViewerPath);
    const absolute = name.startsWith("/") || /^[A-Za-z]:\//.test(name)
      ? name : `${pdfWorkspaceRoot}/${name.replace(/^\.\//, "")}`;
    if (!absolute.startsWith(`${pdfWorkspaceRoot}/`) || absolute.split("/").includes("..")) return false;
    return !status.rebuiltPaths.includes(absolute);
  };

  const postPdfMessage = (payload: { type: string; payload?: unknown }) => {
    if (!(deps.editorViewerPdf instanceof HTMLIFrameElement)) {
      return false;
    }
    const target = deps.editorViewerPdf.contentWindow;
    if (!target) {
      return false;
    }
    if (payload.type === "open") {
      const paper = matchingFallbackPaper();
      if (!paper) sentFallbackPaper = null;
      payload = { ...payload, payload: { ...(payload.payload as object),
        previewGeneration: paper?.generation, needsRebuild: needsPdfRebuild() } };
    }
    target.postMessage({ source: "tex64-pdf", payload }, "*");
    return true;
  };

  pdfSourceListeners.add(() => {
    if (pdfViewerReady && pdfViewerPath) postPdfMessage({ type: "source-state", payload: { path: pdfViewerPath, needsRebuild: needsPdfRebuild() } });
  });

  window.addEventListener("tex64:build-state", (event) => {
    const detail = (event as CustomEvent<PdfBuildPreviewState>).detail;
    if (!detail || typeof detail.state !== "string") return;
    const wasMatching = matchingBuildPreview();
    pdfBuildPreview = detail;
    if (pdfViewerReady) {
      const buildPreview = matchingBuildPreview();
      if (buildPreview) postPdfMessage({ type: "build-state", payload: buildPreview });
      else if (wasMatching) postPdfMessage({ type: "build-state", payload: { state: "idle" } });
    }
  });

  const fallbackMath = (request: object) => (window as BridgeWindow).tex64Tdom?.fallbackMath?.({
    ...request, secondary: deps.editorViewerPdf?.id === "editor-viewer-pdf-secondary",
  });

  const ensurePdfFrame = () => {
    if (!(deps.editorViewerPdf instanceof HTMLIFrameElement)) {
      return;
    }
    const current = deps.editorViewerPdf.src;
    if (!current || !current.includes("pdf-viewer.html")) {
      pdfViewerReady = false;
      deps.editorViewerPdf.src = pdfViewerUrl;
    }
  };

  window.addEventListener("message", (event) => {
    if (!(deps.editorViewerPdf instanceof HTMLIFrameElement)) {
      return;
    }
    if (!deps.editorViewerPdf.src || event.source !== deps.editorViewerPdf.contentWindow) {
      return;
    }
    const data = event.data as { source?: string; payload?: { type?: string } };
    if (!data || data.source !== "tex64-pdf") {
      return;
    }
    const payload = data.payload;
    if (!payload || typeof payload.type !== "string") {
      return;
    }
    if (payload.type === "fallback-math") {
      const port = event.ports[0];
      if (port) {
        const request = (payload as { payload?: unknown }).payload;
        void Promise.resolve(request && typeof request === "object" ? fallbackMath(request) : null).then(
          result => port.postMessage(result), () => port.postMessage({ ok: false })
        ).finally(() => port.close());
      }
      return;
    }
    if (payload.type === "ready") {
      sentFallbackPaper = null;
      pdfViewerReady = true;
      if (pdfViewerPath) {
        // A reloaded frame has lost both its saved PDF and its live generation.
        postPdfMessage({ type: "open", payload: { path: pdfViewerPath,
          url: savedPdfRemoved ? undefined : viewerBlobUrl ?? undefined } });
        sendFallbackPaper();
      }
      postPdfMessage({ type: "live", payload: matchingLivePreview() });
      const buildPreview = matchingBuildPreview();
      postPdfMessage({ type: "build-state", payload: buildPreview ?? { state: "idle" } });
      if (pendingPdfSync) {
        postPdfMessage({ type: "sync", payload: pendingPdfSync });
        pendingPdfSync = null;
      }
      return;
    }
    if (payload.type === "reverse") {
      const detail = (payload as { payload?: unknown }).payload as
        | { page?: unknown; x?: unknown; y?: unknown; path?: unknown; context?: unknown; fallbackGeneration?: unknown }
        | null
        | undefined;
      const page = typeof detail?.page === "number" ? detail.page : Number(detail?.page);
      const x = typeof detail?.x === "number" ? detail.x : Number(detail?.x);
      const y = typeof detail?.y === "number" ? detail.y : Number(detail?.y);
      if (!Number.isFinite(page) || !Number.isFinite(x) || !Number.isFinite(y)) {
        return;
      }
      const pdfPath = typeof detail?.path === "string" ? detail.path : null;
      const rawContext = detail?.context as { word?: unknown; prev?: unknown; next?: unknown } | null | undefined;
      const text = (value: unknown) => (typeof value === "string" && value.length <= 64 ? value : null);
      const context = rawContext && text(rawContext.word)
        ? { word: text(rawContext.word) as string, prev: text(rawContext.prev), next: text(rawContext.next) }
        : undefined;
      const fallbackGeneration = typeof detail?.fallbackGeneration === "number" ? detail.fallbackGeneration : undefined;
      deps.onPdfReverseRequest?.({ page, x, y, pdfPath, fallbackGeneration, ...(keptPdf ? { kept: true } : {}),
        ...(context ? { context } : {}) });
      return;
    }
    if (payload.type === "ask-axiom") {
      const detail = (payload as { payload?: unknown }).payload as
        | { page?: unknown; x?: unknown; y?: unknown; text?: unknown; path?: unknown; source?: unknown }
        | null
        | undefined;
      const page = Number(detail?.page);
      const x = Number(detail?.x);
      const y = Number(detail?.y);
      const rawSource = detail?.source as { file?: unknown; line?: unknown; column?: unknown } | null | undefined;
      const source =
        rawSource && typeof rawSource.file === "string" && Number.isFinite(Number(rawSource.line))
          ? { file: rawSource.file, line: Number(rawSource.line), column: Number.isFinite(Number(rawSource.column)) ? Number(rawSource.column) : 1 }
          : null;
      if (!Number.isFinite(page) || (!source && (!Number.isFinite(x) || !Number.isFinite(y)))) return;
      deps.onPdfAskAxiom?.({
        page,
        x: Number.isFinite(x) ? x : 0,
        y: Number.isFinite(y) ? y : 0,
        text: typeof detail?.text === "string" ? detail.text : "",
        pdfPath: typeof detail?.path === "string" ? detail.path : null,
        ...(source ? { source } : {}),
      });
      return;
    }
    if (payload.type === "close") {
      deps.onPdfClose?.();
      return;
    }
    if (payload.type === "jump-recheck") {
      // The PDF a Build made is on screen and a Jump was made while that Build
      // ran: its line on this PDF, from the Jump code (build-ops-ui), comes
      // back as a "sync" with the same token, to this viewer only while it
      // still shows that PDF.
      const detail = (payload as { payload?: unknown }).payload as
        | { file?: unknown; line?: unknown; column?: unknown; path?: unknown; token?: unknown }
        | null
        | undefined;
      const line = Number(detail?.line);
      const column = Number(detail?.column);
      const viewerPath = pdfViewerPath;
      if (typeof detail?.file !== "string" || !detail.file || !Number.isInteger(line) || line < 1 ||
          typeof detail?.path !== "string" || !viewerPath || detail.path !== viewerPath || detail.token == null) return;
      const token = detail.token;
      window.dispatchEvent(new CustomEvent("tex64:jump-recheck", {
        detail: {
          file: detail.file,
          line,
          column: Number.isInteger(column) && column > 0 ? column : 1,
          pdfPath: viewerPath,
          reply: (place: PdfSyncPayload) => {
            if (pdfViewerReady && pdfViewerPath === viewerPath) {
              postPdfMessage({ type: "sync", payload: { ...place, recheckToken: token } });
            }
          },
        },
      }));
      return;
    }
    if (payload.type === "live-runtime-error") {
      if (!matchingLivePreview()) return;
      const error = (payload as { payload?: { code?: unknown; message?: unknown } | null }).payload;
      if (error == null) deps.onLiveRuntimeError?.(null);
      else if ((error.code === "TDOM_SHIM_UNAVAILABLE" || error.code === "TDOM_STRUCTURED_BOOT_FAILED" || error.code === "TDOM_TEX_ERROR") &&
          typeof error.message === "string" && error.message.trim()) {
        deps.onLiveRuntimeError?.(error.message);
      }
      return;
    }
    if (payload.type === "live-source") {
      if (!matchingLivePreview()) return;
      const request = parseLiveSourceRequest((payload as { payload?: unknown }).payload);
      if (request) deps.onLiveSourceRequest?.(request);
      return;
    }
    if (payload.type === "live-edit-anchor") {
      const requestedPreview = matchingLivePreview();
      if (!requestedPreview) return;
      const request = parseLiveAnchorRequest((payload as { payload?: unknown }).payload);
      if (!request) return;
      const reply = (result: LivePreviewAnchorResult) => {
        if (matchingLivePreview() !== requestedPreview) return;
        postPdfMessage({ type: "live-edit-anchor-result", payload: result });
      };
      if (deps.onLiveEditAnchorRequest) deps.onLiveEditAnchorRequest(request, reply);
      else reply({
        sessionId: request.sessionId,
        requestId: request.requestId,
        activationId: request.activationId,
        documentEpoch: request.documentEpoch,
        sourceRev: request.sourceRev,
        file: request.file,
        ok: false,
      });
      return;
    }
    if (payload.type === "live-edit") {
      if (!matchingLivePreview()) return;
      const request = parseLiveEditRequest((payload as { payload?: unknown }).payload);
      if (request) deps.onLiveEditRequest?.(request);
    }
  });

  const clearViewerUrl = () => {
    deps.onLiveRuntimeError?.(null);
    if (viewerBlobUrl) {
      URL.revokeObjectURL(viewerBlobUrl);
      viewerBlobUrl = null;
    }
  };

  const setViewerMode = (mode: ViewerMode) => {
    viewerMode = mode;
    if (deps.editorViewer instanceof HTMLElement) {
      deps.editorViewer.dataset.view = mode;
      const isVisible = mode !== "hidden";
      deps.editorViewer.classList.toggle("is-visible", isVisible);
      deps.editorViewer.setAttribute("aria-hidden", isVisible ? "false" : "true");
    }
    if (deps.editorHost instanceof HTMLElement) {
      deps.editorHost.classList.toggle("is-hidden", mode !== "hidden");
    }
  };

  const blurActiveElement = () => {
    const active = document.activeElement;
    if (active instanceof HTMLElement) {
      active.blur();
    }
  };

  const buildViewerBlobUrl = (data: string, mimeType: string) => {
    clearViewerUrl();
    const binary = window.atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    const blob = new Blob([bytes], { type: mimeType });
    viewerBlobUrl = URL.createObjectURL(blob);
    return viewerBlobUrl;
  };

  const clearPdfFrame = () => {
    if (deps.editorViewerPdf instanceof HTMLIFrameElement && deps.editorViewerPdf.src) {
      void fallbackMath({ action: "view", displayed: null, loading: null })?.catch(() => {});
      deps.editorViewerPdf.removeAttribute("src");
    }
    pdfViewerReady = false;
    sentFallbackPaper = null;
    pendingPdfSync = null;
    pdfViewerPath = null;
    pdfWorkspaceRoot = null;
  };

  const clearViewerContent = () => {
    clearViewerUrl();
    if (deps.editorViewerImage instanceof HTMLImageElement) {
      deps.editorViewerImage.removeAttribute("src");
    }
    clearPdfFrame();
  };

  const hideViewer = () => {
    clearViewerContent();
    setViewerMode("hidden");
  };

  const showUnsupportedViewer = (hint?: string) => {
    clearViewerContent();
    if (deps.editorViewer instanceof HTMLElement) {
      const message = deps.editorViewer.querySelector<HTMLElement>(".editor-viewer-message");
      const existingHint = message?.querySelector<HTMLElement>(".editor-viewer-hint");
      if (hint && message) {
        const hintElement = existingHint ?? document.createElement("p");
        hintElement.className = "editor-viewer-hint";
        hintElement.textContent = hint;
        if (!existingHint) {
          message.appendChild(hintElement);
        }
      } else {
        existingHint?.remove();
      }
    }
    setViewerMode("unsupported");
    blurActiveElement();
  };

  const showImageViewer = (path: string, data?: string, mimeType?: string) => {
    if (!data || !(deps.editorViewerImage instanceof HTMLImageElement)) {
      showUnsupportedViewer();
      return;
    }
    const resolvedMime =
      mimeType ?? IMAGE_MIME_TYPES.get(getFileExtension(path)) ?? "image/*";
    try {
      const url = buildViewerBlobUrl(data, resolvedMime);
      clearPdfFrame();
      deps.editorViewerImage.src = url;
      setViewerMode("image");
      blurActiveElement();
    } catch {
      showUnsupportedViewer();
    }
  };

  const showPdfViewer = (path: string, data?: string, mimeType?: string, preserveFocus = false, kept = false) => {
    if (!data || !(deps.editorViewerPdf instanceof HTMLIFrameElement)) {
      showUnsupportedViewer();
      return;
    }
    try {
      const url = buildViewerBlobUrl(data, mimeType ?? "application/pdf");
      savedPdfRemoved = false;
      keptPdf = kept;
      pdfViewerPath = path;
      pdfWorkspaceRoot = activePdfWorkspace;
      ensurePdfFrame();
      const payload = { url, path };
      if (pdfViewerReady) {
        // A different PDF tab cannot inherit this project's root paper or
        // send direct edits through it, even before the next preview poll.
        postPdfMessage({ type: "live", payload: matchingLivePreview() });
        postPdfMessage({ type: "open", payload });
        sendFallbackPaper();
        const buildPreview = matchingBuildPreview();
        postPdfMessage({ type: "build-state", payload: buildPreview ?? { state: "idle" } });
        if (!pendingPdfSync?.pdfPath || pendingPdfSync.pdfPath === path) {
          if (pendingPdfSync) {
            postPdfMessage({ type: "sync", payload: pendingPdfSync });
            pendingPdfSync = null;
          }
        }
      }
      setViewerMode("pdf");
      if (!preserveFocus) blurActiveElement();
    } catch {
      showUnsupportedViewer();
    }
  };

  // First paper of a manuscript whose last session's paper the engine kept.
  // Like the unbuilt one, it stands for the tab's PDF without being that
  // file: turning Live off reads the saved PDF again, or closes the tab.
  const showKeptPdf = (path: string, data?: string) => showPdfViewer(path, data, "application/pdf", true, true);

  // First paper of a manuscript. Its PDF name identifies the tab, but
  // nothing on disk exists to open. Keep keyboard focus in the source.
  const showUnbuiltPdf = (path: string) => {
    keptPdf = false;
    clearViewerContent();
    pdfViewerPath = path;
    pdfWorkspaceRoot = activePdfWorkspace;
    ensurePdfFrame();
    setViewerMode("pdf");
  };

  const showFallbackPreview = (target: LivePreviewTarget | null, data: string | null, generation?: number, url?: string) => {
    fallbackPaper = target && (data || url) ? { target, data, generation, url } : null;
    if (fallbackPaper) sendFallbackPaper();
    else {
      sentFallbackPaper = null;
      if (pdfViewerReady && pdfViewerPath) postPdfMessage({ type: "preview-open", payload: null });
    }
  };

  const syncPdf = (payload: PdfSyncPayload) => {
    if (!(deps.editorViewerPdf instanceof HTMLIFrameElement)) {
      return;
    }
    if (
      !pdfViewerReady ||
      (payload.pdfPath !== undefined && payload.pdfPath !== pdfViewerPath)
    ) {
      pendingPdfSync = payload;
      ensurePdfFrame();
      return;
    }
    const preview = matchingLivePreview();
    if (preview) {
      // The PDF frame may have been recreated while the tab was hidden.
      // Establish Live ownership synchronously before SyncTeX so the jump is
      // queued for the visible TDOM surface instead of the static fallback.
      postPdfMessage({ type: "live", payload: preview });
    }
    postPdfMessage({ type: "sync", payload });
  };

  const setLivePreview = (
    url: string | null,
    generation = 0,
    target: LivePreviewTarget | null = null,
    hold = false,
    expectedSrcRev: number | null = null,
  ) => {
    const next = url && target ? { url, generation, target, hold, expectedSrcRev } : null;
    if (livePreview?.url === next?.url && livePreview?.generation === next?.generation &&
        livePreview?.hold === next?.hold && livePreview?.expectedSrcRev === next?.expectedSrcRev &&
        livePreview?.target.workspaceRoot === next?.target.workspaceRoot &&
        livePreview?.target.pdfPath === next?.target.pdfPath) return;
    if (livePreview?.url !== next?.url || livePreview?.generation !== next?.generation ||
        livePreview?.target.workspaceRoot !== next?.target.workspaceRoot ||
        livePreview?.target.pdfPath !== next?.target.pdfPath) deps.onLiveRuntimeError?.(null);
    livePreview = next;
    if (pdfViewerReady) {
      postPdfMessage({ type: "live", payload: matchingLivePreview() });
    }
  };

  return {
    hideViewer,
    showImageViewer,
    showPdfViewer,
    showUnbuiltPdf,
    showKeptPdf,
    markSavedPdfRemoved: () => { savedPdfRemoved = true; },
    getUnbuiltPdfPath: () => viewerMode === "pdf" && (!viewerBlobUrl || savedPdfRemoved || keptPdf) ? pdfViewerPath : null,
    showFallbackPreview,
    showUnsupportedViewer,
    setViewerMode,
    getViewerMode: () => viewerMode,
    getPdfPath: () => pdfViewerPath,
    // True while keyboard focus is inside this group's PDF (or its Live frame).
    hasPdfFocus: () =>
      viewerMode === "pdf" &&
      deps.editorViewerPdf instanceof HTMLIFrameElement &&
      document.activeElement === deps.editorViewerPdf,
    openPdfFind: () => viewerMode === "pdf" && pdfViewerReady && postPdfMessage({ type: "find-open" }),
    syncPdf,
    setLivePreview,
    // The Live paper is this viewer's page canvas (not the static PDF a
    // Build holds over it): a Jump's page numbers are then Live's.
    livePaperShown: () => viewerMode === "pdf" && matchingLivePreview()?.hold === false,
  };
};
