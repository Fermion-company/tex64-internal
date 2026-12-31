// Real-time preview for Code mode (beta, settings > Build > Preview).
//
// The preview replaces only the page canvas inside the ordinary PDF viewer,
// whether it is an in-tab surface or the configured Build window. The existing
// PDF toolbar stays in place; no live-only preview surface is created. While the
// `preview.realtime` flag is on and the app is in Code mode, this module
// starts the local TDOM engine, opens the document in it, and then sends each
// change the editor makes as the editor reported it (offset, length, text):
// nothing on a keystroke's way reads or compares a whole file. The viewers
// flip into live mode; each swaps only its page canvas for the engine's
// embedded client, keeping its own toolbar and chrome. Turning the flag off
// restores the static PDF everywhere and stops the engine.
//
// The engine runs LuaLaTeX on macOS, Windows and Linux. For documents built
// with pdfLaTeX, XeLaTeX or upLaTeX the same flag typesets the whole document
// as a Build does, newest text only.

import type { EditorGroupState, MonacoModel, MonacoModelContentChange } from "./editor-session/types.js";
import type { BridgeWindow, TdomEdit } from "./types.js";
import type { LivePreviewTarget } from "./viewer.js";
import { editorSettings } from "./editor-settings/editor-settings-store.js";
import { uiText } from "./i18n.js";
import { getEditorModelPath } from "./editor-session/model-path.js";

// Runs the task when the code that asked for it has finished, before the
// browser does anything else. A timer, even of one millisecond, waits until
// the editor has laid out and painted the keystroke: 10 ms and more on the
// way to the engine. Everything the editor changes in the same call (a
// paste, several cursors, the \end{…} it adds after a \begin{…}) is still
// taken together.
const createMicrotaskTask = (task: () => void) => {
  let queued = false;
  let generation = 0;
  const schedule = () => {
    if (queued) return;
    queued = true;
    const scheduled = generation;
    queueMicrotask(() => {
      if (scheduled !== generation) return;
      queued = false;
      task();
    });
  };
  schedule.cancel = () => {
    generation += 1;
    queued = false;
  };
  return schedule;
};

const createDelayedTask = (task: () => void, delayMs: number) => {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      task();
    }, delayMs);
  };
  schedule.cancel = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  return schedule;
};

type ContentEvent = { changes?: MonacoModelContentChange[]; isFlush?: boolean };

