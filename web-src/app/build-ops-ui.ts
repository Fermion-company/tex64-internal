import type { FormatTarget } from "./editor-session/types.js";
import { isTexFilePath } from "./files.js";
import type { AppContext } from "./context.js";
import { onUiLocaleChange, setLocalizedAttribute, uiText } from "./i18n.js";
import { countMarkedLines, renderBuildLog, segmentBuildLog } from "./build-log-view.js";
import type {
  BuildState,
  FormatSettingsPayload,
  IssueItem,
  IssuesStatus,
} from "./types.js";
import type { EnvStatusSummary } from "./settings-env.js";
import type { PdfSyncPayload } from "./viewer.js";
import type { ContextMenuApi, ContextMenuItem } from "./context-menu.js";
import { hideEditorNotice, showEditorNotice } from "./editor-notice.js";
import { collabSession, type CollabState } from "./collab/session.js";
import { explainedHeading } from "./explain.js";
import { autoJumpAfterBuild, jumpButtonEnabled, needsBuildAction, parkedJumpStillWanted, recheckAllowed, recheckText } from "./jump-build-rules.js";

type EditorGroupKey = "primary" | "secondary";
type SynctexForwardSource = "manual" | "auto-build" | "other";
export type BuildProgressPhase = "building" | "installing" | "cancelling";

export const resolveBuildProgressPhase = (
  message?: string,
  cancelRequested = false
): BuildProgressPhase => {
  if (cancelRequested || /cancel/i.test(message ?? "")) return "cancelling";
  if (/install/i.test(message ?? "")) return "installing";
  return "building";
};

export const resolveSynctexForwardTarget = (
  overridePath: string | null | undefined,
  activePath: string | null | undefined,
  lastBuildMainFile: string | null | undefined,
  rootPath: string | null | undefined
) => {
  const candidates = [overridePath, activePath, lastBuildMainFile, rootPath];
  return candidates.find((path) => path?.toLowerCase().endsWith(".tex")) ?? null;
};

export const resolveSynctexForwardPdfPath = (
  lastBuildMainFile: string | null | undefined,
  rootPath: string | null | undefined
) => {
  const texPath = resolveSynctexForwardTarget(null, null, lastBuildMainFile, rootPath);
  return texPath ? texPath.replace(/\.tex$/i, ".pdf") : null;
};

type EditorGroupState = {
  key: EditorGroupKey;
  root: HTMLElement | null;
  tabs: HTMLElement | null;
  tabsList: HTMLElement | null;
  editorHost: HTMLElement | null;
  currentFilePath: string | null;
  currentFileSavedContent: string | null;
  editor: unknown | null;
  openTabs: string[];
  viewer: {
    getViewerMode: () => string;
    syncPdf: (payload: PdfSyncPayload) => void;
    /** The Live paper is what this viewer shows (not a static PDF held under it). */
    livePaperShown?: () => boolean;
  };
  isDirty: boolean;
  viewStates: Map<string, unknown>;
  isApplyingFile: boolean;
  isComposing: boolean;
  compositionText: string;
  composingFilePath: string | null;
  pendingCompositionAction: (() => void) | null;
};

type BuildOpsDeps = {
  getActiveGroup: () => EditorGroupState;
  getActiveFilePath: () => string | null;
  getWorkspaceFiles: () => string[];
  getRootFilePath: () => string | null;
  getWorkspaceRootKey?: () => string | null;
  getLastBuildMainFile: () => string | null;
  getStoredCursorPosition: (path: string) => { line: number; column: number } | null;
  cacheCurrentBuffer: (group: EditorGroupState) => void;
  captureFormatTarget: () => FormatTarget | null;
  saveDirtyFiles?: () => Promise<boolean>;
  postToNative: (
    payload: { type: string; [key: string]: unknown },
    silent?: boolean
  ) => boolean;
  updateIssues: (
    count: number,
    summary: string,
    status: IssuesStatus,
    issues: IssueItem[]
  ) => void;
  setPendingBuildIssuesFocus: (value: boolean) => void;
  getEditorGroups: () => EditorGroupState[];
  requestOpenFile: (
    path: string,
    groupKey: EditorGroupKey,
    force?: boolean
  ) => boolean;
  /** Opens the PDF beside its manuscript, as that manuscript's paper unless the tab is the person's. */
  openPaper?: (path: string, groupKey: EditorGroupKey) => boolean;
  getSplitViewEnabled: () => boolean;
  setSplitViewEnabled: (enabled: boolean) => void;
  contextMenu: ContextMenuApi;
  /** main's buildTargetChoices for the file Build would build from (tex64:build:targetChoices). */
  getBuildTargetChoices?: (path: string | null, remembered: string | null) => Promise<{
    ok: boolean; workspaceRoot?: string | null; current?: string | null; candidates?: string[];
  } | null>;
  settings: {
    getPdfViewerMode: () => "window" | "tab";
    getAutoSynctexOnBuildEnabled: () => boolean;
    buildFormatSettingsPayload: () => FormatSettingsPayload;
    getRuntimeStatusSummary: () => EnvStatusSummary | null;
    checkEnvironmentStatus: () => void;
  };
};

export type BuildOpsApi = {
  documentFor: (path: string) => string | undefined;
  updateSynctexButtonState: () => void;
  /** Ask main again which documents Build can typeset (the workspace's files changed). */
  refreshBuildTargets: () => void;
  handleBuildPreviewState: (payload: {
    state: BuildState;
    pdfPath?: string;
    targetFile?: string;
    previousPdf?: boolean;
  }) => void;
  setBuildState: (state: BuildState, message?: string) => void;
  startBuild: (explicitTarget?: string) => void;
  chooseBuildTarget: (payload: { requested: string | null; candidates: string[] }) => void;
  requestFormatCurrentFile: (source: string) => void;
  handleFormatResult: (payload: {
    path: string;
    ok: boolean;
    content?: string;
    error?: string;
    source?: string;
    requestId?: string;
    stale?: boolean;
  }) => void;
  handleSaveFormatError: (formatError?: string) => void;
  handleBuildLog: (log: string | null) => void;
  requestSynctexForward: (
    overridePath?: string | null,
    options?: { fallbackToTop?: boolean; source?: SynctexForwardSource }
  ) => void;
  handleSynctexForwardResult: (payload: {
    sourcePath?: string;
    sourceLine?: number;
    ok?: boolean;
    error?: string;
    page?: number;
    x?: number;
    y?: number;
    blockX?: number;
    blockY?: number;
    blockWidth?: number;
    blockHeight?: number;
    blocks?: PdfSyncPayload["blocks"];
    pdfPath?: string | null;
    requestId?: string;
    cancelled?: boolean;
    fallback?: boolean;
    notTypeset?: boolean;
  }) => void;
  setupActionButtons: () => void;
};