// One change of ordinary characters (or a deletion): nothing the editor
// answers with an edit of its own, as it does for a brace, a backslash
// command or a new line.
const PLAIN_TYPED_TEXT_RE = /^[^\\{}[\]$%&#^_~\r\n]*$/;
const isPlainTypedChange = (event: ContentEvent) =>
  event.isFlush !== true && Array.isArray(event.changes) && event.changes.length === 1 &&
  typeof event.changes[0]?.text === "string" && PLAIN_TYPED_TEXT_RE.test(event.changes[0].text);

type LiveTextModel = Pick<MonacoModel, "getValue" | "getVersionId">;

type LiveEditor = {
  getValue?: () => string;
  onDidChangeCursorPosition?: (listener: () => void) => { dispose: () => void };
  getPosition?: () => { lineNumber: number; column: number } | null;
  getModel?: () => (Partial<LiveTextModel> & {
    getOffsetAt?: (position: { lineNumber: number; column: number }) => number;
  }) | null;
};

type ModelSource = MonacoModel & { isDisposed?: () => boolean };
type MonacoEditorApi = {
  getModels?: () => ModelSource[];
  onDidCreateModel?: (listener: (model: ModelSource) => void) => { dispose: () => void };
  onWillDisposeModel?: (listener: (model: ModelSource) => void) => { dispose: () => void };
};

type DirtySnapshot = { path: string; content: string; isDirty: boolean; truncated: boolean };
const PROJECT_SOURCE_RE = /\.(?:tex|bib|sty|cls|bst|bbx|cbx|cfg|clo|def|fd|ldf|lbx|ltx|dtx|ins|tikz|pgf)$/i;

export const initCodeLivePreview = ({
  getCompileEngine = () => "lualatex",
  getMonacoApi,
  getActiveGroup,
  getEditorGroups,
  getAppMode,
  getWorkspaceRoot,
  getWorkspaceFiles,
  getRootFile,
  getRootSource,
  getLastBuildTarget,
  getDocumentFor,
  getDocumentsIncluding,
  getDirtyFileSnapshots,
  onRuntimeError,
  hasSavedPaper,
  showFirstPaper,
  showKeptPaper,
  closeFirstPaper,
  followInBuiltPaper,
}: {
  getCompileEngine?: () => string;
  getMonacoApi: () => Record<string, unknown> | null;
  getActiveGroup: () => EditorGroupState;
  getEditorGroups: () => EditorGroupState[];
  getAppMode: () => string;
  getWorkspaceRoot: () => string | null;
  getWorkspaceFiles?: () => string[];
  getRootFile: () => string | null;
  getRootSource?: () => string;
  getLastBuildTarget?: () => string | null;
  // The document Build would make of a fragment, once known (undefined while
  // it is being resolved).
  getDocumentFor?: (path: string) => string | null | undefined;
  /** The documents that read `path` (a chapter), as far as known; null before the answer is in. */
  getDocumentsIncluding?: (path: string) => string[] | null;
  getDirtyFileSnapshots: (readText: (model: LiveTextModel) => string) => DirtySnapshot[];
  onRuntimeError: (message: string | null) => void;
  hasSavedPaper?: (target: LivePreviewTarget) => boolean;
  showFirstPaper: (target: LivePreviewTarget) => "window" | void;
  // With no data: whether the kept paper could be shown at all.
  showKeptPaper?: (target: LivePreviewTarget, data: string | null) => boolean;
  closeFirstPaper: (switchingDocument: boolean) => void;
  /** Shows the place of `path`'s caret in the PDF (`pdfPath`) the Build of `document` made, which holds the pane. */
  followInBuiltPaper?: (path: string, document: string, pdfPath: string | undefined) => void;
}) => {
  // The document the live paper follows, decided like a Build: a file that is
  // a document itself (\documentclass … \begin{document}) is its own root even
  // when Settings names another; a fragment follows the document that reads
  // it (main resolves it as Build does), else the root the user set, else the
  // detected root, else the last document built.
  // Same reading as main's isStandaloneDocument (tex-build-target.cjs): text
  // shown as an example is not the file's structure, and a class line after
  // body material is quoted text. A chapter that prints a complete document
  // in a listing used to become its own live root, and its paper never came.
  const VERBATIM_ENV = "(?:[A-Za-z@]*[Vv]erbatim[A-Za-z@*]*|lstlisting\\*?|minted\\*?|[A-Za-z@]*[Ll]isting[A-Za-z@*]*|filecontents\\*?|comment|luacode\\*?)";
  const VERBATIM_RE = new RegExp(`\\\\begin\\s*\\{(${VERBATIM_ENV})\\}[\\s\\S]*?\\\\end\\s*\\{\\1\\}`, "g");
  const STANDALONE_SCAN = 262144;
  const isStandaloneSource = (text: string) => {
    const source = text.slice(0, STANDALONE_SCAN)
      .replace(/(^|[^\\])%[^\n]*/g, "$1")
      .replace(VERBATIM_RE, " ")
      .replace(/\\KKcodeS[\s\S]*?\\KKcodeE/g, " ")
      .replace(/\\KKverb\|[^|\n]*\|/g, " ")
      .replace(/\\(?:verb|lstinline)\*?([^A-Za-z\s{])[^\n]*?\1/g, " ");
    const documentClass = /\\document(?:class|style)\s*(?:\[[^\]]*\])?\s*\{/.exec(source);
    if (!documentClass) return false;
    const body = /\\begin\s*\{document\}/.exec(source);
    if (!body || body.index < documentClass.index) return false;
    return !/\\(?:begin\s*\{|part\b|chapter\b|(?:sub)*section\b|input\b|include\b)/.test(source.slice(0, documentClass.index));
  };
  // A chapter of a book (subfiles): its class line names the book, and
  // main names it both a document of its own and a part of that book.
  const subfileBook = (text: string) =>
    /^(?:[ \t]*(?:%[^\n]*)?\r?\n)*[ \t]*\\documentclass\s*\[([^\]]*)\]\s*\{subfiles\}/.exec(text.slice(0, STANDALONE_SCAN))?.[1].trim() ?? null;
  // Whether `file` is the book that `chapter` names from its own folder.
  const isBookOf = (chapter: string, book: string, file: string) => {
    const parts: string[] = [];
    for (const part of `${chapter.replace(/[^/]*$/, "")}${book}`.split("/")) {
      if (part === "..") parts.pop();
      else if (part && part !== ".") parts.push(part);
    }
    return parts.join("/").replace(/\.tex$/i, "") === file.replace(/^\/+/, "").replace(/\.tex$/i, "");
  };
  // The answer for a file holds until an edit lands before the point that
  // decided it (the end of its \begin{document} line, or the end of the scan).
  const standaloneAnswers = new WeakMap<object, { value: boolean; decidedBy: number }>();
  const standaloneOf = (model: LiveTextModel | null, readText: () => string) => {
    const cached = model ? standaloneAnswers.get(model) : undefined;
    if (cached) return cached.value;
    const text = readText();
    const value = isStandaloneSource(text);
    const body = text.slice(0, STANDALONE_SCAN).search(/\\begin\s*\{document\}[^\n]*/);
    if (model) standaloneAnswers.set(model, { value, decidedBy: body < 0 ? STANDALONE_SCAN : body + 64 });
    return value;
  };
  const forgetStandalone = (model: object, event: ContentEvent) => {
    const cached = standaloneAnswers.get(model);
    if (!cached) return;
    if (event.isFlush || !event.changes?.length ||
        event.changes.some((change) => change.rangeOffset < cached.decidedBy)) standaloneAnswers.delete(model);
  };

  let queuedDefault: string | null = null;
  let queuedLastBuild: string | null = null;
  const currentLiveRoot = () => {
    // the document Live was last asked for: a long boot leaves liveSessionKey
    // on the document before it for minutes, and answering with that one
    // sent Live back to it in the middle of the boot
    const key = queuedSessionKey ?? liveSessionKey;
    const root = getWorkspaceRoot();
    const prefix = root && `${root}\0`;
    return prefix && key?.startsWith(prefix) ? key.slice(prefix.length) : null;
  };
  // A full push reads every dirty buffer once per revision.
  let modelTexts = new WeakMap<LiveTextModel, { version: number; text: string }>();
  const readModelText = (model: LiveTextModel) => {
    const version = model.getVersionId?.();
    if (version === undefined) return model.getValue();
    const cached = modelTexts.get(model);
    if (cached?.version === version) return cached.text;
    const text = model.getValue();
    modelTexts.set(model, { version, text });
    return text;
  };
  const readEditorText = (editor: LiveEditor) => {
    const model = editor.getModel?.();
    return model && typeof model.getValue === "function"
      ? readModelText(model as LiveTextModel)
      : editor.getValue?.() ?? "";
  };

  // `undefined`: main has not said yet which document the file belongs to.
  const liveRootFor = (path: string | null, isStandalone: () => boolean, bookNamed: () => string | null) => {
    const configuredRoot = getRootFile();
    const isTex = Boolean(path && path.toLowerCase().endsWith(".tex"));
    if (!isTex) {
      // Clicking the paper, a reference PDF or a style file adds no new
      // manuscript selection. Keep the document the user was editing.
      const running = currentLiveRoot();
      const files = getWorkspaceFiles?.();
      if (running && (!files || files.includes(running))) {
        const built = getLastBuildTarget?.();
        if (configuredRoot && configuredRoot !== queuedDefault && getRootSource?.() === "manual") return configuredRoot;
        if (built && built !== queuedLastBuild && (!files || files.includes(built))) return built;
        return running;
      }
    }
    // Main decides ownership as a Build does, and knows which book reads a
    // chapter. Until its answer is in, the text itself is the best evidence.
    const owner = isTex && path && getDocumentFor ? getDocumentFor(path) : null;
    if (isTex && path) {
      const running = currentLiveRoot();
      // Opening a shared chapter doesn't select a new manuscript. Wait for
      // ownership before switching, including when its source is a fragment.
      if (running && running !== path) {
        if (owner === undefined) return running;
        if (getLastBuildTarget?.() !== path && path !== configuredRoot &&
            getDocumentsIncluding?.(path)?.includes(running)) return running;
      }
      // A chapter opened before its book is live follows the book, unless the
      // chapter itself was built or chosen: on its own it reads "../book",
      // which TeX finds neither from here nor from a Build.
      if ((owner === undefined || owner === path) && path !== configuredRoot &&
          getLastBuildTarget?.() !== path) {
        const named = bookNamed();
        if (named !== null && owner === undefined) return undefined;
        const including = named !== null ? getDocumentsIncluding?.(path) ?? [] : [];
        // The detected root comes last: with two books of the same chapter it
        // says nothing about which of them is meant.
        const book = [
          getRootSource?.() === "manual" ? configuredRoot : null,
          getLastBuildTarget?.(),
          including.find((file) => isBookOf(path, named ?? "", file)),
          configuredRoot,
          including.length === 1 ? including[0] : null,
        ].find((file) => file && including.includes(file));
        if (book) return book;
      }
      if (owner && /\.tex$/i.test(owner)) return owner;
      if (isStandalone()) return path;
    }
    if (configuredRoot && getRootSource?.() === "manual") return configuredRoot;
    const lastBuilt = getLastBuildTarget?.() ?? null;
    return configuredRoot || (lastBuilt && /\.tex$/i.test(lastBuilt) ? lastBuilt : null) || (isTex ? path : null);
  };
  const bridge = (window as BridgeWindow).tex64Tdom;
  let active = false;
  let starting: object | null = null;
  let engineStarted = false;
  // The engine (or the PDF compiler) holds a document for this window until
  // the preview is switched off.
  let engineKept = false;
  let compileEngine = "lualatex";
  let fallback = false;
  let publishedFallback = false;
  let missingCommand: { name: string; checkAfter: number } | null = null;
  let pdfRetry: { editVersion: number; at: number | null } | null = null;
  let fallbackBuildInProgress = false;
  let runningPdf: { id: string; version: number; superseded: boolean } | null = null;
  let retryStartAfter = 0;
  // Starts that did not give this document a paper: a start main refused or
  // that failed, and an engine that ended before it took the document. After
  // the third in a row the starts slow to one every five minutes, silently
  // (the reason stays in the problems list), so a cause that goes away is
  // still found; the document, the typesetter, the setting, the TeX
  // installation, a successful Build of the document or a saved source file
  // try at once again. An engine that cannot run here is not started again
  // and again in the background.
  let startFailures = 0;
  let startGaveUpFor: string | null = null;
  let engineHeldDocument = false;
  const START_ATTEMPTS = 3;
  const START_RETRY_AFTER_STOP_MS = 5 * 60_000;
  const forgetStartFailures = () => {
    startFailures = 0;
    if (startGaveUpFor !== null) retryStartAfter = 0;
    startGaveUpFor = null;
  };
  let pushRetryAfter = 0;
  let pushFailures = 0;
  let engineUrl: string | null = null;
  let liveGeneration = 0;
  let lifecycleVersion = 0;
  let latestPushVersion = 0;
  let liveSessionKey: string | null = null;
  let liveTarget: LivePreviewTarget | null = null;
  let boundEditor: LiveEditor | null = null;
  let cursorDisposable: { dispose: () => void } | null = null;
  let queuedSessionKey: string | null = null;
  let queuedActivePath: string | undefined;
  let queuedEditVersion = -1;
  let latestInputAtEpochMs = 0;
  // Session and edit version a completed Build typeset. Dirty-only buffers
  // cannot tell a saved edit from the Build's source, so edits are counted.
  // (`chapter`: the manuscript file last shown in the Build's paper)
  let builtSnapshot: { sessionKey: string; editVersion: number; chapter?: string | null } | null = null;
  // The chapter of a book shown chapter by chapter that was last in front:
  // the one a Build's paper is of, also when its PDF's tab, a .bib or the log
  // is in front as the Build ends.
  let chapterInFront: string | null = null;
  let sourceEditVersion = 0;
  let buildStartEditVersion: number | null = null;
  let sourceRefreshPending = false;
  let buildOwnsView = false;
  let buildViewVersion = 0;
  // Revision accepted for the first change after a Build; the viewer keeps the
  // Build PDF until Live presents at least this revision.
  let liveExpectedSrcRev: number | null = null;
  let lastWindowPreviewKey: string | null = null;
  // The resident engine has a page budget. A document without a usable
  // chapter window still updates through the PDF compiler.
  let limitedSessionKey: string | null = null;
  let waitingForChapter = false;

  // Edits since the last full push. `sync` names that push: the edits made
  // after it are ranges into its snapshot, and main sends them after it.
  // A file is `synced` once the engine has this sync's text of it from the
  // editor; until then its first change goes whole (a clean root or chapter
  // reached the engine from disk, which may differ in its line ends or BOM).
  let sync = 0;
  let synced = new Set<string>();
  let windowed = false;
  type PendingEdit = { model: ModelSource; changes: Array<{ offset: number; length: number; text: string }>; full: boolean; closed: boolean };
  const pendingEdits = new Map<string, PendingEdit>();
  // PDF path: a compile of the newest text is wanted.
  let pdfWanted = false;
  let compilingPdf = false;
  const usingPdf = () => fallback || (limitedSessionKey !== null && !waitingForChapter && Boolean(bridge?.compilePdf));

  // A close is the user's choice. Only offer the first paper once for
  // this document until Live is switched off or another document opens.
  let firstPaperSession: string | null = null;
  let firstPaperInWindow = false;
  const retireFirstPaper = (switchingDocument: boolean) => {
    keptPendingFor = null;
    closeFirstPaper(switchingDocument);
    if (firstPaperInWindow) void bridge?.setUnbuiltWindow?.(null).catch(() => {});
    firstPaperSession = null;
    firstPaperInWindow = false;
  };
  const offerFirstPaper = (key: string, target: LivePreviewTarget | null) => {
    if (!target?.workspaceRoot || firstPaperSession === key) return;
    firstPaperSession = key;
    firstPaperInWindow = showFirstPaper(target) === "window";
    if (firstPaperInWindow) void bridge?.setUnbuiltWindow?.(target).catch(() => {});
  };
  // The paper the engine kept of this document when it was last open (what
  // Live last showed) stands in until this session's is ready: asked for
  // first, and without one the saved PDF is shown as before. (Main answers
  // from one small file when there is none.)
  let keptPendingFor: string | null = null;
  // The document whose open has been announced and not yet answered: Live
  // holds the viewer for it, with no paper of its own yet.
  let openingFor: string | null = null;
  // Every state a Build reported: a Build that ran while a document opened
  // has the newer paper of it (sendPush, `noPaper`).
  let buildStates = 0;
  const offerKeptPaper = (key: string, target: LivePreviewTarget, saved: boolean) => {
    const root = target.workspaceRoot;
    if (!root || !bridge?.keptPaper || !showKeptPaper?.(target, null)) return false;
    keptPendingFor = key;
    void bridge.keptPaper({ workspaceRoot: root, pdfPath: target.pdfPath }).catch(() => null).then(kept => {
      // (the document was left, or its Live came first: nothing to stand in for)
      if (keptPendingFor !== key) return;
      keptPendingFor = null;
      if (!active || firstPaperSession === key || currentSession()?.sessionKey !== key) return;
      if (kept?.data && (liveSessionKey !== key || openingFor === key) && showKeptPaper(target, kept.data)) firstPaperSession = key;
      else if (saved) offerFirstPaper(key, target);
    });
    return true;
  };

  const cursorOffset = (editor: LiveEditor | null = currentProjectSource()?.editor ?? null) => {
    const position = editor?.getPosition?.();
    const offset = position ? editor?.getModel?.()?.getOffsetAt?.(position) : null;
    return Number.isFinite(Number(offset)) ? Number(offset) : null;
  };

  const focusCurrent = () => {
    if (!active || !engineStarted || fallback || !bridge?.focus) return;
    // A character insertion moves the Monaco caret too. Let its edit go
    // first; a warm against the old source could take the resident chain
    // just before the real edit arrives.
    if (pendingEdits.size) {
      debouncedFocus();
      return;
    }
    const source = currentProjectSource();
    const offset = cursorOffset(source?.editor);
    if (offset == null) return;
    void bridge.focus({ offset, filePath: source?.path }).catch(() => {});
  };
  const debouncedFocus = createDelayedTask(focusCurrent, 160);

  // Flip the existing PDF surfaces into or out of live mode. The PDF
  // frame keeps its ordinary toolbar and swaps only the page canvas for the
  // embedded incremental renderer. While a completed Build owns the paper,
  // the same frame is kept below that PDF instead of being recreated.
  const distributeLive = (url: string | null, generation = liveGeneration) => {
    const payload = url && liveTarget?.workspaceRoot ? {
      url,
      generation,
      target: liveTarget,
      hold: buildOwnsView,
      expectedSrcRev: buildOwnsView ? null : liveExpectedSrcRev,
    } : null;
    for (const group of getEditorGroups()) {
      group.viewer.setLivePreview(url, generation, liveTarget, buildOwnsView, buildOwnsView ? null : liveExpectedSrcRev);
    }
    if (bridge?.setWindowPreview) {
      const key = JSON.stringify(payload);
      if (key !== lastWindowPreviewKey) {
        lastWindowPreviewKey = key;
        void bridge.setWindowPreview(payload).then((result) => {
          if (!result?.ok && lastWindowPreviewKey === key) lastWindowPreviewKey = null;
        }, () => {
          if (lastWindowPreviewKey === key) lastWindowPreviewKey = null;
        });
      }
    }
  };

  const showLiveError = (message: string) => {
    console.warn("[live-preview]", message);
    onRuntimeError(uiText("Real-time preview could not start.", "リアルタイムプレビューを起動できませんでした。") + ` ${message}`);
  };
  const showMissingCommand = (tool: string) => {
    missingCommand = { name: tool, checkAfter: Date.now() + 5000 };
    onRuntimeError(uiText(`Install ${tool} to update the real-time preview.`, `プレビューの更新には ${tool} が必要です。`));
  };
  const clearFallbackPaper = () => {
    publishedFallback = false;
    for (const group of getEditorGroups()) group.viewer.showFallbackPreview(null, null);
    void bridge?.showWindowPdf?.(null);
  };

  const sameFilePath = (left: string, right: string) => {
    const comparable = (value: string) => {
      const normalized = value.replace(/\\/g, "/");
      return /^[A-Za-z]:\//.test(normalized) ? normalized.toLowerCase() : normalized;
    };
    return comparable(left) === comparable(right);
  };

  const currentProjectSource = () => {
    const group = getActiveGroup();
    const path = group.currentFilePath;
    const editor = group.editor as LiveEditor | null;
    if (!path || !PROJECT_SOURCE_RE.test(path) || !editor?.getValue) return null;
    const modelPath = getEditorModelPath(editor.getModel?.() ?? null);
    // One Monaco editor is reused while setModel switches files. During that
    // handoff currentFilePath and the actual model can briefly name different
    // files; never attach one model's bytes to the other's path.
    if (modelPath && !sameFilePath(modelPath, path)) return null;
    return { group, path, editor };
  };

  // The document the editor's front file belongs to, without reading any
  // buffer but (once per edit before its \begin{document}) the front one.
  const currentSession = () => {
    const group = getActiveGroup();
    const editor = group.editor as LiveEditor | null;
    const modelPath = getEditorModelPath(editor?.getModel?.() ?? null);
    // The editor is between two models: wait until its path catches up.
    if (group.currentFilePath && PROJECT_SOURCE_RE.test(group.currentFilePath) && editor?.getValue &&
        modelPath && !sameFilePath(modelPath, group.currentFilePath)) return null;
    const current = currentProjectSource();
    const model = (current?.editor.getModel?.() ?? null) as LiveTextModel | null;
    const workspaceRoot = getWorkspaceRoot();
    const rootFile = liveRootFor(current?.path ?? null,
      () => standaloneOf(model, () => current ? readEditorText(current.editor) : ""),
      () => current ? subfileBook(readEditorText(current.editor)) : null);
    if (rootFile === undefined) return null;
    if (workspaceRoot && rootFile) {
      return {
        current,
        workspaceRoot,
        rootFile,
        sessionKey: `${workspaceRoot}\0${rootFile}`,
        target: /\.tex$/i.test(rootFile) ? { workspaceRoot, pdfPath: rootFile.replace(/\.tex$/i, ".pdf") } : null,
      };
    }
    if (!current || !current.path.toLowerCase().endsWith(".tex")) return null;
    return {
      current,
      workspaceRoot: null,
      rootFile: null,
      sessionKey: `legacy\0${current.path}`,
      target: { workspaceRoot: null, pdfPath: current.path.replace(/\.tex$/i, ".pdf") },
    };
  };

  // Everything a full push or a whole-document compile sends: the root plus
  // every dirty buffer (clean files come from the project on disk).
  const currentSnapshot = () => {
    const session = currentSession();
    if (!session) return null;
    const { current, workspaceRoot, rootFile, sessionKey, target } = session;
    if (workspaceRoot && rootFile) {
      const buffers = new Map<string, string>();
      for (const snapshot of getDirtyFileSnapshots(readModelText)) {
        if (snapshot.isDirty && !snapshot.truncated && PROJECT_SOURCE_RE.test(snapshot.path)) {
          buffers.set(snapshot.path, snapshot.content);
        }
      }
      if (current?.group.isDirty && !buffers.has(current.path)) {
        buffers.set(current.path, readEditorText(current.editor));
      }
      return {
        sessionKey,
        buffers,
        target,
        payload: {
          workspaceRoot,
          rootFile,
          buffers: [...buffers].map(([path, text]) => ({ path, text })),
          // the file in front: of a document past the Live length, its chapter is the one kept live
          activePath: current?.path,
          // (and the caret in it: that page of the chapter is laid out first)
          activeOffset: cursorOffset(current?.editor ?? null) ?? undefined,
          clientEditAtEpochMs: latestInputAtEpochMs || undefined,
        },
      };
    }
    const source = readEditorText(current!.editor);
    return {
      sessionKey,
      buffers: new Map([[current!.path, source]]),
      target,
      payload: {
        source,
        path: current!.path,
        clientEditAtEpochMs: latestInputAtEpochMs || undefined,
      },
    };
  };

  const resetEdits = () => {
    pendingEdits.clear();
    flushEditsSoon.cancel();
    synced = new Set();
  };

  const retireObsoleteSession = (nextSessionKey: string) => {
    const queuedSessionIsObsolete = queuedSessionKey !== null && queuedSessionKey !== nextSessionKey;
    const visibleSessionIsObsolete = liveSessionKey !== null && liveSessionKey !== nextSessionKey;
    if (!queuedSessionIsObsolete && !visibleSessionIsObsolete) return;

    // Invalidate an in-flight result immediately. Otherwise a completed
    // /open for the previous project can briefly reactivate its iframe after
    // the editor has already switched.
    retireFirstPaper(true);
    pdfRetry = null;
    missingCommand = null;
    if (runningPdf) void bridge?.supersedePdf?.(runningPdf.id);
    lifecycleVersion += 1;
    latestPushVersion += 1;
    pdfWanted = false;
    queuedSessionKey = null;
    resetEdits();
    builtSnapshot = null;
    buildOwnsView = false;
    liveExpectedSrcRev = null;
    if (usingPdf() || publishedFallback) {
      buildViewVersion += 1;
      fallbackBuildInProgress = false;
      clearFallbackPaper();
    }
    if (engineUrl || visibleSessionIsObsolete) {
      engineUrl = null;
      liveSessionKey = null;
      liveGeneration += 1;
      distributeLive(null, liveGeneration);
    }
  };

  let limitedRetryTimer: ReturnType<typeof setTimeout> | null = null;
  const retryLimited = (sessionKey: string) => {
    if (limitedRetryTimer !== null) clearTimeout(limitedRetryTimer);
    limitedRetryTimer = setTimeout(() => {
      limitedRetryTimer = null;
      if (!active || limitedSessionKey !== sessionKey) return;
      limitedSessionKey = null;
      sourceRefreshPending = true;
      pushCurrent();
    }, 5_000);
  };

  const enterPageLimit = (sessionKey: string, pending = false) => {
    waitingForChapter = pending;
    limitedSessionKey = sessionKey;
    lifecycleVersion += 1;
    latestPushVersion += 1;
    flushEditsSoon.cancel();
    debouncedFocus.cancel();
    resetEdits();
    latestInputAtEpochMs = 0;
    builtSnapshot = null;
    buildOwnsView = false;
    liveExpectedSrcRev = null;
    engineStarted = false;
    engineUrl = null;
    liveSessionKey = null;
    liveGeneration += 1;
    distributeLive(null, liveGeneration);
    if (usingPdf()) {
      // The whole document takes minutes to typeset. A pane that was opened
      // for a paper of Live, with no saved PDF under it, would be blank until
      // then: it comes back with the paper.
      if (firstPaperSession === sessionKey && liveTarget && !hasSavedPaper?.(liveTarget)) retireFirstPaper(false);
      sourceRefreshPending = true;
      pushCurrent();
    }
  };

  // Main stopped the engine: the document is past the length limit. Asked
  // again, main goes on with one chapter of it, or answers `limited` without
  // starting an engine.
  const askAfterPageLimit = () => {
    lifecycleVersion += 1;
    latestPushVersion += 1;
    flushEditsSoon.cancel();
    debouncedFocus.cancel();
    resetEdits();
    liveExpectedSrcRev = null;
    engineStarted = false;
    engineUrl = null;
    queuedSessionKey = null;
    sourceRefreshPending = true;
    pushCurrent();
  };

  // ---- the engine: edits as ranges ------------------------------------

  const releaseBuildFor = (releaseBuildView: number | null, srcRev: number | undefined) => {
    if (!buildOwnsView || releaseBuildView !== buildViewVersion) return false;
    builtSnapshot = null;
    buildOwnsView = false;
    liveExpectedSrcRev = Number.isInteger(srcRev) ? Number(srcRev) : null;
    return true;
  };

  // The engine needs the editor's whole text again: one full push, however
  // many answers ask for it.
  const resyncSoon = createMicrotaskTask(() => {
    if (!active) return;
    sourceRefreshPending = true;
    pushCurrent();
  });

  const flushEdits = () => {
    flushEditsSoon.cancel();
    if (!pendingEdits.size || !bridge?.edit) return;
    const edits: TdomEdit[] = [];
    for (const [path, entry] of pendingEdits) {
      if (entry.closed) edits.push({ path, closed: true });
      else if (entry.full) {
        if (entry.model.isDisposed?.()) continue;
        edits.push({ path, full: entry.model.getValue() });
        synced.add(path);
      } else edits.push({ path, changes: entry.changes });
    }
    pendingEdits.clear();
    if (!edits.length) return;
    const sentSync = sync;
    const sentLifecycle = lifecycleVersion;
    // The first change after a Build lets Live take the paper back.
    const releaseBuildView = buildOwnsView && builtSnapshot ? buildViewVersion : null;
    void bridge.edit({ sync: sentSync, edits, clientEditAtEpochMs: latestInputAtEpochMs || undefined }).then((answer) => {
      if (!active || sentLifecycle !== lifecycleVersion || sentSync !== sync) return;
      if (!answer?.ok) {
        if (answer?.resync) resyncSoon();
        return;
      }
      if (releaseBuildFor(releaseBuildView, answer.srcRev) && engineUrl) distributeLive(engineUrl, liveGeneration);
    }, (error) => {
      console.warn("[live-preview]", error instanceof Error ? error.message : String(error));
      if (active && sentSync === sync) resyncSoon();
    });
  };
  const flushEditsSoon = createMicrotaskTask(flushEdits);

  const recordEdit = (model: ModelSource, path: string, event: ContentEvent) => {
    let entry = pendingEdits.get(path);
    if (!entry || entry.closed) {
      entry = { model, changes: [], full: !synced.has(path), closed: false };
      pendingEdits.set(path, entry);
    }
    entry.model = model;
    if (entry.full) return;
    // A flush or an EOL change replaces the text without saying where.
    if (event.isFlush || !event.changes?.length) {
      entry.full = true;
      entry.changes = [];
      return;
    }
    for (const change of event.changes) {
      entry.changes.push({ offset: change.rangeOffset, length: change.rangeLength, text: change.text });
    }
  };

  const onModelContent = (model: ModelSource, event: ContentEvent) => {
    forgetStandalone(model, event);
    if (!active) return;
    const path = getEditorModelPath(model);
    if (!path || !PROJECT_SOURCE_RE.test(path)) return;
    sourceEditVersion += 1;
    latestInputAtEpochMs = Date.now();
    if (usingPdf()) {
      pushSoon();
      return;
    }
    // Before the first push the engine has no document; that push reads this text.
    if (!sync || !queuedSessionKey || limitedSessionKey) return;
    recordEdit(model, path, event);
    // The editor lays out and paints the keystroke before its call
    // returns (6 ms measured). Plain typing does not wait for that; any
    // other change goes out when the call returns, with whatever the
    // editor adds to it.
    if (isPlainTypedChange(event)) flushEdits();
    else flushEditsSoon();
  };

  const onModelDisposed = (model: ModelSource) => {
    if (!active || usingPdf() || !sync || !queuedSessionKey) return;
    const path = getEditorModelPath(model);
    if (!path || !PROJECT_SOURCE_RE.test(path)) return;
    // The engine reads the file from disk again (an unsaved buffer that was
    // closed is gone with it).
    synced.delete(path);
    pendingEdits.set(path, { model, changes: [], full: false, closed: true });
    flushEditsSoon();
  };

  let modelsWatched = false;
  const watchModels = () => {
    if (modelsWatched) return;
    const api = getMonacoApi()?.editor as MonacoEditorApi | undefined;
    if (!api?.onDidCreateModel) return;
    modelsWatched = true;
    const watch = (model: ModelSource) => {
      model.onDidChangeContent?.((event) => onModelContent(model, event));
    };
    for (const model of api.getModels?.() ?? []) watch(model);
    api.onDidCreateModel(watch);
    api.onWillDisposeModel?.(onModelDisposed);
  };

  // The push main has not answered yet: while the engine starts, main opens
  // the document in the chapter that is in front by then.
  let waitingPush: { sync: number; sessionKey: string; path?: string } | null = null;
  const moveWaitingPush = () => {
    const session = waitingPush ? currentSession() : null;
    const path = session?.current?.path;
    if (!waitingPush || !session || !path || session.sessionKey !== waitingPush.sessionKey || path === waitingPush.path) return;
    waitingPush.path = path;
    void bridge?.inFront?.({ sync: waitingPush.sync, activePath: path });
  };

  // One full push: the snapshot goes now, in order with the edits around it.
  const sendPush = async (snapshot: NonNullable<ReturnType<typeof currentSnapshot>>, releaseBuildView: number | null) => {
    if (!bridge?.push) return;
    sync += 1;
    const pushSync = sync;
    // The snapshot holds every change made so far: what is queued is in it,
    // and the files it sent whole are the ones the engine now has from the editor.
    synced = new Set(snapshot.buffers.keys());
    for (const [path, entry] of pendingEdits) {
      if (synced.has(path)) pendingEdits.delete(path);
      else if (!entry.closed) {
        entry.full = true;
        entry.changes = [];
      }
    }
    const pushVersion = ++latestPushVersion;
    const pushLifecycle = lifecycleVersion;
    // Nothing of this document can be shown while the engine opens it: no
    // paper of it is on screen and no PDF is saved beside it. Main is told,
    // and sends the paper the engine finishes before it has opened the
    // document (`data`), for the place a kept paper would take.
    const target = snapshot.target;
    const noPaper = Boolean(target && liveSessionKey !== snapshot.sessionKey && firstPaperSession !== snapshot.sessionKey &&
      !hasSavedPaper?.(target) && showKeptPaper?.(target, null));
    const buildStatesAtPush = buildStates;
    let result: Awaited<ReturnType<NonNullable<typeof bridge.push>>> | null = null;
    let failure: string | null = null;
    try {
      const off = bridge.onOpeningPaper?.(paper => {
        if (paper.sync !== pushSync || sync !== pushSync || !active || pushLifecycle !== lifecycleVersion ||
            pushVersion !== latestPushVersion || snapshot.sessionKey !== queuedSessionKey || buildOwnsView) return;
        if (paper.data) {
          // (a paper shown in the meantime, a Build's or Live's own, stays;
          // Live may hold the pane for this open, with no paper yet: openingFor)
          if (noPaper && target && firstPaperSession !== snapshot.sessionKey &&
              (liveSessionKey !== snapshot.sessionKey || openingFor === snapshot.sessionKey) &&
              buildStates === buildStatesAtPush && !hasSavedPaper?.(target) &&
              currentSession()?.sessionKey === snapshot.sessionKey && showKeptPaper?.(target, paper.data)) {
            firstPaperSession = snapshot.sessionKey;
          }
          return;
        }
        if (!paper.url) return;
        if (paper.withdrawn) {
          if (engineUrl === paper.url && liveSessionKey === snapshot.sessionKey) {
            engineUrl = null;
            distributeLive(null, ++liveGeneration);
          }
          return;
        }
        if (engineUrl !== paper.url || liveSessionKey !== snapshot.sessionKey) liveGeneration += 1;
        engineUrl = paper.url;
        liveSessionKey = snapshot.sessionKey;
        liveTarget = snapshot.target;
        openingFor = snapshot.sessionKey;
        distributeLive(engineUrl, liveGeneration);
      });
      try {
        const pushing = bridge.push({ ...snapshot.payload, sync: pushSync, ...(noPaper ? { noPaper: true } : {}) });
        waitingPush = { sync: pushSync, sessionKey: snapshot.sessionKey, path: snapshot.payload.activePath };
        // A document being opened: where the caret stands in it goes along,
        // and the engine makes the paragraph there ready to be typed in.
        if (snapshot.sessionKey !== liveSessionKey) debouncedFocus();
        result = await pushing;
      } finally {
        off?.();
        if (waitingPush?.sync === pushSync) waitingPush = null;
        if (openingFor === snapshot.sessionKey) openingFor = null;
      }
      if (!result?.ok) failure = result?.error || "live preview push failed";
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    const current = active && pushLifecycle === lifecycleVersion && snapshot.sessionKey === queuedSessionKey;
    if (failure !== null) {
      console.warn("[live-preview]", failure);
      if (!current || pushVersion !== latestPushVersion) return;
      // The engine could not take this document. Ask again later rather
      // than on every poll; a change on disk or a resync asks at once.
      pushFailures += 1;
      pushRetryAfter = Date.now() + Math.min(30_000, 1_000 * 2 ** (pushFailures - 1));
      queuedSessionKey = null;
      showLiveError(failure);
      return;
    }
    if (!current || !result) return;
    pushFailures = 0;
    pushRetryAfter = 0;
    engineHeldDocument = true;
    startFailures = 0;
    if (result.limited) {
      enterPageLimit(snapshot.sessionKey, result.pending === true);
      // Main is still reading what the chapter starts from: ask again.
      if (result.pending) retryLimited(snapshot.sessionKey);
      return;
    }
    if (pushSync === sync) windowed = result.windowed === true;
    // The engine accepted a source that differs from the Build's. A newer
    // push only moves it further, so an accepted release need not be the latest.
    const releasesBuild = releaseBuildFor(releaseBuildView, result.srcRev);
    if (result.url) {
      onRuntimeError(null);
      if (publishedFallback && !engineUrl && Number.isInteger(result.srcRev)) liveExpectedSrcRev = Number(result.srcRev);
      // The URL opens the live document stream, including subsequent edits.
      if (engineUrl !== result.url || liveSessionKey !== snapshot.sessionKey) liveGeneration += 1;
      engineUrl = result.url;
      liveSessionKey = snapshot.sessionKey;
      liveTarget = snapshot.target;
      distributeLive(engineUrl, liveGeneration);
      offerFirstPaper(snapshot.sessionKey, snapshot.target);
    } else if (releasesBuild && engineUrl) {
      distributeLive(engineUrl, liveGeneration);
    }
  };

  // ---- the whole-document compile (pdfLaTeX/XeLaTeX/upLaTeX, past the Live length)

  const drainPdf = async () => {
    if (compilingPdf || !bridge?.compilePdf || fallbackBuildInProgress) return;
    compilingPdf = true;
    try {
      while (active && pdfWanted && usingPdf() && !fallbackBuildInProgress) {
        pdfWanted = false;
        const snapshot = currentSnapshot();
        if (!snapshot) break;
        const pushVersion = ++latestPushVersion;
        const pushLifecycle = lifecycleVersion;
        const buildAtStart = buildViewVersion;
        const id = crypto.randomUUID();
        const editVersion = sourceEditVersion;
        queuedEditVersion = editVersion;
        runningPdf = { id, version: editVersion, superseded: false };
        let result;
        try {
          result = await bridge.compilePdf({ ...snapshot.payload, engine: compileEngine, requestId: id });
        } catch (error) {
          result = { ok: false, error: error instanceof Error ? error.message : String(error) };
        } finally {
          runningPdf = null;
        }
        if (!active || pushLifecycle !== lifecycleVersion) continue;
        const busy = result?.code === "TDOM_BUILD_IN_PROGRESS" || result?.code === "TDOM_PREVIEW_BUSY";
        const ioFailure = !result?.ok && (result?.code === "TDOM_PREVIEW_IO_ERROR" || (!result?.code && Boolean(result?.error)));
        if (!busy && !ioFailure && pushVersion === latestPushVersion) pdfRetry = null;
        // Display a finished revision of this paper even while its next
        // edit is queued. Waiting for typing to stop can hide every frame.
        if (snapshot.sessionKey !== queuedSessionKey || buildAtStart !== buildViewVersion || fallbackBuildInProgress) continue;
        if (result?.ok && (result.data || result.url) && typeof result.generation === "number" && snapshot.target) {
          missingCommand = result.command ? { name: result.command, checkAfter: Date.now() + 5000 } : null;
          if (result.pendingBibliography && pushVersion === latestPushVersion) sourceRefreshPending = true;
          publishedFallback = true;
          liveSessionKey = snapshot.sessionKey;
          for (const group of getEditorGroups()) group.viewer.showFallbackPreview(snapshot.target, result.data ?? null, result.generation, result.url);
          void bridge.showWindowPdf?.(result.generation);
          if (engineUrl) {
            engineUrl = null;
            distributeLive(null, ++liveGeneration);
          }
          offerFirstPaper(snapshot.sessionKey, snapshot.target);
          onRuntimeError(result.command
            ? uiText(`Install ${result.command} to update the bibliography.`, `参考文献の更新には ${result.command} が必要です。`)
            : result.warning || (result.pendingMathCloser
              ? (result.pendingMathFile
                ? uiText(`Close the formula in ${result.pendingMathFile} with ${result.pendingMathCloser}.`,
                  `${result.pendingMathFile} の数式を ${result.pendingMathCloser} で閉じてください。`)
                : uiText(`Close the formula with ${result.pendingMathCloser}.`, `数式の末尾に ${result.pendingMathCloser} を追加してください。`))
              : result.missingDocumentEnd
              ? uiText("Add \\end{document} to finish the manuscript.", "原稿の末尾に \\end{document} を追加してください。")
              : null));
        } else if (pushVersion !== latestPushVersion) {
          continue;
        } else if (busy) {
          sourceRefreshPending = true;
        } else if (result?.code === "TDOM_TEX_COMMAND_MISSING") {
          showMissingCommand(result.command || compileEngine);
        } else if (result?.code === "TDOM_PREVIEW_NO_PAGES") {
          onRuntimeError(uiText("TeX produced no pages. Add document content to see the preview.", "本文を入力するとプレビューにページが表示されます。"));
        } else if (result?.code === "TDOM_TEX_ERROR") {
          missingCommand = null;
          onRuntimeError(result.error || uiText("Correct the TeX error to update the preview.", "原稿の組版エラーを修正するとプレビューが更新されます。"));
        } else if (result?.code === "TDOM_PREVIEW_SOURCE_LIMIT") {
          onRuntimeError(uiText("The preview can stage up to 500 files per update, including the root manuscript.", "ルート原稿と未保存のファイルを合わせて500件までプレビューに反映できます。"));
        } else if (ioFailure) {
          missingCommand = null;
          if (pdfRetry?.editVersion !== editVersion) pdfRetry = { editVersion, at: Date.now() + 2000 };
          onRuntimeError(result?.error || uiText("The preview could not finish typesetting.", "プレビューの組版を完了できませんでした。"));
        } else if (result?.code === "TDOM_PREVIEW_TIMEOUT") {
          onRuntimeError(uiText("Typesetting the preview timed out.", "プレビューの組版が制限時間を超えました。"));
        }
      }
    } finally {
      compilingPdf = false;
    }
  };

  // ---- deciding what to send -------------------------------------------

  const pushCurrent = () => {
    moveWaitingPush();
    // Only a start in flight (or backing off) holds the push: a document past
    // the Live length compiles with the engine stopped, and asking main again
    // for it (a Build, a chapter it was still reading) is a push main answers
    // without starting an engine just to ask.
    if (!active || !bridge?.push || (!engineStarted && (starting || Date.now() < retryStartAfter))) return;
    const session = currentSession();
    if (!session) return;
    if (limitedSessionKey === session.sessionKey && !usingPdf()) return;
    retireObsoleteSession(session.sessionKey);
    const sessionChanged = session.sessionKey !== queuedSessionKey;
    let chapterMoved = false;
    if (usingPdf()) {
      if (!sessionChanged && !sourceRefreshPending && queuedEditVersion === sourceEditVersion) return;
    } else {
      // A tab switch is no change to the document, except in a window, which
      // keeps the chapter in front live.
      const windowMoved = windowed && session.current?.path !== queuedActivePath;
      if (!sessionChanged && !sourceRefreshPending && !windowMoved) return;
      chapterMoved = windowMoved && !sessionChanged;
      // After a failure the same document is asked for again only later.
      if (sessionChanged && Date.now() < pushRetryAfter && !sourceRefreshPending) return;
    }
    // A Build keeps the paper until the engine accepts a source that differs
    // from the one it typeset; that push carries the release.
    const changedSinceBuild = Boolean(builtSnapshot) && (sourceRefreshPending ||
      session.sessionKey !== builtSnapshot?.sessionKey || sourceEditVersion !== builtSnapshot?.editVersion);
    // Live shows the chapter it moves to. While the Build's PDF holds the
    // pane, nothing did: it stood where the Build left it (the cover, built
    // from the book's own file) whichever chapter came to the front, and the
    // first key typed there gave Live that place. The book's own file is no
    // chapter of it: Live keeps its chapter then, and so does this. Back in
    // the chapter already shown (from the PDF's own tab, a .bib, the book's
    // file), the paper stays where the reader has it.
    const front = session.current?.path;
    if (sessionChanged) chapterInFront = null;
    if (front && /\.tex$/i.test(front) && session.rootFile && !sameFilePath(front, session.rootFile)) {
      if (chapterMoved && buildOwnsView && !changedSinceBuild && builtSnapshot &&
          !(builtSnapshot.chapter && sameFilePath(front, builtSnapshot.chapter))) {
        builtSnapshot.chapter = front;
        followInBuiltPaper?.(front, session.rootFile, session.target?.pdfPath);
      }
      chapterInFront = front;
    }
    if (session.target && firstPaperSession !== session.sessionKey && keptPendingFor !== session.sessionKey) {
      const saved = Boolean(hasSavedPaper?.(session.target));
      const asked = sessionChanged && !usingPdf() && offerKeptPaper(session.sessionKey, session.target, saved);
      if (saved && !asked) offerFirstPaper(session.sessionKey, session.target);
    }
    queuedSessionKey = session.sessionKey;
    // For long books, main selects the chapter by the active path.
    queuedActivePath = session.current?.path;
    queuedDefault = getRootFile();
    queuedLastBuild = getLastBuildTarget?.() ?? null;
    sourceRefreshPending = false;
    const releaseBuildView = changedSinceBuild ? buildViewVersion : null;
    if (usingPdf()) {
      pdfWanted = true;
      // Newer text stops the run in progress; the newest starts at once.
      if (runningPdf && !runningPdf.superseded && runningPdf.version !== sourceEditVersion) {
        runningPdf.superseded = true;
        void bridge?.supersedePdf?.(runningPdf.id);
      }
      void drainPdf();
      return;
    }
    const snapshot = currentSnapshot();
    if (!snapshot || snapshot.sessionKey !== session.sessionKey) {
      queuedSessionKey = null;
      return;
    }
    void sendPush(snapshot, releaseBuildView);
  };
  const pushSoon = createMicrotaskTask(pushCurrent);

  const bindActiveEditor = () => {
    if (!active) return;
    const nextEditor = currentProjectSource()?.editor ?? null;
    if (nextEditor === boundEditor) return;
    cursorDisposable?.dispose();
    cursorDisposable = null;
    boundEditor = nextEditor;
    if (boundEditor?.onDidChangeCursorPosition) {
      cursorDisposable = boundEditor.onDidChangeCursorPosition(debouncedFocus);
    }
    debouncedFocus();
  };

  const startDidNotHold = (message: string) => {
    startFailures += 1;
    if (startFailures >= START_ATTEMPTS) {
      retryStartAfter = Date.now() + START_RETRY_AFTER_STOP_MS;
      // (the slow retries say nothing new: the reason is on the list already)
      if (startGaveUpFor !== null) return;
      startGaveUpFor = currentSession()?.sessionKey ?? queuedSessionKey ?? liveSessionKey ?? "";
    } else {
      retryStartAfter = Date.now() + Math.min(60_000, 2_000 * 2 ** (startFailures - 1));
    }
    showLiveError(message);
  };
  // A Build of the document, or a saved source file: try again now.
  const retryStoppedStart = () => {
    if (startGaveUpFor === null) return;
    forgetStartFailures();
    if (active && !engineStarted && !starting) void start();
  };

  const start = async () => {
    if (!bridge?.start || starting || Date.now() < retryStartAfter || !currentSession()) return;
    const startLifecycleVersion = lifecycleVersion;
    const request = {};
    starting = request;
    try {
      const result = await bridge.start(compileEngine);
      if (!active || startLifecycleVersion !== lifecycleVersion) return;
      if (result?.code === "TDOM_TEX_COMMAND_MISSING" && result.command) {
        // Started again as soon as the command is installed (checkHealth).
        retryStartAfter = Number.POSITIVE_INFINITY;
        showMissingCommand(result.command);
        return;
      }
      if (!result?.ok || (!result.url && !result.fallback)) {
        startDidNotHold(result?.error || "");
        return;
      }
      fallback = result.fallback === true;
      engineStarted = true;
      engineKept = true;
      // An engine counts once it has taken the document (sendPush); the
      // whole-document compile needs none.
      engineHeldDocument = false;
      if (fallback) forgetStartFailures();
      missingCommand = null;
      onRuntimeError(null);
      bindActiveEditor();
      // Same document as the engine already holds (a return from AI mode or
      // a restore): main sends it into the engine's stream, no reopen.
      sourceRefreshPending = true;
      pushCurrent();
    } catch (error) {
      if (active && startLifecycleVersion === lifecycleVersion) {
        startDidNotHold(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (starting === request) starting = null;
    }
  };

  // Stop driving the engine. Unless the preview is switched off, the engine
  // keeps its document: AI mode and a history restore come back to it
  // without opening it again.
  const suspend = () => {
    retireFirstPaper(false);
    if (runningPdf) void bridge?.supersedePdf?.(runningPdf.id);
    modelTexts = new WeakMap();
    if (usingPdf() || publishedFallback) clearFallbackPaper();
    fallback = false;
    pdfRetry = null;
    missingCommand = null;
    fallbackBuildInProgress = false;
    retryStartAfter = 0;
    forgetStartFailures();
    pushRetryAfter = 0;
    pushFailures = 0;
    starting = null;
    pdfWanted = false;
    onRuntimeError(null);
    builtSnapshot = null;
    buildStartEditVersion = null;
    lifecycleVersion += 1;
    latestPushVersion += 1;
    pushSoon.cancel();
    resyncSoon.cancel();
    debouncedFocus.cancel();
    cursorDisposable?.dispose();
    cursorDisposable = null;
    boundEditor = null;
    queuedSessionKey = null;
    queuedEditVersion = -1;
    resetEdits();
    sync += 1;
    windowed = false;
    sourceRefreshPending = false;
    engineStarted = false;
    engineUrl = null;
    liveSessionKey = null;
    limitedSessionKey = null;
    buildOwnsView = false;
    liveExpectedSrcRev = null;
    liveGeneration += 1;
    distributeLive(null);
  };

  const applyActive = (next: boolean) => {
    if (active === next) return;
    active = next;
    if (active) {
      poll = window.setInterval(refresh, 200);
      healthPoll = window.setInterval(checkHealth, 2_000);
      void start();
    } else {
      stopPolling();
      suspend();
    }
  };

  let historyBlocked = false;
  const refresh = () => {
    watchModels();
    const setting = getCompileEngine();
    const nextEngine = ["xelatex", "pdflatex", "uplatex"].includes(setting) ? setting : "lualatex";
    if (compileEngine !== nextEngine) {
      compileEngine = nextEngine;
      missingCommand = null;
      // Keep the current paper and any unsaved model until the replacement
      // is ready, but invalidate results from a different typesetter.
      lifecycleVersion += 1;
      latestPushVersion += 1;
      if (runningPdf) void bridge?.supersedePdf?.(runningPdf.id);
      pdfWanted = false;
      queuedSessionKey = null;
      limitedSessionKey = null;
      resetEdits();
      sourceRefreshPending = true;
      engineStarted = false;
      // The start that follows says which path the new typesetter takes;
      // until it answers, neither path sends (a whole-document compile
      // here was run twice: once now, once more on the answer).
      fallback = false;
      starting = null;
      retryStartAfter = 0;
      forgetStartFailures();
    }
    const enabled = editorSettings.isEnabled("preview.realtime");
    applyActive(enabled && !historyBlocked && getAppMode() === "code");
    if (!enabled && engineKept) {
      engineKept = false;
      void bridge?.stop?.();
    }
    if (!active) {
      distributeLive(null);
      return;
    }
    const session = currentSession();
    if (limitedSessionKey) {
      if (!session) return;
      if (session.sessionKey !== limitedSessionKey) {
        retireObsoleteSession(session.sessionKey);
        limitedSessionKey = null;
      } else if (!usingPdf()) return;
    }
    // Starts given up for one document do not hold for another.
    // (The old document is retired first: that would void a start already sent.)
    if (startGaveUpFor !== null && session && session.sessionKey !== startGaveUpFor) {
      retireObsoleteSession(session.sessionKey);
      forgetStartFailures();
    }
    if (!engineStarted && !starting && !limitedSessionKey) void start();
    bindActiveEditor();
    // A workspace switch can reuse the same Monaco editor instance while
    // swapping its model after currentFilePath changes; a tab switch can
    // select another document. The session key is the truth; pushCurrent
    // sends nothing when it and the document's text are already there.
    if (session) retireObsoleteSession(session.sessionKey);
    pushCurrent();
    if (engineUrl) distributeLive(engineUrl);
  };

  const refreshSource = (settledDiskChange = false) => {
    if (!active) return;
    sourceEditVersion += 1;
    sourceRefreshPending = true;
    latestInputAtEpochMs = Date.now();
    if (settledDiskChange) pushCurrent();
    else pushSoon();
  };

  // A Build is the one thing that can bring a limited document back under
  // the limit. Ask main again with the new paper; the answer either starts
  // Live or keeps the limit, and no engine is started just to ask.
  window.addEventListener("tex64:build-state", (event) => {
    buildStates += 1;
    const succeeded = (event as CustomEvent<{ state: string; workspaceRoot?: string; targetFile?: string }>).detail;
    if (succeeded?.state === "success" && startGaveUpFor !== null && succeeded.targetFile) {
      const root = getWorkspaceRoot();
      const target = succeeded.targetFile.replace(/\\/g, "/");
      const keys = root ? [`${root}\0${target}`, `${root}\0${root.replace(/\\/g, "/").replace(/\/$/, "")}/${target}`] : [];
      if (!succeeded.workspaceRoot || succeeded.workspaceRoot === root) {
        if (keys.includes(startGaveUpFor)) retryStoppedStart();
      }
    }
    if (active && usingPdf()) {
      const detail = (event as CustomEvent<{ state: string; workspaceRoot?: string }>).detail;
      if (!detail || (detail.workspaceRoot && detail.workspaceRoot !== getWorkspaceRoot())) return;
      if (detail.state === "building") {
        fallbackBuildInProgress = true;
        buildViewVersion += 1;
        latestPushVersion += 1;
        pdfWanted = false;
      } else if (detail.state === "success") {
        fallbackBuildInProgress = false;
        clearFallbackPaper();
        if (!limitedSessionKey && queuedEditVersion !== sourceEditVersion) {
          sourceRefreshPending = true;
          pushCurrent();
        }
      } else if (fallbackBuildInProgress) {
        fallbackBuildInProgress = false;
        sourceRefreshPending = true;
        pushCurrent();
      }
      if (!(limitedSessionKey && detail.state === "success")) return;
    }
    if (active && limitedSessionKey) {
      if ((event as CustomEvent<{ state: string }>).detail?.state !== "success") return;
      limitedSessionKey = null;
      sourceRefreshPending = true;
      pushCurrent();
      return;
    }
    if (!active || !liveTarget) return;
    const detail = (event as CustomEvent<{
      state: string; pdfPath?: string; targetFile?: string; workspaceRoot?: string;
      previousPdf?: boolean; sourceChanged?: boolean;
    }>).detail;
    const normalize = (value: string) => value.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, "");
    const root = liveTarget.workspaceRoot;
    if (detail.workspaceRoot && normalize(detail.workspaceRoot) !== normalize(root ?? "")) return;
    const absolute = (value: string) => /^(?:\/|[A-Za-z]:\/)/.test(value)
      ? normalize(value) : `${normalize(root ?? "")}/${normalize(value)}`;
    const pdfPath = detail.pdfPath ?? detail.targetFile?.replace(/\.tex$/i, ".pdf");
    if (!pdfPath || absolute(pdfPath) !== absolute(liveTarget.pdfPath)) return;
    if (detail.state === "building") {
      buildStartEditVersion ??= sourceEditVersion;
      const targetPdf = absolute(pdfPath);
      const targetIsVisible = getEditorGroups().some((group) =>
        group.viewer.getViewerMode() === "pdf" &&
        typeof group.currentFilePath === "string" &&
        absolute(group.currentFilePath) === targetPdf
      );
      if (detail.previousPdf === true && !targetIsVisible && !buildOwnsView) {
        const session = currentSession();
        builtSnapshot = session
          ? { sessionKey: session.sessionKey, editVersion: sourceEditVersion, chapter: chapterInFront }
          : null;
        buildOwnsView = Boolean(builtSnapshot);
        if (buildOwnsView) {
          buildViewVersion += 1;
          liveExpectedSrcRev = null;
          if (engineUrl) distributeLive(engineUrl);
        }
      }
      return;
    }
    const sourceChanged = buildStartEditVersion !== null && buildStartEditVersion !== sourceEditVersion ||
      getDirtyFileSnapshots(() => "").some((snapshot) => snapshot.isDirty && PROJECT_SOURCE_RE.test(snapshot.path));
    buildStartEditVersion = null;
    if (detail.state !== "success") return;
    detail.sourceChanged = sourceChanged;
    // A completed Build owns the paper only while this exact source remains
    // current. The engine keeps its accepted source, document generation and
    // warm checkpoints, so the next edit stays in its stream. Ownership travels
    // with the Live state: a PDF tab this Build has just opened applies it
    // once its viewer is ready, and late responses redistribute it unchanged.
    const built = sourceChanged ? null : currentSession();
    builtSnapshot = built ? { sessionKey: built.sessionKey, editVersion: sourceEditVersion, chapter: chapterInFront } : null;
    buildOwnsView = Boolean(builtSnapshot);
    if (buildOwnsView) buildViewVersion += 1;
    liveExpectedSrcRev = null;
    if (engineUrl) distributeLive(engineUrl);
    if (!buildOwnsView) {
      sourceRefreshPending = true;
      pushSoon();
    }
  });

  // History owns the writer barrier while it restores files. The renderer
  // stops sending at once so no edit of a buffer about to be replaced
  // reaches the engine; the engine keeps its document for the return.
  const history = (window as unknown as { tex64History?: { onChange: (listener: (message: any) => void) => () => void } }).tex64History;
  // Only the visible live preview needs to watch editor swaps.
  let poll: number | undefined;
  let healthPoll: number | undefined;
  const stopPolling = () => {
    window.clearInterval(poll);
    window.clearInterval(healthPoll);
    poll = undefined;
    healthPoll = undefined;
  };
  let checkingHealth = false;
  // Retries that wait on something outside the editor: a transient compile
  // failure, or a TeX command the user is installing.
  const checkHealth = async () => {
    if (!active || checkingHealth) return;
    if (usingPdf() && pdfRetry?.at != null && pdfRetry.editVersion === sourceEditVersion &&
        Date.now() >= pdfRetry.at && !compilingPdf && !fallbackBuildInProgress) {
      // Retry a transient file/launcher failure once. An unchanged permanent
      // failure must not keep starting TeX in the background.
      pdfRetry.at = null;
      sourceRefreshPending = true;
      pushCurrent();
      return;
    }
    const missing = missingCommand;
    if (!missing || Date.now() < missing.checkAfter || !bridge?.commandAvailable || fallbackBuildInProgress || compilingPdf) return;
    missing.checkAfter = Date.now() + 5000;
    checkingHealth = true;
    try {
      if (await bridge.commandAvailable(missing.name) && active && missingCommand === missing) {
        missingCommand = null;
        onRuntimeError(null);
        if (!engineStarted) {
          retryStartAfter = 0;
          void start();
        } else {
          sourceRefreshPending = true;
          pushCurrent();
        }
      }
    } catch {
      // A transient IPC failure leaves the missing-tool check scheduled.
    } finally {
      checkingHealth = false;
    }
  };

  // The engine process ended without being asked to (main says so at once).
  const unsubscribeEngineExit = bridge?.onEngineExited?.((state) => {
    if (!active || fallback || !engineStarted) return;
    const key = queuedSessionKey ?? liveSessionKey;
    if (state?.pageLimited && key) {
      askAfterPageLimit();
      return;
    }
    lifecycleVersion += 1;
    latestPushVersion += 1;
    engineStarted = false;
    // A restart is not a source change: a Build that still matches the
    // source keeps the paper, and the recovered frame arrives held. An
    // edit made meanwhile releases it through the accepted push as usual.
    liveExpectedSrcRev = null;
    // Keep the last painted paper through restart. The new push advances
    // its generation, even if the port is reused: the frame still holds the
    // ended engine's revisions and would take every lower one of the new
    // engine for an old one.
    engineUrl = null;
    queuedSessionKey = null;
    resetEdits();
    // One that ran this document is started again at once; one that ended
    // before it took the document counts as a start that failed.
    if (!engineHeldDocument) startDidNotHold(state?.error || "");
    void start();
  });

  const unsubscribeSettings = editorSettings.subscribe((change) => {
    if (change.kind !== "flag" || change.id !== "preview.realtime") return;
    refresh();
  });

  const unsubscribeInputs = bridge?.onInputsChanged?.(({ workspaceRoot, rootFile }) => {
    if (!active || !usingPdf() || workspaceRoot !== getWorkspaceRoot() ||
        queuedSessionKey !== `${workspaceRoot}\0${rootFile}`) return;
    refreshSource(true);
  });

  const unsubscribeHistory = history?.onChange((message) => {
    const phase = message.type === "workspace:operation" ? message.payload?.phase
      : message.type === "updateWorkspace" ? message.payload?.workspaceOperation?.phase : undefined;
    if (typeof phase !== "string") return;
    historyBlocked = phase !== "idle";
    refresh();
  });

  window.addEventListener("pagehide", () => {
    unsubscribeSettings?.();
    unsubscribeHistory?.();
    unsubscribeInputs?.();
    unsubscribeEngineExit?.();
    stopPolling();
  }, { once: true });
  // Clear renderer state left by a reload before restoring the current
  // setting.
  distributeLive(null);
  refresh();
  const isLivePaper = (pdfPath: string) => {
    const root = currentLiveRoot();
    return active && root !== null && root.replace(/\.tex$/i, ".pdf") === pdfPath;
  };
  const environmentInstalled = () => {
    if (missingCommand) missingCommand.checkAfter = 0;
    if (!engineStarted) {
      retryStartAfter = 0;
      forgetStartFailures();
    }
    void checkHealth();
    refresh();
  };
  // A source file of the open project was saved (a preamble or root edit may
  // have removed what stopped the engine).
  const sourceSaved = (path: string) => {
    if (PROJECT_SOURCE_RE.test(path)) retryStoppedStart();
  };
  return { isActive: () => active, isLivePaper, refreshMode: refresh, refreshSource, environmentInstalled, sourceSaved };
};