export const initBuildOpsUi = (
  context: AppContext,
  deps: BuildOpsDeps
): BuildOpsApi => {
  const {
    buildButton,
    buildTargetButton,
    formatButton,
    synctexButton,
    issuesLog,
    issuesLogContent,
  } = context.dom;

  type FormatRequest = {
    id: string;
    root: string | null | undefined;
    target: FormatTarget;
    source: string;
    settings: FormatSettingsPayload;
  };
  let formatInFlight: FormatRequest | null = null;
  const formatQueue = new Map<string, FormatRequest>();
  let formatWarningShown = false;
  let currentBuildLog: string | null = null;
  let currentBuildState: BuildState = "idle";
  let preparingBuild = false;
  let preparationGeneration = 0;
  // The Build running now: the tab that started it, and the TeX file it was
  // started from (the same file, or the one a non-TeX tab builds).
  let buildSource: { path: string | null; file: string | null; workspace: string | null | undefined } | null = null;
  let buildProgressPhase: BuildProgressPhase = "building";
  let buildStartedAt = 0;
  let buildCancelRequested = false;
  let buildProgressTimer: ReturnType<typeof window.setInterval> | null = null;
  let synctexForwardRequestOrder = 0;
  // A Jump was asked for while the Build running now was running.
  let manualJumpDuringBuild = false;
  // The text that Jump's line was a line of (for its re-check, below).
  let buildJumpText: { path: string; line: number; text: string } | null = null;
  // The automatic Jump followed the last Build: a re-check would be a second move.
  let autoJumpedAfterBuild = false;
  // Re-checks waiting for main: request id -> the viewer's reply.
  const recheckReplies = new Map<string, (place: PdfSyncPayload) => void>();
  let synctexForwardLastAppliedOrder = 0;
  let synctexManualPriorityUntil = 0;
  let synctexForwardInFlight: {
    requestId: string;
    key: string;
    source: SynctexForwardSource;
    startedAt: number;
  } | null = null;
  let queuedSynctexForward: {
    overridePath: string | null;
    options: { fallbackToTop?: boolean; source?: SynctexForwardSource };
  } | null = null;
  const synctexForwardOrderByRequestId = new Map<
    string,
    {
      order: number;
      source: SynctexForwardSource;
      createdAt: number;
      path: string;
      line: number;
      column: number;
      // asked again once the Build this Jump started had succeeded
      afterBuild: boolean;
      // asked again once a Build of another document had ended
      requeued: boolean;
    }
  >();
  const synctexForwardInFlightTimeoutMs = 12000;
  const buildSynctexForwardRequestId = (() => {
    let counter = 0;
    return () => `synctex-forward-${Date.now().toString(36)}-${counter++}`;
  })();
  // The Jump button turns while its own request resolves, so a click that
  // takes a moment does not read as a dead button.
  let synctexBusyRequestId: string | null = null;
  let synctexBusyTimer: number | null = null;
  const setSynctexBusy = (requestId: string | null) => {
    synctexBusyRequestId = requestId;
    if (synctexBusyTimer !== null) window.clearTimeout(synctexBusyTimer);
    synctexBusyTimer = requestId
      ? window.setTimeout(() => setSynctexBusy(null), synctexForwardInFlightTimeoutMs)
      : null;
    if (synctexButton instanceof HTMLElement) {
      synctexButton.classList.toggle("is-busy", Boolean(requestId));
      synctexButton.setAttribute("aria-busy", requestId ? "true" : "false");
    }
  };
  const synctexErrorNotice = (error: string): { message: string; build?: boolean } => {
    if (/PDF not found|PDF has not been generated/i.test(error)) {
      return {
        message: uiText("No PDF yet. Build first.", "PDFがまだありません。先にビルドしてください。"),
        build: true,
      };
    }
    if (/SyncTeX data was not found/i.test(error)) {
      return {
        message: uiText("This PDF has no position data (SyncTeX). Build it again.", "このPDFには位置情報（SyncTeX）がありません。ビルドし直してください。"),
        build: true,
      };
    }
    if (/not part of this PDF/i.test(error)) {
      return { message: uiText("This file is not part of the PDF.", "このファイルはPDFに含まれていません。") };
    }
    if (/does not appear in the PDF|position was not found/i.test(error)) {
      return { message: uiText("This line does not appear in the PDF.", "この行はPDFに出力されていません。") };
    }
    if (/only (supports|available for) .*TeX files|No TeX file selected/i.test(error)) {
      return { message: uiText("Jump works from a .tex file.", "ジャンプは .texファイルから使えます。") };
    }
    return { message: `${uiText("Could not jump:", "ジャンプできませんでした：")} ${error}` };
  };
  const showSynctexNotice = (message: string, tone: "info" | "error", build = false) => {
    showEditorNotice(synctexButton instanceof HTMLElement ? synctexButton : null, message, {
      tone,
      owner: "jump",
      ...(build ? { action: { label: uiText("Build", "ビルド"), run: () => void startBuild() } } : {}),
    });
  };

  const canBuildFromAnotherTab = () => {
    const activeFile = deps.getActiveFilePath();
    return !preparingBuild && currentBuildState === "building" &&
      buildSource !== null && buildSource.workspace === deps.getWorkspaceRootKey?.() &&
      Boolean(activeFile && /\.tex$/i.test(activeFile) && activeFile !== buildSource.path && activeFile !== buildSource.file);
  };

  // Build is an icon (▶; while it runs, the spinner around the stop square,
  // which stops it). Its name and tooltip say what it does: before pressing,
  // the document it would typeset (#146).
  const renderBuildButton = () => {
    if (!(buildButton instanceof HTMLButtonElement)) return;
    const busy = preparingBuild || (currentBuildState === "building" && !canBuildFromAnotherTab());
    const name = busy ? uiText("Cancel build", "ビルドをキャンセル") : uiText("Build", "ビルド");
    buildButton.disabled = false;
    buildButton.classList.toggle("is-busy", busy);
    buildButton.setAttribute("aria-busy", String(busy));
    // (through the locale layer: it rewrites title and aria-label from the
    // source it recorded, which would put the markup's "Build" back)
    setLocalizedAttribute(buildButton, "aria-label", name);
    if (busy) buildButton.dataset.progressPhase = buildProgressPhase;
    else delete buildButton.dataset.progressPhase;
    const target = !busy ? currentTargetChoices()?.current : null;
    setLocalizedAttribute(buildButton, "title", target ? `${uiText("Build target", "ビルド対象")}: ${target}` : name);
    renderTargetControl(busy);
  };
  // (the tooltip's words follow the app's language)
  onUiLocaleChange?.(() => renderBuildButton());

  // ---- Build's target menu (tex64-internal #146) -------------------------
  // The documents Build can typeset for the file it would build from, from
  // main (buildTargetChoices): the menu beside Build shows them when there
  // are two or more, marks the one Build would typeset now, and a choice is
  // remembered for that file as the chooser's answer is (chosenTargets).
  type TargetChoices = { key: string; workspace: string | null; file: string | null; current: string | null; candidates: string[] };
  let targetChoices: TargetChoices | null = null;
  let targetChoicesKey: string | null = null;
  let targetChoicesTimer: number | null = null;
  let targetChoicesToken = 0;
  const targetRequest = () => {
    const workspace = deps.getWorkspaceRootKey?.() ?? null;
    const file = buildRequestFile() ?? null;
    const remembered = file ? chosenTarget(file) ?? null : null;
    return { workspace, file, remembered, key: JSON.stringify([workspace, file, remembered]) };
  };
  // The answer for the file Build would build from now; an answer for another is stale.
  const currentTargetChoices = () => {
    if (!targetChoices) return null;
    return targetChoices.key === targetRequest().key ? targetChoices : null;
  };
  // null: a newer request was made meanwhile, or the file in front changed.
  const askTargetChoices = async (request: ReturnType<typeof targetRequest>): Promise<TargetChoices | null | "stale"> => {
    if (!request.workspace || !deps.getBuildTargetChoices) return null;
    const token = ++targetChoicesToken;
    let answer: Awaited<ReturnType<NonNullable<BuildOpsDeps["getBuildTargetChoices"]>>> = null;
    try {
      answer = await deps.getBuildTargetChoices(request.file, request.remembered);
    } catch {
      answer = null;
    }
    if (token !== targetChoicesToken || targetRequest().key !== request.key) return "stale";
    if (!answer?.ok || answer.workspaceRoot !== request.workspace || !Array.isArray(answer.candidates)) return null;
    return {
      key: request.key, workspace: request.workspace, file: request.file,
      current: typeof answer.current === "string" ? answer.current : null,
      candidates: answer.candidates.filter((file): file is string => typeof file === "string" && Boolean(file)),
    };
  };
  const refreshTargetChoices = (force = false) => {
    const request = targetRequest();
    if (!force && request.key === targetChoicesKey) return;
    targetChoicesKey = request.key;
    if (targetChoicesTimer !== null) window.clearTimeout(targetChoicesTimer);
    // (after the switch or Build that asked, never in the way of typing)
    targetChoicesTimer = window.setTimeout(() => {
      targetChoicesTimer = null;
      void askTargetChoices(request).then((answer) => {
        if (answer === "stale") return;
        targetChoices = answer;
        renderBuildButton();
      });
    }, 120);
  };
  const renderTargetControl = (busy: boolean) => {
    if (!(buildTargetButton instanceof HTMLButtonElement) || !(buildButton instanceof HTMLButtonElement)) return;
    const choices = currentTargetChoices();
    const shown = Boolean(choices && choices.candidates.length >= 2);
    buildTargetButton.hidden = !shown;
    buildButton.classList.toggle("has-target-menu", shown);
    // While a Build runs Build stops it; no other one starts from here.
    buildTargetButton.disabled = busy;
    const name = uiText("Build target", "ビルド対象");
    setLocalizedAttribute(buildTargetButton, "aria-label", name);
    setLocalizedAttribute(buildTargetButton, "title", name);
  };
  const chooseTarget = (target: string, request: ReturnType<typeof targetRequest>) => {
    // (a document renamed or deleted while the menu was open is not built)
    const files = deps.getWorkspaceFiles();
    if (deps.getWorkspaceRootKey?.() !== request.workspace || (files.length > 0 && !files.includes(target))) {
      refreshTargetChoices(true);
      return;
    }
    if (request.file) chosenTargets.set(`${request.workspace ?? ""}\0${request.file}`, target);
    void startBuild(target);
    refreshTargetChoices(true);
  };
  // Opens the menu with main's answer for this moment (a % !TEX root line or
  // a document added since the last answer counts).
  // (as Build itself: busy while its own Build runs; another tab may start one)
  const buildRunning = () => preparingBuild || (currentBuildState === "building" && !canBuildFromAnotherTab());
  const openTargetMenu = async (x: number, y: number, viaKeyboard: boolean, opener: HTMLElement | null) => {
    if (buildRunning()) return;
    const request = targetRequest();
    if (!request.workspace) return;
    const answer = await askTargetChoices(request);
    if (answer === "stale") return;
    targetChoices = answer;
    renderBuildButton();
    if (!answer || answer.candidates.length === 0 || buildRunning()) return;
    deps.contextMenu.open(x, y, answer.candidates.map((path) => ({
      type: "action" as const,
      label: path,
      checked: path === answer.current,
      action: () => chooseTarget(path, request),
    })), { focus: viaKeyboard, returnFocus: opener });
  };

  const stopBuildProgressTimer = () => {
    if (buildProgressTimer !== null) window.clearInterval(buildProgressTimer);
    buildProgressTimer = null;
  };

  const startBuildProgressTimer = () => {
    if (buildProgressTimer !== null) return;
    buildProgressTimer = window.setInterval(renderBuildButton, 250);
  };

  const isEnvMissingMessage = (message: string) => {
    const lower = message.toLowerCase();
    const hasMissing = message.includes("not found") || lower.includes("not found");
    return hasMissing && lower.includes("synctex");
  };

  const firstBuildCompletedKey = "tex64.onboarding.firstBuildCompleted.v1";

  const resolveRuntimeMissingLabel = (key: string) => {
    if (key === "engine") {
      return "TeX Engine";
    }
    if (key === "latexmk") {
      return "latexmk";
    }
    if (key === "synctex") {
      return "synctex";
    }
    if (key === "latexindent") {
      return "latexindent";
    }
    return key;
  };

  const resolvePdfSyncGroup = () => {
    const active = deps.getActiveGroup();
    if (active.viewer.getViewerMode() === "pdf") return active;
    return deps.getEditorGroups().find((group) => group.key !== active.key) ?? active;
  };

  const handleBuildPreviewState = (payload: {
    state: BuildState;
    pdfPath?: string;
    targetFile?: string;
    previousPdf?: boolean;
  }) => {
    if (payload.state === "building") {
      buildHasPreviousPdf = payload.previousPdf === true && Boolean(payload.pdfPath);
      runningBuildTarget = typeof payload.targetFile === "string" && payload.targetFile ? payload.targetFile : null;
    } else runningBuildTarget = null;
  };
  // The document the running Build typesets (main names it as the Build starts).
  let runningBuildTarget: string | null = null;

  // The Live paper is on screen in a viewer (not a static PDF held under it).
  const livePaperShown = () => deps.getEditorGroups().some((group) =>
    group.viewer.getViewerMode() === "pdf" && group.viewer.livePaperShown?.() === true);
  // The Build running now had a PDF before it (jump-build-rules.ts).
  let buildHasPreviousPdf = false;

  const updateSynctexButtonState = () => {
    refreshTargetChoices();
    renderBuildButton();
    if (!(synctexButton instanceof HTMLButtonElement)) {
      return;
    }
    const targetPath = resolveSynctexForwardTarget(
      null,
      deps.getActiveFilePath(),
      deps.getLastBuildMainFile(),
      deps.getRootFilePath()
    );
    const enabled = jumpButtonEnabled({
      hasTarget: Boolean(targetPath),
      preparingBuild,
      building: currentBuildState === "building",
      previousPdf: buildHasPreviousPdf,
      livePaper: livePaperShown(),
    });
    synctexButton.disabled = !enabled;
    synctexButton.style.display = "inline-flex";
  };

  // The <details> outlives every build, so the toggle handler is bound once and
  // reads whichever line the latest log marked first. Scroll the transcript box
  // itself rather than scrollIntoView, which would drag the whole panel along.
  let markedTarget: HTMLElement | null = null;
  let revealPending = false;
  const revealMarkedLine = () => {
    if (!markedTarget || !(issuesLogContent instanceof HTMLElement)) {
      return;
    }
    // A build usually finishes while the Issues tab is still hidden, and you
    // cannot scroll a box that has no height yet — the assignment is silently
    // dropped. Stay pending until the box is actually laid out.
    if (issuesLogContent.clientHeight <= 0) {
      return;
    }
    issuesLogContent.scrollTop = Math.max(
      0,
      markedTarget.offsetTop - issuesLogContent.clientHeight / 2
    );
    revealPending = false;
  };
  if (issuesLog instanceof HTMLElement) {
    issuesLog.addEventListener("toggle", () => {
      if (issuesLog.hasAttribute("open")) {
        revealMarkedLine();
      }
    });
  }
  if (issuesLogContent instanceof HTMLElement && typeof ResizeObserver === "function") {
    new ResizeObserver(() => {
      if (revealPending) {
        revealMarkedLine();
      }
    }).observe(issuesLogContent);
  }

  const handleBuildLog = (log: string | null) => {
    currentBuildLog = log;
    let firstMarked: HTMLElement | null = null;
    let markedCount = 0;
    if (issuesLogContent instanceof HTMLElement) {
      if (log) {
        firstMarked = renderBuildLog(issuesLogContent, log);
        markedCount = countMarkedLines(segmentBuildLog(log));
      } else {
        issuesLogContent.replaceChildren();
      }
    }
    if (issuesLog instanceof HTMLElement) {
      issuesLog.classList.toggle("is-hidden", !log);
      if (!log) {
        issuesLog.removeAttribute("open");
      }
      const summary = issuesLog.querySelector(".issues-log-summary");
      if (summary instanceof HTMLElement) {
        summary.dataset.noI18n = "";
        summary.textContent =
          markedCount > 0
            ? uiText(`Detailed log (${markedCount} marked)`, `詳細ログ（該当${markedCount}件）`)
            : uiText("Detailed log", "詳細ログ");
      }
      // Open on arrival: if there is something to say, the transcript is worth
      // seeing without a second click. Thousands of lines of package banners
      // are useless unless you land on the part that matters, so scroll to the
      // first mark — once now, and again if it is closed and reopened.
      if (log) {
        issuesLog.setAttribute("open", "");
      }
      markedTarget = firstMarked;
      revealPending = Boolean(firstMarked);
      if (firstMarked) {
        // Two frames: the first lets the freshly opened <details> lay out, so
        // clientHeight is real when the scroll offset is computed. If the panel
        // is still hidden the ResizeObserver picks it up when it is shown.
        requestAnimationFrame(() => requestAnimationFrame(revealMarkedLine));
      }
    }
  };

  const flushQueuedSynctexForward = () => {
    if (!queuedSynctexForward) {
      return;
    }
    const queued = queuedSynctexForward;
    queuedSynctexForward = null;
    window.setTimeout(() => {
      requestSynctexForward(queued.overridePath, queued.options);
    }, 0);
  };

  const requestSynctexForward = (
    overridePath?: string | null,
    options: { fallbackToTop?: boolean; source?: SynctexForwardSource; afterBuild?: boolean; requeued?: boolean } = {}
  ) => {
    const activeGroup = deps.getActiveGroup();
    const activePath = deps.getActiveFilePath();
    const lastBuildMainFile = deps.getLastBuildMainFile();
    const rootPath = deps.getRootFilePath();
    const targetPath = resolveSynctexForwardTarget(
      overridePath,
      activePath,
      lastBuildMainFile,
      rootPath
    );
    if (!targetPath) {
      if ((options.source ?? "manual") === "manual") {
        showSynctexNotice(uiText("Jump works from a .tex file.", "ジャンプは .texファイルから使えます。"), "info");
      }
      return;
    }
    const sourceGroup = [activeGroup, ...deps.getEditorGroups()].find(
      (group) => group.currentFilePath === targetPath
    );
    const editor = sourceGroup?.editor as {
      getPosition?: () => { lineNumber: number; column: number };
      getValue?: () => string;
    } | null | undefined;
    const position = editor?.getPosition?.() ?? null;
    // The caret's line is a line of this text; main carries it into the
    // numbering of whatever answers (the last Build read an older text).
    const editorText = position ? editor?.getValue?.() : undefined;
    const storedPosition = deps.getStoredCursorPosition(targetPath);
    const line = position?.lineNumber ?? storedPosition?.line ?? 1;
    const column = position?.column ?? storedPosition?.column ?? 1;
    const source = options.source ?? "manual";
    if (source === "manual") {
      synctexManualPriorityUntil = Date.now() + 5000;
      // This Build's own Jump will not be followed by another when it ends,
      // and is asked about again on the PDF that Build makes (re-check).
      if (currentBuildState === "building") {
        manualJumpDuringBuild = true;
        buildJumpText = typeof editorText === "string" ? { path: targetPath, line, text: editorText } : null;
      }
      // The last Jump's note is about another line.
      hideEditorNotice("jump");
    }
    const requestKey = [
      targetPath,
      String(line),
      String(column),
      deps.settings.getPdfViewerMode(),
    ].join("|");
    if (synctexForwardInFlight) {
      const inFlightAgeMs = Date.now() - synctexForwardInFlight.startedAt;
      if (inFlightAgeMs <= synctexForwardInFlightTimeoutMs) {
        // The same line already resolving for a click: nothing to add. For
        // the post-build jump it is the click's turn: a request of its own
        // (the automatic one never falls back to the first page, and its
        // result is dropped once a click has priority).
        if (
          synctexForwardInFlight.key === requestKey &&
          !(source === "manual" && synctexForwardInFlight.source !== "manual")
        ) {
          return;
        }
        // A click from another line replaces the pending one outright (the
        // main process drops the older request); waiting for it made the
        // second click look ignored.
        if (source !== "manual") {
          queuedSynctexForward = {
            overridePath: targetPath,
            options: {
              fallbackToTop: options.fallbackToTop === true,
              source,
            },
          };
          return;
        }
      }
      synctexForwardInFlight = null;
      queuedSynctexForward = null;
    }
    const requestId = buildSynctexForwardRequestId();
    const order = ++synctexForwardRequestOrder;
    synctexForwardOrderByRequestId.set(requestId, {
      order,
      source,
      createdAt: Date.now(),
      path: targetPath,
      line,
      column,
      afterBuild: options.afterBuild === true,
      requeued: options.requeued === true,
    });
    synctexForwardInFlight = {
      requestId,
      key: requestKey,
      source,
      startedAt: Date.now(),
    };
    if (source === "manual") setSynctexBusy(requestId);
    while (synctexForwardOrderByRequestId.size > 256) {
      const oldestRequestId = synctexForwardOrderByRequestId.keys().next().value;
      if (!oldestRequestId) {
        break;
      }
      synctexForwardOrderByRequestId.delete(oldestRequestId);
    }
    deps.postToNative({
      type: "synctex:forward",
      requestId,
      source,
      path: targetPath,
      // main resolves the document (and its real PDF) like a Build would. A
      // document chosen for this file, or the one the post-Build jump follows,
      // is named explicitly.
      documentMainFile: (source === "auto-build" ? lastBuildMainFile : null) ??
        chosenTarget(targetPath) ?? undefined,
      line,
      column,
      ...(typeof editorText === "string" ? { text: editorText } : {}),
      // Live's page numbers only for the Live paper (a held static PDF has its own)
      livePaper: livePaperShown(),
      fallbackToTop: options.fallbackToTop === true,
      pdfViewerMode: deps.settings.getPdfViewerMode(),
    });
  };

  const setBuildState = (state: BuildState, message?: string) => {
    const wasBusy = currentBuildState === "building";
    if (state === "building" && !wasBusy) {
      manualJumpDuringBuild = false;
      autoJumpedAfterBuild = false;
      buildJumpText = null;
    }
    const jumpedDuringBuild = manualJumpDuringBuild;
    if (state !== "building") {
      manualJumpDuringBuild = false;
      buildHasPreviousPdf = false;
    }
    currentBuildState = state;
    // (a Jump that started this Build jumps on its PDF: the automatic one stays out)
    // (a Jump parked for another document's turn does not follow this one)
    const jumpFollowsBuild = state === "success" && pendingJumpAfterBuild?.started === true && !pendingJumpAfterBuild.queued;
    if (state === "building" && pendingJumpAfterBuild) pendingJumpAfterBuild.started = true;
    else if (state === "success" || state === "failed" || state === "idle") resumeJumpAfterBuild(state);
    if (state === "success" || state === "failed" || state === "idle") {
      const check = pickCheck;
      pickCheck = null;
      const built = deps.getLastBuildMainFile();
      if (check && state === "success" && built && check.workspace === (deps.getWorkspaceRootKey?.() ?? null)) {
        const key = chosenKey(check.file);
        const pick = chosenTargets.get(key);
        if (pick && pick !== built) chosenTargets.delete(key);
      }
    }
    const isBusy = state === "building";
    if (isBusy) {
      if (!wasBusy) {
        buildStartedAt = Date.now();
        buildCancelRequested = false;
      }
      buildProgressPhase = resolveBuildProgressPhase(message, buildCancelRequested);
      startBuildProgressTimer();
    } else {
      stopBuildProgressTimer();
      buildStartedAt = 0;
      buildCancelRequested = false;
      buildProgressPhase = "building";
      // (the document last built is a candidate; a pick may have been dropped)
      if (wasBusy) refreshTargetChoices(true);
    }
    updateSynctexButtonState();
    if (state === "success") {
      try {
        localStorage.setItem(firstBuildCompletedKey, "1");
      } catch {
        // ignore storage failures
      }
      if (autoJumpAfterBuild({ enabled: deps.settings.getAutoSynctexOnBuildEnabled(), jumpedDuringBuild, jumpFollowsBuild })) {
        // Target the .tex the user is actively editing (incl. an \input-ed
        // sub-file) so SyncTeX jumps to the live cursor; fall back to the built
        // main file when the active tab isn't a .tex (e.g. the PDF or a .bib).
        const activePath = deps.getActiveFilePath();
        const targetPath =
          isTexFilePath(activePath)
            ? activePath
            : deps.getLastBuildMainFile() ?? deps.getRootFilePath() ?? null;
        if (isTexFilePath(targetPath)) {
          autoJumpedAfterBuild = true;
          requestSynctexForward(targetPath, {
            fallbackToTop: false,
            source: "auto-build",
          });
        }
      }
    }
    if (state === "failed") {
      deps.setPendingBuildIssuesFocus(true);
    } else if (state !== "building") {
      deps.setPendingBuildIssuesFocus(false);
    }
    if (message && state === "building") {
      deps.updateIssues(0, message, "info", []);
    }
  };

  const cancelBuild = () => {
    if (preparingBuild) {
      preparingBuild = false;
      preparationGeneration += 1;
      setBuildState("idle");
      return;
    }
    if (currentBuildState === "building") {
      const ok = deps.postToNative({ type: "build:cancel" });
      if (ok) {
        buildCancelRequested = true;
        buildProgressPhase = "cancelling";
        renderBuildButton();
        deps.updateIssues(0, uiText("Canceling build…", "ビルドをキャンセル中…"), "info", []);
      }
    }
  };

  // Fragment → document chosen in the chooser, per workspace, for this session.
  const chosenTargets = new Map<string, string>();
  const chosenKey = (file: string) => `${deps.getWorkspaceRootKey?.() ?? ""}\0${file}`;
  // A pick stands while its document is in the workspace (a renamed or
  // deleted document drops it, for Build, Jump and the other readers).
  const chosenTarget = (file: string) => {
    const key = chosenKey(file);
    const target = chosenTargets.get(key);
    if (!target) return undefined;
    const files = deps.getWorkspaceFiles();
    if (files.length > 0 && !files.includes(target)) {
      chosenTargets.delete(key);
      return undefined;
    }
    return target;
  };
  // A Build that main resolved from a file with a pick, without asking: when
  // it built another document (a % !TEX root line, Settings › Main TeX, the
  // only owner left), that rule now decides and the pick is dropped.
  let pickCheck: { workspace: string | null; file: string } | null = null;
  let chooserDialog: HTMLDialogElement | null = null;

  // A Jump whose document had no PDF yet: the Build it started, and the file
  // to jump from once that Build succeeds.
  // `queued`: the Build running was another document's; this Jump builds its
  // own once that one ends. `requeued`: this Jump has already been asked again
  // once after a Build of another document (it is not asked a second time).
  let pendingJumpAfterBuild: {
    path: string; target: string | null; workspaceKey: string | null; started: boolean;
    queued?: boolean; requeued?: boolean;
  } | null = null;
  const resumeJumpAfterBuild = (state: BuildState) => {
    const pending = pendingJumpAfterBuild;
    if (!pending) return;
    // setBuildState("idle") also runs while startBuild saves files first.
    if (!pending.started) {
      if (state === "failed") pendingJumpAfterBuild = null;
      return;
    }
    pendingJumpAfterBuild = null;
    if (deps.getWorkspaceRootKey?.() !== pending.workspaceKey) return;
    const built = deps.getLastBuildMainFile();
    // The Build that ended was another document's (whether it succeeded or
    // not): ask again, as a Jump with no Build running; one without a PDF
    // builds its own document now. Once, so two names for one document
    // cannot keep building it.
    const another = pending.queued || (state === "success" && built && pending.target && built !== pending.target);
    if (another) {
      // Only while the reader is still where the Jump was made: the file in
      // front, its tab open. Otherwise it is dropped without a word (#133).
      if (state !== "idle" && !pending.requeued && parkedJumpStillWanted({
        jumpPath: pending.path, activePath: deps.getActiveFilePath(),
        openTabs: deps.getEditorGroups().flatMap((group) => group.openTabs),
      })) {
        window.setTimeout(() => requestSynctexForward(pending.path, { fallbackToTop: true, source: "manual", requeued: true }), 0);
      }
      return;
    }
    if (state !== "success") return;
    window.setTimeout(() => requestSynctexForward(pending.path, { fallbackToTop: true, source: "manual", afterBuild: true }), 0);
  };

  // Main could not decide which document to build (a fragment included by two
  // documents, or several documents and no root): one dialog, one answer. The
  // answer is reused for that file while the question stays the same (its
  // document is still one of the candidates); otherwise it is asked again.
  const chooseBuildTarget = (payload: { requested: string | null; candidates: string[] }) => {
    const requested = typeof payload?.requested === "string" ? payload.requested : null;
    const remembered = requested ? chosenTarget(requested) : undefined;
    if (remembered && Array.isArray(payload.candidates) && payload.candidates.includes(remembered)) {
      void startBuild(remembered);
      return;
    }
    if (requested && remembered) chosenTargets.delete(chosenKey(requested));
    openTargetChooser({ ...payload, onPick: (path) => void startBuild(path) });
  };

  const openTargetChooser = (payload: { requested: string | null; candidates: string[]; onPick: (path: string) => void }) => {
    const candidates = Array.isArray(payload?.candidates) ? payload.candidates.filter((c) => typeof c === "string" && c) : [];
    if (candidates.length === 0) return;
    const requested = typeof payload.requested === "string" ? payload.requested : null;
    const workspaceKey = deps.getWorkspaceRootKey?.() ?? null;
    chooserDialog?.close();
    const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = "") => {
      const node = document.createElement(tag);
      node.className = className;
      node.textContent = text;
      return node;
    };
    const dialog = el("dialog", "history-confirm build-target-dialog");
    const title = el("h2", "", uiText("Build target", "ビルド対象"));
    const note = el("p", "build-target-note", requested
      ? uiText(`${requested} belongs to more than one document.`, `${requested}は複数の文書から読み込まれています。`)
      : uiText("No main file is set.", "メインTeXが決まっていません。"));
    const list = el("div", "build-target-list");
    list.setAttribute("role", "listbox");
    const pick = (path: string) => {
      dialog.close();
      if (deps.getWorkspaceRootKey?.() !== workspaceKey) return;
      if (requested) chosenTargets.set(`${workspaceKey ?? ""}\0${requested}`, path);
      payload.onPick(path);
    };
    candidates.forEach((path, index) => {
      const row = el("button", "history-button build-target-row", path);
      row.type = "button";
      row.setAttribute("role", "option");
      if (index === 0) row.autofocus = true;
      row.addEventListener("click", () => pick(path));
      list.append(row);
    });
    const titleRow = explainedHeading(title, requested
      ? uiText("Remembered for this file until the app closes. A % !TEX root line in the file settles it for good.", "この起動中はこのファイルについて記憶します。ファイル先頭の% !TEX root行で固定できます。")
      : uiText("Settings › Main TeX fixes the choice for this folder.", "設定の「メインTeX」でこのフォルダの既定にできます。"));
    const actions = el("div", "history-confirm-actions");
    const cancel = el("button", "history-button", uiText("Cancel", "キャンセル"));
    cancel.type = "button";
    cancel.addEventListener("click", () => dialog.close());
    actions.append(cancel);
    dialog.append(...titleRow, note, list, actions);
    dialog.addEventListener("close", () => {
      dialog.remove();
      if (chooserDialog === dialog) chooserDialog = null;
    });
    document.body.append(dialog);
    chooserDialog = dialog;
    dialog.showModal();
  };

  // A guest who just joined may still be receiving the host's figures: the
  // build waits for them and starts when they are in. "Build now" (or Build
  // pressed again) does not wait.
  let awaitingFiles: (() => void) | null = null;
  let buildWithoutWaiting = false;
  const stopAwaitingFiles = () => {
    awaitingFiles?.();
    awaitingFiles = null;
    hideEditorNotice("build-files");
  };
  const incomingFiles = (state: CollabState) => (state.active && state.role === "guest" && state.incoming && state.incoming.files > 0 ? state.incoming : null);
  const awaitFiles = (explicitTarget: string | undefined, incoming: { files: number; bytes: number }) => {
    const megabytes = incoming.bytes >= 1048576 ? `${(incoming.bytes / 1048576).toFixed(incoming.bytes >= 10 * 1048576 ? 0 : 1)} MB` : `${Math.max(1, Math.round(incoming.bytes / 1024))} KB`;
    const unsubscribe = collabSession.onChange((state) => {
      if (incomingFiles(state)) return;
      stopAwaitingFiles();
      if (state.active) void startBuild(explicitTarget);
    });
    awaitingFiles = () => unsubscribe();
    showEditorNotice(buildButton instanceof HTMLElement ? buildButton : null, uiText(
      `Waiting for ${incoming.files} file(s) from the host (${megabytes}); the build starts when they arrive.`,
      `ホストからのファイルを待っています（残り${incoming.files}件・${megabytes}）。届きしだいビルドします。`,
    ), {
      owner: "build-files",
      durationMs: 10000,
      action: { label: uiText("Build now", "今すぐビルド"), run: () => { stopAwaitingFiles(); buildWithoutWaiting = true; void startBuild(explicitTarget); } },
    });
  };

  // The TeX file main resolves Build's document from (magic root, the
  // including document, the workspace root). A non-TeX tab (.bib, .sty, an
  // image, the PDF) builds, as in v0.1.32, the other pane's TeX file, else the
  // last document built, else the workspace root.
  function buildRequestFile(): string | undefined {
    const initiatingFile = deps.getActiveFilePath();
    const isTex = (file: string | null | undefined): file is string => Boolean(file && /\.tex$/i.test(file));
    const workspaceFiles = deps.getWorkspaceFiles();
    const present = (file: string | null | undefined) =>
      isTex(file) && (workspaceFiles.length === 0 || workspaceFiles.includes(file)) ? file : undefined;
    return (isTex(initiatingFile) ? initiatingFile : undefined) ??
      deps.getEditorGroups().find((group) => isTex(group.currentFilePath))?.currentFilePath ??
      present(deps.getLastBuildMainFile()) ?? present(deps.getRootFilePath()) ?? undefined;
  }

  const startBuild = async (explicitTarget?: string) => {
    if (preparingBuild || (currentBuildState === "building" && !canBuildFromAnotherTab())) return;
    const now = buildWithoutWaiting || awaitingFiles !== null;
    buildWithoutWaiting = false;
    stopAwaitingFiles();
    const incoming = now ? null : incomingFiles(collabSession.getState());
    if (incoming) {
      awaitFiles(explicitTarget, incoming);
      return;
    }

    const runtimeSummary = deps.settings.getRuntimeStatusSummary();
    if (!runtimeSummary || !runtimeSummary.hasAnyResult) {
      // Environment hasn't been checked yet — trigger an async check but
      // proceed to build anyway. The main process has its own
      // ensureRuntimeReadyForBuild() that will block and report errors if
      // required tools are missing. Previously this path returned early,
      // which prevented the spinner from ever appearing ("stops midway").
      deps.settings.checkEnvironmentStatus();
    } else if (runtimeSummary.requiredChecksComplete && !runtimeSummary.runtimeReady) {
      const missing = runtimeSummary.missingRequired.map((item) =>
        resolveRuntimeMissingLabel(item)
      );
      const summaryText =
        missing.length > 0
          ? uiText(`Missing runtime environment: ${missing.join(", ")}`, `Runtime Environmentが不足しています: ${missing.join(", ")}`)
          : uiText("Runtime environment is missing.", "Execution environment is insufficient.");
      const issues =
        runtimeSummary.missingRequired.length > 0
          ? runtimeSummary.missingRequired.map((item) => ({
              severity: "error" as const,
              message: uiText(
                `${resolveRuntimeMissingLabel(item)} is not detected. Check Settings > Build.`,
                `${resolveRuntimeMissingLabel(item)} is not detected. Please check Settings > Build.`
              ),
              action: "open-runtime" as const,
            }))
          : [
              {
                severity: "error" as const,
                message: uiText("Runtime environment is missing. Check Settings > Build.", "Execution environment is insufficient. Please check Settings > Build."
                ),
                action: "open-runtime" as const,
              },
            ];
      deps.updateIssues(issues.length, summaryText, "error", issues);
      deps.setPendingBuildIssuesFocus(true);
      return;
    }

    deps.cacheCurrentBuffer(deps.getActiveGroup());
    const buildWorkspace = deps.getWorkspaceRootKey?.();
    // (another source's Build is still running)
    const concurrent = currentBuildState === "building";

    // Both are taken before the saves (the user may switch tabs meanwhile):
    // the initiating tab, for the button's busy state, and the TeX file main
    // resolves the document from (buildRequestFile).
    const initiatingFile = deps.getActiveFilePath();
    const mainFile = buildRequestFile();

    if (deps.saveDirtyFiles) {
      const generation = ++preparationGeneration;
      preparingBuild = true;
      setBuildState("building");
      let saved = false;
      try { saved = await deps.saveDirtyFiles(); } catch { /* save path reports the error */ }
      if (generation !== preparationGeneration) return;
      preparingBuild = false;
      if (!saved) { setBuildState("failed"); return; }
      if (buildWorkspace !== deps.getWorkspaceRootKey?.()) { setBuildState("idle"); return; }
    }

    const engine = localStorage.getItem("tex64.compileEngine") || "lualatex";

    const payload: {
      type: string;
      mainFile?: string;
      targetFile?: string;
      format?: boolean;
      formatSettings?: FormatSettingsPayload;
      engine?: string;
      pdfViewerMode?: "window" | "tab";
    } = { type: "build" };
    if (explicitTarget) {
      payload.targetFile = explicitTarget;
    } else if (mainFile) {
      payload.mainFile = mainFile;
    }
    if (engine) {
      payload.engine = engine;
    }
    payload.pdfViewerMode = deps.settings.getPdfViewerMode();
    payload.formatSettings = deps.settings.buildFormatSettingsPayload();

    if (deps.postToNative(payload)) {
      buildSource = { path: initiatingFile, file: explicitTarget ? initiatingFile : mainFile ?? null, workspace: buildWorkspace };
      pickCheck = !explicitTarget && !concurrent && mainFile && chosenTarget(mainFile)
        ? { workspace: buildWorkspace ?? null, file: mainFile }
        : null;
      setBuildState("building");
      handleBuildLog(null);
      deps.updateIssues(0, uiText("Starting build.", "Start the build."), "info", []);
    } else {
      const message = uiText("The build request could not be started.", "ビルドを開始できませんでした。");
      setBuildState("failed", message);
      deps.updateIssues(1, message, "error", [{ severity: "error", message }]);
    }
  };

  const dispatchNextFormat = () => {
    if (formatInFlight) return;
    for (const [path, request] of formatQueue) {
      formatQueue.delete(path);
      if (request.root !== deps.getWorkspaceRootKey?.() || !request.target.isCurrent()) continue;
      formatInFlight = request;
      if (deps.postToNative({
        type: "formatFile", path, content: request.target.content, source: request.source,
        formatSettings: request.settings, requestId: request.id, expectedWorkspaceRoot: request.root,
      })) return;
      formatInFlight = null;
      handleSaveFormatError(uiText("Failed to request formatting.", "整形を開始できませんでした。"));
    }
  };

  const requestFormatCurrentFile = (source: string) => {
    const target = deps.captureFormatTarget();
    if (!target) return;
    formatQueue.set(target.path, {
      id: crypto.randomUUID(), root: deps.getWorkspaceRootKey?.(), target, source,
      settings: deps.settings.buildFormatSettingsPayload(),
    });
    dispatchNextFormat();
  };

  const handleSaveFormatError = (formatError?: string) => {
    if (formatError && !formatWarningShown) {
      formatWarningShown = true;
      deps.updateIssues(1, formatError, "info", [
        { severity: "warning", message: formatError },
      ]);
    }
  };

  const handleFormatResult = (payload: {
    path: string;
    ok: boolean;
    content?: string;
    error?: string;
    source?: string;
    requestId?: string;
    stale?: boolean;
  }) => {
    const request = formatInFlight;
    if (!request || request.id !== payload.requestId || request.target.path !== payload.path) return;
    formatInFlight = null;
    if (!payload.stale && request.root === deps.getWorkspaceRootKey?.() && request.target.isCurrent()) {
      if (!payload.ok) {
        handleSaveFormatError(payload.error ?? uiText("Formatting failed.", "整形できませんでした。"));
      } else if (typeof payload.content === "string") {
        void request.target.apply(payload.content).catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          deps.updateIssues(1, message, "error", [{ severity: "error", message }]);
        });
      }
    }
    dispatchNextFormat();
  };

  // The viewer's re-check (viewer.ts "jump-recheck"): the PDF a Build made is
  // on screen and a Jump was made while that Build ran. Its line on that PDF,
  // from main (source "recheck": that PDF only, never a Build, never Live),
  // goes back to that viewer, which moves only if the line is out of view.
  // It is not a Jump of the reader's: no notice, no priority over another
  // Jump, and none after the automatic one.
  window.addEventListener("tex64:jump-recheck", (event) => {
    const detail = (event as CustomEvent<{
      file: string; line: number; column: number; pdfPath: string; reply: (place: PdfSyncPayload) => void;
    }>).detail;
    if (!detail || typeof detail.reply !== "function") return;
    if (!recheckAllowed({ preparingBuild, building: currentBuildState === "building", autoJumped: autoJumpedAfterBuild })) return;
    const shown = deps.getEditorGroups().find((group) => group.currentFilePath === detail.file);
    const current = (shown?.editor as { getValue?: () => string } | null | undefined)?.getValue?.();
    const text = recheckText({ jump: buildJumpText, file: detail.file, line: detail.line, current });
    const requestId = buildSynctexForwardRequestId();
    recheckReplies.set(requestId, detail.reply);
    while (recheckReplies.size > 8) recheckReplies.delete(recheckReplies.keys().next().value as string);
    deps.postToNative({
      type: "synctex:forward",
      requestId,
      source: "recheck",
      path: detail.file,
      line: detail.line,
      column: detail.column,
      pdfPath: detail.pdfPath,
      ...(typeof text === "string" ? { text } : {}),
      fallbackToTop: false,
      livePaper: false,
      pdfViewerMode: "tab",
    }, true);
  });

  const handleSynctexForwardResult = (payload: {
    sourcePath?: string;
    sourceLine?: number;
    ok?: boolean;
    error?: string;
    page?: number;
    x?: number;
    y?: number;
    blockX?: number;
    blockY?: number;
    blockWidth?: number;
    blockHeight?: number;
    blocks?: PdfSyncPayload["blocks"];
    pdfPath?: string | null;
    requestId?: string;
    cancelled?: boolean;
    fallback?: boolean;
    notTypeset?: boolean;
    liveRevision?: { documentEpoch: number; srcRev: number; canonicalId?: number };
    direction?: string;
  }) => {
    if (!payload) {
      return;
    }
    const recheckReply = typeof payload.requestId === "string" ? recheckReplies.get(payload.requestId) : undefined;
    if (recheckReply) {
      recheckReplies.delete(payload.requestId as string);
      if (payload.ok !== true || payload.notTypeset === true || typeof payload.page !== "number") return;
      const place: PdfSyncPayload = { page: payload.page, x: payload.x ?? 0, y: payload.y ?? 0 };
      if (typeof payload.blockX === "number") place.blockX = payload.blockX;
      if (typeof payload.blockY === "number") place.blockY = payload.blockY;
      if (typeof payload.blockWidth === "number" && payload.blockWidth > 0) place.blockWidth = payload.blockWidth;
      if (typeof payload.blockHeight === "number" && payload.blockHeight > 0) place.blockHeight = payload.blockHeight;
      if (Array.isArray(payload.blocks) && payload.blocks.length > 1) place.blocks = payload.blocks.slice(0, 32);
      if ((payload as { approximate?: boolean }).approximate === true) place.approximate = true;
      if (payload.direction === "tate") place.direction = "tate";
      recheckReply(place);
      return;
    }
    const payloadRequestId =
      typeof payload.requestId === "string" && payload.requestId.trim()
        ? payload.requestId
        : null;
    if (payloadRequestId && payloadRequestId === synctexBusyRequestId) {
      setSynctexBusy(null);
    }
    const matchedInFlight = Boolean(
      payloadRequestId &&
        synctexForwardInFlight &&
        synctexForwardInFlight.requestId === payloadRequestId
    );
    if (matchedInFlight) {
      synctexForwardInFlight = null;
    }
    const payloadMeta = payloadRequestId
      ? synctexForwardOrderByRequestId.get(payloadRequestId) ?? null
      : null;
    const payloadOrder = payloadMeta?.order ?? null;
    if (payload.cancelled === true) {
      if (matchedInFlight) {
        flushQueuedSynctexForward();
      }
      return;
    }
    if (payloadMeta?.source === "auto-build" && Date.now() < synctexManualPriorityUntil) {
      if (matchedInFlight) {
        flushQueuedSynctexForward();
      }
      return;
    }
    if (
      Number.isFinite(payloadOrder) &&
      payloadOrder !== null &&
      payloadOrder < synctexForwardLastAppliedOrder
    ) {
      if (matchedInFlight) {
        flushQueuedSynctexForward();
      }
      return;
    }
    if (Number.isFinite(payloadOrder) && payloadOrder !== null) {
      synctexForwardLastAppliedOrder = Math.max(synctexForwardLastAppliedOrder, payloadOrder);
    }
    if (payload.ok) {
      if (deps.settings.getPdfViewerMode() === "tab" && typeof payload.page === "number") {
        const pdfPath = payload.pdfPath ?? null;
        const openedGroup = resolvePdfSyncGroup();
        const shouldSplit = openedGroup.key === "secondary";
        if (shouldSplit && !deps.getSplitViewEnabled()) {
          deps.setSplitViewEnabled(true);
        }
        if (pdfPath) {
          const hasPdfTab = openedGroup.openTabs.includes(pdfPath);
          if (!hasPdfTab || openedGroup.currentFilePath !== pdfPath) {
            if (deps.openPaper) deps.openPaper(pdfPath, openedGroup.key);
            else deps.requestOpenFile(pdfPath, openedGroup.key, true);
          }
        }
        const syncPayload: PdfSyncPayload = {
          page: payload.page,
          x: payload.x ?? 0,
          y: payload.y ?? 0,
        };
        if (pdfPath) {
          syncPayload.pdfPath = pdfPath;
        }
        if (payload.fallback === true) syncPayload.approximate = true;
        if (payload.liveRevision) syncPayload.liveRevision = payload.liveRevision;
        if (payload.direction === "tate") syncPayload.direction = "tate";
        if (payload.notTypeset === true) {
          // The first page stands in for a line that is not typeset.
          syncPayload.marker = false;
        } else if (payloadMeta) {
          // a line that only reads a file was answered for the start of that file
          const redirectedPath = typeof payload.sourcePath === "string" && payload.sourcePath ? payload.sourcePath : null;
          syncPayload.sourceFile = redirectedPath ?? payloadMeta.path;
          syncPayload.sourceLine = redirectedPath && typeof payload.sourceLine === "number" ? payload.sourceLine : payloadMeta.line;
          syncPayload.sourceColumn = redirectedPath ? 1 : payloadMeta.column;
        }
        if (typeof payload.blockWidth === "number" && payload.blockWidth > 0) {
          syncPayload.blockWidth = payload.blockWidth;
        }
        if (typeof payload.blockHeight === "number" && payload.blockHeight > 0) {
          syncPayload.blockHeight = payload.blockHeight;
        }
        if (typeof payload.blockX === "number") {
          syncPayload.blockX = payload.blockX;
        }
        if (typeof payload.blockY === "number") {
          syncPayload.blockY = payload.blockY;
        }
        if (Array.isArray(payload.blocks) && payload.blocks.length > 1) {
          syncPayload.blocks = payload.blocks.slice(0, 32);
        }
        openedGroup.viewer.syncPdf(syncPayload);
      }
      if (payload.notTypeset === true && payloadMeta?.source !== "auto-build") {
        showSynctexNotice(
          uiText("This line does not appear in the PDF, so the first page is shown.", "この行はPDFに出力されないため、先頭ページを表示しました。"),
          "info",
        );
      }
      if (matchedInFlight) {
        flushQueuedSynctexForward();
      }
      return;
    }
    const code = (payload as { code?: string }).code;
    if (code === "CHOOSE_TARGET" && payloadMeta?.source === "manual") {
      const choice = payload as { requested?: string; candidates?: string[] };
      openTargetChooser({
        requested: choice.requested ?? payloadMeta.path,
        candidates: Array.isArray(choice.candidates) ? choice.candidates : [],
        onPick: () => requestSynctexForward(payloadMeta.path, { fallbackToTop: true, source: "manual" }),
      });
      if (matchedInFlight) flushQueuedSynctexForward();
      return;
    }
    if (code === "NEEDS_BUILD" && payloadMeta?.source === "manual") {
      // The document has no PDF yet: build it, then jump from the same file.
      const targetFile = String((payload as { targetFile?: string }).targetFile || "");
      const action = needsBuildAction({
        afterBuild: payloadMeta.afterBuild,
        building: currentBuildState === "building",
        targetFile,
        runningTarget: runningBuildTarget,
      });
      if (action === "notice") {
        // That Build succeeded and still left no PDF with SyncTeX where Jump
        // reads it (SyncTeX turned off in the Build's own options, say):
        // another Build would only end here again, and again.
        showSynctexNotice(synctexErrorNotice("SyncTeX data was not found.").message, "error");
      } else if (action === "follow" || action === "queue") {
        // A Jump parked for after another document's Build moved no paper of
        // that Build: its own Jump after it is not held back.
        if (action === "queue") manualJumpDuringBuild = false;
        // A Build is running already: this file's document (it had no PDF
        // yet), and the Jump follows it, from the PDF it makes; or another
        // document's, and the Jump builds its own once that one ends.
        pendingJumpAfterBuild = {
          path: payloadMeta.path,
          target: targetFile || null,
          workspaceKey: deps.getWorkspaceRootKey?.() ?? null,
          started: true,
          queued: action === "queue",
          requeued: payloadMeta.requeued === true,
        };
      } else if (action === "build") {
        pendingJumpAfterBuild = {
          path: payloadMeta.path,
          target: targetFile || null,
          workspaceKey: deps.getWorkspaceRootKey?.() ?? null,
          started: false,
          requeued: payloadMeta.requeued === true,
        };
        void startBuild(targetFile || undefined);
      }
      if (matchedInFlight) flushQueuedSynctexForward();
      return;
    }
    if (code === "SYNCTEX_DISABLED" && payloadMeta?.source === "manual") {
      // The Build profile writes no SyncTeX: a Build cannot help, so the
      // notice comes without its Build action (and no Build starts).
      showSynctexNotice(synctexErrorNotice("SyncTeX data was not found.").message, "error");
      if (matchedInFlight) flushQueuedSynctexForward();
      return;
    }
    if (payloadMeta?.source === "auto-build") {
      // Auto-build SyncTeX is best-effort: when the cursor line can't be
      // resolved (preamble, comment, blank line), don't surface an error and
      // don't jump anywhere — the PDF keeps its current scroll/zoom via the
      // viewer's reload restore. Only the explicit Jump button (source
      // "manual") reports failures / falls back to the top.
      if (matchedInFlight) {
        flushQueuedSynctexForward();
      }
      return;
    }
    const errorMessage = payload.error ?? uiText("SyncTeX failed.", "SyncTeXで位置を特定できませんでした。");
    if (isEnvMissingMessage(errorMessage)) {
      // Missing TeX tools: the Issues entry carries the fix-it action.
      const issue: IssueItem = { severity: "error", message: errorMessage, action: "open-runtime" };
      deps.updateIssues(1, errorMessage, "error", [issue]);
    }
    // Shown where the click happened: replacing the Issues list would also
    // wipe the last build's warnings, and that panel is usually closed.
    const notice = synctexErrorNotice(errorMessage);
    showSynctexNotice(notice.message, "error", notice.build === true);
    if (matchedInFlight) {
      flushQueuedSynctexForward();
    }
  };

  const setupActionButtons = () => {
    // Mouse activation of an editor command leaves the text input focused.
    // Keyboard activation keeps the toolbar's normal tab and focus behavior.
    for (const button of [context.dom.saveButton, buildButton, formatButton, synctexButton]) {
      if (!(button instanceof HTMLButtonElement)) continue;
      button.addEventListener("mousedown", (event) => {
        if (event.button !== 0) return;
        const editor = deps.getActiveGroup().editor as { hasTextFocus?: () => boolean } | null;
        if (editor?.hasTextFocus?.()) event.preventDefault();
      });
    }
    if (buildButton instanceof HTMLButtonElement) {
      let lastStart: { at: number; file: string | null; workspace: string | null | undefined } | null = null;
      buildButton.addEventListener("click", (event) => {
        const file = deps.getActiveFilePath();
        const workspace = deps.getWorkspaceRootKey?.();
        if (lastStart && lastStart.file === file && lastStart.workspace === workspace &&
            event.timeStamp - lastStart.at <= 500) return;
        if (preparingBuild || (currentBuildState === "building" && !canBuildFromAnotherTab())) {
          cancelBuild();
          return;
        }
        void startBuild();
        if (preparingBuild || (currentBuildState === "building" && buildSource?.path === file && buildSource.workspace === workspace)) {
          lastStart = { at: event.timeStamp, file, workspace };
        }
      });
      // Right-click: the same documents as the target menu (a chapter is
      // never built on its own from here, #145).
      buildButton.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        void openTargetMenu(event.clientX, event.clientY, false, buildButton);
      });
    }
    if (buildTargetButton instanceof HTMLButtonElement) {
      const openBelow = (viaKeyboard: boolean) => {
        const rect = buildTargetButton.getBoundingClientRect();
        void openTargetMenu(rect.left, rect.bottom + 4, viaKeyboard, buildTargetButton);
      };
      buildTargetButton.addEventListener("click", (event) => {
        event.stopPropagation();
        if (deps.contextMenu.isOpen()) {
          deps.contextMenu.close();
          return;
        }
        // (Enter and Space press the button too: detail 0)
        openBelow(event.detail === 0);
      });
      buildTargetButton.addEventListener("keydown", (event) => {
        if (event.key !== "ArrowDown") return;
        event.preventDefault();
        openBelow(true);
      });
    }

    if (formatButton instanceof HTMLButtonElement) {
      formatButton.addEventListener("click", () => {
        requestFormatCurrentFile("manual");
      });
    }

    if (synctexButton instanceof HTMLButtonElement) {
      synctexButton.addEventListener("click", () => {
        if (synctexButton.disabled) {
          return;
        }
        requestSynctexForward(null, { fallbackToTop: true, source: "manual" });
      });
    }

  };

  return {
    // The document a fragment was last built as, when the user chose it.
    documentFor: (path: string) => chosenTarget(path),
    updateSynctexButtonState,
    refreshBuildTargets: () => refreshTargetChoices(true),
    handleBuildPreviewState,
    setBuildState,
    startBuild,
    chooseBuildTarget,
    requestFormatCurrentFile,
    handleFormatResult,
    handleSaveFormatError,
    handleBuildLog,
    requestSynctexForward,
    handleSynctexForwardResult,
    setupActionButtons,
  };
};
