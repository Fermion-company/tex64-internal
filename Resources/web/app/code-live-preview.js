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
import { editorSettings } from "./editor-settings/editor-settings-store.js";
import { uiText } from "./i18n.js";
import { getEditorModelPath } from "./editor-session/model-path.js";
// Runs the task when the code that asked for it has finished, before the
// browser does anything else. A timer, even of one millisecond, waits until
// the editor has laid out and painted the keystroke: 10 ms and more on the
// way to the engine. Everything the editor changes in the same call (a
// paste, several cursors, the \end{…} it adds after a \begin{…}) is still
// taken together.
const createMicrotaskTask = (task) => {
    let queued = false;
    let generation = 0;
    const schedule = () => {
        if (queued)
            return;
        queued = true;
        const scheduled = generation;
        queueMicrotask(() => {
            if (scheduled !== generation)
                return;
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
const createDelayedTask = (task, delayMs) => {
    let timer = null;
    const schedule = () => {
        if (timer)
            clearTimeout(timer);
        timer = setTimeout(() => {
            timer = null;
            task();
        }, delayMs);
    };
    schedule.cancel = () => {
        if (timer)
            clearTimeout(timer);
        timer = null;
    };
    return schedule;
};
// One change of ordinary characters (or a deletion): nothing the editor
// answers with an edit of its own, as it does for a brace, a backslash
// command or a new line.
const PLAIN_TYPED_TEXT_RE = /^[^\\{}[\]$%&#^_~\r\n]*$/;
const isPlainTypedChange = (event) => {
    var _a;
    return event.isFlush !== true && Array.isArray(event.changes) && event.changes.length === 1 &&
        typeof ((_a = event.changes[0]) === null || _a === void 0 ? void 0 : _a.text) === "string" && PLAIN_TYPED_TEXT_RE.test(event.changes[0].text);
};
const PROJECT_SOURCE_RE = /\.(?:tex|bib|sty|cls|bst|bbx|cbx|cfg|clo|def|fd|ldf|lbx|ltx|dtx|ins|tikz|pgf)$/i;
export const initCodeLivePreview = ({ getCompileEngine = () => "lualatex", getMonacoApi, getActiveGroup, getEditorGroups, getAppMode, getWorkspaceRoot, getWorkspaceFiles, getRootFile, getRootSource, getLastBuildTarget, getDocumentFor, getDocumentsIncluding, getDirtyFileSnapshots, onRuntimeError, hasSavedPaper, showFirstPaper, showKeptPaper, closeFirstPaper, followInBuiltPaper, }) => {
    var _a, _b;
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
    const isStandaloneSource = (text) => {
        const source = text.slice(0, STANDALONE_SCAN)
            .replace(/(^|[^\\])%[^\n]*/g, "$1")
            .replace(VERBATIM_RE, " ")
            .replace(/\\KKcodeS[\s\S]*?\\KKcodeE/g, " ")
            .replace(/\\KKverb\|[^|\n]*\|/g, " ")
            .replace(/\\(?:verb|lstinline)\*?([^A-Za-z\s{])[^\n]*?\1/g, " ");
        const documentClass = /\\document(?:class|style)\s*(?:\[[^\]]*\])?\s*\{/.exec(source);
        if (!documentClass)
            return false;
        const body = /\\begin\s*\{document\}/.exec(source);
        if (!body || body.index < documentClass.index)
            return false;
        return !/\\(?:begin\s*\{|part\b|chapter\b|(?:sub)*section\b|input\b|include\b)/.test(source.slice(0, documentClass.index));
    };
    // A chapter of a book (subfiles): its class line names the book, and
    // main names it both a document of its own and a part of that book.
    const subfileBook = (text) => { var _a, _b; return (_b = (_a = /^(?:[ \t]*(?:%[^\n]*)?\r?\n)*[ \t]*\\documentclass\s*\[([^\]]*)\]\s*\{subfiles\}/.exec(text.slice(0, STANDALONE_SCAN))) === null || _a === void 0 ? void 0 : _a[1].trim()) !== null && _b !== void 0 ? _b : null; };
    // Whether `file` is the book that `chapter` names from its own folder.
    const isBookOf = (chapter, book, file) => {
        const parts = [];
        for (const part of `${chapter.replace(/[^/]*$/, "")}${book}`.split("/")) {
            if (part === "..")
                parts.pop();
            else if (part && part !== ".")
                parts.push(part);
        }
        return parts.join("/").replace(/\.tex$/i, "") === file.replace(/^\/+/, "").replace(/\.tex$/i, "");
    };
    // The answer for a file holds until an edit lands before the point that
    // decided it (the end of its \begin{document} line, or the end of the scan).
    const standaloneAnswers = new WeakMap();
    const standaloneOf = (model, readText) => {
        const cached = model ? standaloneAnswers.get(model) : undefined;
        if (cached)
            return cached.value;
        const text = readText();
        const value = isStandaloneSource(text);
        const body = text.slice(0, STANDALONE_SCAN).search(/\\begin\s*\{document\}[^\n]*/);
        if (model)
            standaloneAnswers.set(model, { value, decidedBy: body < 0 ? STANDALONE_SCAN : body + 64 });
        return value;
    };
    const forgetStandalone = (model, event) => {
        var _a;
        const cached = standaloneAnswers.get(model);
        if (!cached)
            return;
        if (event.isFlush || !((_a = event.changes) === null || _a === void 0 ? void 0 : _a.length) ||
            event.changes.some((change) => change.rangeOffset < cached.decidedBy))
            standaloneAnswers.delete(model);
    };
    let queuedDefault = null;
    let queuedLastBuild = null;
    const currentLiveRoot = () => {
        // the document Live was last asked for: a long boot leaves liveSessionKey
        // on the document before it for minutes, and answering with that one
        // sent Live back to it in the middle of the boot
        const key = queuedSessionKey !== null && queuedSessionKey !== void 0 ? queuedSessionKey : liveSessionKey;
        const root = getWorkspaceRoot();
        const prefix = root && `${root}\0`;
        return prefix && (key === null || key === void 0 ? void 0 : key.startsWith(prefix)) ? key.slice(prefix.length) : null;
    };
    // A full push reads every dirty buffer once per revision.
    let modelTexts = new WeakMap();
    const readModelText = (model) => {
        var _a;
        const version = (_a = model.getVersionId) === null || _a === void 0 ? void 0 : _a.call(model);
        if (version === undefined)
            return model.getValue();
        const cached = modelTexts.get(model);
        if ((cached === null || cached === void 0 ? void 0 : cached.version) === version)
            return cached.text;
        const text = model.getValue();
        modelTexts.set(model, { version, text });
        return text;
    };
    const readEditorText = (editor) => {
        var _a, _b, _c;
        const model = (_a = editor.getModel) === null || _a === void 0 ? void 0 : _a.call(editor);
        return model && typeof model.getValue === "function"
            ? readModelText(model)
            : (_c = (_b = editor.getValue) === null || _b === void 0 ? void 0 : _b.call(editor)) !== null && _c !== void 0 ? _c : "";
    };
    // `undefined`: main has not said yet which document the file belongs to.
    const liveRootFor = (path, isStandalone, bookNamed) => {
        var _a, _b, _c;
        const configuredRoot = getRootFile();
        const isTex = Boolean(path && path.toLowerCase().endsWith(".tex"));
        if (!isTex) {
            // Clicking the paper, a reference PDF or a style file adds no new
            // manuscript selection. Keep the document the user was editing.
            const running = currentLiveRoot();
            const files = getWorkspaceFiles === null || getWorkspaceFiles === void 0 ? void 0 : getWorkspaceFiles();
            if (running && (!files || files.includes(running))) {
                const built = getLastBuildTarget === null || getLastBuildTarget === void 0 ? void 0 : getLastBuildTarget();
                if (configuredRoot && configuredRoot !== queuedDefault && (getRootSource === null || getRootSource === void 0 ? void 0 : getRootSource()) === "manual")
                    return configuredRoot;
                if (built && built !== queuedLastBuild && (!files || files.includes(built)))
                    return built;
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
                if (owner === undefined)
                    return running;
                if ((getLastBuildTarget === null || getLastBuildTarget === void 0 ? void 0 : getLastBuildTarget()) !== path && path !== configuredRoot &&
                    ((_a = getDocumentsIncluding === null || getDocumentsIncluding === void 0 ? void 0 : getDocumentsIncluding(path)) === null || _a === void 0 ? void 0 : _a.includes(running)))
                    return running;
            }
            // A chapter opened before its book is live follows the book, unless the
            // chapter itself was built or chosen: on its own it reads "../book",
            // which TeX finds neither from here nor from a Build.
            if ((owner === undefined || owner === path) && path !== configuredRoot &&
                (getLastBuildTarget === null || getLastBuildTarget === void 0 ? void 0 : getLastBuildTarget()) !== path) {
                const named = bookNamed();
                if (named !== null && owner === undefined)
                    return undefined;
                const including = named !== null ? (_b = getDocumentsIncluding === null || getDocumentsIncluding === void 0 ? void 0 : getDocumentsIncluding(path)) !== null && _b !== void 0 ? _b : [] : [];
                // The detected root comes last: with two books of the same chapter it
                // says nothing about which of them is meant.
                const book = [
                    (getRootSource === null || getRootSource === void 0 ? void 0 : getRootSource()) === "manual" ? configuredRoot : null,
                    getLastBuildTarget === null || getLastBuildTarget === void 0 ? void 0 : getLastBuildTarget(),
                    including.find((file) => isBookOf(path, named !== null && named !== void 0 ? named : "", file)),
                    configuredRoot,
                    including.length === 1 ? including[0] : null,
                ].find((file) => file && including.includes(file));
                if (book)
                    return book;
            }
            if (owner && /\.tex$/i.test(owner))
                return owner;
            if (isStandalone())
                return path;
        }
        if (configuredRoot && (getRootSource === null || getRootSource === void 0 ? void 0 : getRootSource()) === "manual")
            return configuredRoot;
        const lastBuilt = (_c = getLastBuildTarget === null || getLastBuildTarget === void 0 ? void 0 : getLastBuildTarget()) !== null && _c !== void 0 ? _c : null;
        return configuredRoot || (lastBuilt && /\.tex$/i.test(lastBuilt) ? lastBuilt : null) || (isTex ? path : null);
    };
    const bridge = window.tex64Tdom;
    let active = false;
    let starting = null;
    let engineStarted = false;
    // The engine (or the PDF compiler) holds a document for this window until
    // the preview is switched off.
    let engineKept = false;
    let compileEngine = "lualatex";
    let fallback = false;
    let publishedFallback = false;
    let missingCommand = null;
    let pdfRetry = null;
    let fallbackBuildInProgress = false;
    let runningPdf = null;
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
    let startGaveUpFor = null;
    let engineHeldDocument = false;
    const START_ATTEMPTS = 3;
    const START_RETRY_AFTER_STOP_MS = 5 * 60000;
    const forgetStartFailures = () => {
        startFailures = 0;
        if (startGaveUpFor !== null)
            retryStartAfter = 0;
        startGaveUpFor = null;
    };
    let pushRetryAfter = 0;
    let pushFailures = 0;
    let engineUrl = null;
    let liveGeneration = 0;
    let lifecycleVersion = 0;
    let latestPushVersion = 0;
    let liveSessionKey = null;
    let liveTarget = null;
    let boundEditor = null;
    let cursorDisposable = null;
    let queuedSessionKey = null;
    let queuedActivePath;
    let queuedEditVersion = -1;
    let latestInputAtEpochMs = 0;
    // Session and edit version a completed Build typeset. Dirty-only buffers
    // cannot tell a saved edit from the Build's source, so edits are counted.
    // (`chapter`: the manuscript file last shown in the Build's paper)
    let builtSnapshot = null;
    // The chapter of a book shown chapter by chapter that was last in front:
    // the one a Build's paper is of, also when its PDF's tab, a .bib or the log
    // is in front as the Build ends.
    let chapterInFront = null;
    let sourceEditVersion = 0;
    let buildStartEditVersion = null;
    let sourceRefreshPending = false;
    let buildOwnsView = false;
    let buildViewVersion = 0;
    // Revision accepted for the first change after a Build; the viewer keeps the
    // Build PDF until Live presents at least this revision.
    let liveExpectedSrcRev = null;
    let lastWindowPreviewKey = null;
    // The resident engine has a page budget. A document without a usable
    // chapter window still updates through the PDF compiler.
    let limitedSessionKey = null;
    let waitingForChapter = false;
    // Edits since the last full push. `sync` names that push: the edits made
    // after it are ranges into its snapshot, and main sends them after it.
    // A file is `synced` once the engine has this sync's text of it from the
    // editor; until then its first change goes whole (a clean root or chapter
    // reached the engine from disk, which may differ in its line ends or BOM).
    let sync = 0;
    let synced = new Set();
    let windowed = false;
    const pendingEdits = new Map();
    // PDF path: a compile of the newest text is wanted.
    let pdfWanted = false;
    let compilingPdf = false;
    const usingPdf = () => fallback || (limitedSessionKey !== null && !waitingForChapter && Boolean(bridge === null || bridge === void 0 ? void 0 : bridge.compilePdf));
    // A close is the user's choice. Only offer the first paper once for
    // this document until Live is switched off or another document opens.
    let firstPaperSession = null;
    let firstPaperInWindow = false;
    const retireFirstPaper = (switchingDocument) => {
        var _a;
        keptPendingFor = null;
        closeFirstPaper(switchingDocument);
        if (firstPaperInWindow)
            void ((_a = bridge === null || bridge === void 0 ? void 0 : bridge.setUnbuiltWindow) === null || _a === void 0 ? void 0 : _a.call(bridge, null).catch(() => { }));
        firstPaperSession = null;
        firstPaperInWindow = false;
    };
    const offerFirstPaper = (key, target) => {
        var _a;
        if (!(target === null || target === void 0 ? void 0 : target.workspaceRoot) || firstPaperSession === key)
            return;
        firstPaperSession = key;
        firstPaperInWindow = showFirstPaper(target) === "window";
        if (firstPaperInWindow)
            void ((_a = bridge === null || bridge === void 0 ? void 0 : bridge.setUnbuiltWindow) === null || _a === void 0 ? void 0 : _a.call(bridge, target).catch(() => { }));
    };
    // The paper the engine kept of this document when it was last open (what
    // Live last showed) stands in until this session's is ready: asked for
    // first, and without one the saved PDF is shown as before. (Main answers
    // from one small file when there is none.)
    let keptPendingFor = null;
    // The document whose open has been announced and not yet answered: Live
    // holds the viewer for it, with no paper of its own yet.
    let openingFor = null;
    // Every state a Build reported: a Build that ran while a document opened
    // has the newer paper of it (sendPush, `noPaper`).
    let buildStates = 0;
    const offerKeptPaper = (key, target, saved) => {
        const root = target.workspaceRoot;
        if (!root || !(bridge === null || bridge === void 0 ? void 0 : bridge.keptPaper) || !(showKeptPaper === null || showKeptPaper === void 0 ? void 0 : showKeptPaper(target, null)))
            return false;
        keptPendingFor = key;
        void bridge.keptPaper({ workspaceRoot: root, pdfPath: target.pdfPath }).catch(() => null).then(kept => {
            var _a;
            // (the document was left, or its Live came first: nothing to stand in for)
            if (keptPendingFor !== key)
                return;
            keptPendingFor = null;
            if (!active || firstPaperSession === key || ((_a = currentSession()) === null || _a === void 0 ? void 0 : _a.sessionKey) !== key)
                return;
            if ((kept === null || kept === void 0 ? void 0 : kept.data) && (liveSessionKey !== key || openingFor === key) && showKeptPaper(target, kept.data))
                firstPaperSession = key;
            else if (saved)
                offerFirstPaper(key, target);
        });
        return true;
    };
    const cursorOffset = (editor) => {
        var _a, _b, _c, _d, _e, _f;
        if (editor === void 0) { editor = (_b = (_a = currentProjectSource()) === null || _a === void 0 ? void 0 : _a.editor) !== null && _b !== void 0 ? _b : null; }
        const position = (_c = editor === null || editor === void 0 ? void 0 : editor.getPosition) === null || _c === void 0 ? void 0 : _c.call(editor);
        const offset = position ? (_f = (_e = (_d = editor === null || editor === void 0 ? void 0 : editor.getModel) === null || _d === void 0 ? void 0 : _d.call(editor)) === null || _e === void 0 ? void 0 : _e.getOffsetAt) === null || _f === void 0 ? void 0 : _f.call(_e, position) : null;
        return Number.isFinite(Number(offset)) ? Number(offset) : null;
    };
    const focusCurrent = () => {
        if (!active || !engineStarted || fallback || !(bridge === null || bridge === void 0 ? void 0 : bridge.focus))
            return;
        // A character insertion moves the Monaco caret too. Let its edit go
        // first; a warm against the old source could take the resident chain
        // just before the real edit arrives.
        if (pendingEdits.size) {
            debouncedFocus();
            return;
        }
        const source = currentProjectSource();
        const offset = cursorOffset(source === null || source === void 0 ? void 0 : source.editor);
        if (offset == null)
            return;
        void bridge.focus({ offset, filePath: source === null || source === void 0 ? void 0 : source.path }).catch(() => { });
    };
    const debouncedFocus = createDelayedTask(focusCurrent, 160);
    // Flip the existing PDF surfaces into or out of live mode. The PDF
    // frame keeps its ordinary toolbar and swaps only the page canvas for the
    // embedded incremental renderer. While a completed Build owns the paper,
    // the same frame is kept below that PDF instead of being recreated.
    const distributeLive = (url, generation = liveGeneration) => {
        const payload = url && (liveTarget === null || liveTarget === void 0 ? void 0 : liveTarget.workspaceRoot) ? {
            url,
            generation,
            target: liveTarget,
            hold: buildOwnsView,
            expectedSrcRev: buildOwnsView ? null : liveExpectedSrcRev,
        } : null;
        for (const group of getEditorGroups()) {
            group.viewer.setLivePreview(url, generation, liveTarget, buildOwnsView, buildOwnsView ? null : liveExpectedSrcRev);
        }
        if (bridge === null || bridge === void 0 ? void 0 : bridge.setWindowPreview) {
            const key = JSON.stringify(payload);
            if (key !== lastWindowPreviewKey) {
                lastWindowPreviewKey = key;
                void bridge.setWindowPreview(payload).then((result) => {
                    if (!(result === null || result === void 0 ? void 0 : result.ok) && lastWindowPreviewKey === key)
                        lastWindowPreviewKey = null;
                }, () => {
                    if (lastWindowPreviewKey === key)
                        lastWindowPreviewKey = null;
                });
            }
        }
    };
    const showLiveError = (message) => {
        console.warn("[live-preview]", message);
        onRuntimeError(uiText("Real-time preview could not start.", "リアルタイムプレビューを起動できませんでした。") + ` ${message}`);
    };
    const showMissingCommand = (tool) => {
        missingCommand = { name: tool, checkAfter: Date.now() + 5000 };
        onRuntimeError(uiText(`Install ${tool} to update the real-time preview.`, `プレビューの更新には ${tool} が必要です。`));
    };
    const clearFallbackPaper = () => {
        var _a;
        publishedFallback = false;
        for (const group of getEditorGroups())
            group.viewer.showFallbackPreview(null, null);
        void ((_a = bridge === null || bridge === void 0 ? void 0 : bridge.showWindowPdf) === null || _a === void 0 ? void 0 : _a.call(bridge, null));
    };
    const sameFilePath = (left, right) => {
        const comparable = (value) => {
            const normalized = value.replace(/\\/g, "/");
            return /^[A-Za-z]:\//.test(normalized) ? normalized.toLowerCase() : normalized;
        };
        return comparable(left) === comparable(right);
    };
    const currentProjectSource = () => {
        var _a, _b;
        const group = getActiveGroup();
        const path = group.currentFilePath;
        const editor = group.editor;
        if (!path || !PROJECT_SOURCE_RE.test(path) || !(editor === null || editor === void 0 ? void 0 : editor.getValue))
            return null;
        const modelPath = getEditorModelPath((_b = (_a = editor.getModel) === null || _a === void 0 ? void 0 : _a.call(editor)) !== null && _b !== void 0 ? _b : null);
        // One Monaco editor is reused while setModel switches files. During that
        // handoff currentFilePath and the actual model can briefly name different
        // files; never attach one model's bytes to the other's path.
        if (modelPath && !sameFilePath(modelPath, path))
            return null;
        return { group, path, editor };
    };
    // The document the editor's front file belongs to, without reading any
    // buffer but (once per edit before its \begin{document}) the front one.
    const currentSession = () => {
        var _a, _b, _c, _d, _e, _f;
        const group = getActiveGroup();
        const editor = group.editor;
        const modelPath = getEditorModelPath((_b = (_a = editor === null || editor === void 0 ? void 0 : editor.getModel) === null || _a === void 0 ? void 0 : _a.call(editor)) !== null && _b !== void 0 ? _b : null);
        // The editor is between two models: wait until its path catches up.
        if (group.currentFilePath && PROJECT_SOURCE_RE.test(group.currentFilePath) && (editor === null || editor === void 0 ? void 0 : editor.getValue) &&
            modelPath && !sameFilePath(modelPath, group.currentFilePath))
            return null;
        const current = currentProjectSource();
        const model = ((_e = (_d = current === null || current === void 0 ? void 0 : (_c = current.editor).getModel) === null || _d === void 0 ? void 0 : _d.call(_c)) !== null && _e !== void 0 ? _e : null);
        const workspaceRoot = getWorkspaceRoot();
        const rootFile = liveRootFor((_f = current === null || current === void 0 ? void 0 : current.path) !== null && _f !== void 0 ? _f : null, () => standaloneOf(model, () => current ? readEditorText(current.editor) : ""), () => current ? subfileBook(readEditorText(current.editor)) : null);
        if (rootFile === undefined)
            return null;
        if (workspaceRoot && rootFile) {
            return {
                current,
                workspaceRoot,
                rootFile,
                sessionKey: `${workspaceRoot}\0${rootFile}`,
                target: /\.tex$/i.test(rootFile) ? { workspaceRoot, pdfPath: rootFile.replace(/\.tex$/i, ".pdf") } : null,
            };
        }
        if (!current || !current.path.toLowerCase().endsWith(".tex"))
            return null;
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
        var _a, _b;
        const session = currentSession();
        if (!session)
            return null;
        const { current, workspaceRoot, rootFile, sessionKey, target } = session;
        if (workspaceRoot && rootFile) {
            const buffers = new Map();
            for (const snapshot of getDirtyFileSnapshots(readModelText)) {
                if (snapshot.isDirty && !snapshot.truncated && PROJECT_SOURCE_RE.test(snapshot.path)) {
                    buffers.set(snapshot.path, snapshot.content);
                }
            }
            if ((current === null || current === void 0 ? void 0 : current.group.isDirty) && !buffers.has(current.path)) {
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
                    activePath: current === null || current === void 0 ? void 0 : current.path,
                    // (and the caret in it: that page of the chapter is laid out first)
                    activeOffset: (_b = cursorOffset((_a = current === null || current === void 0 ? void 0 : current.editor) !== null && _a !== void 0 ? _a : null)) !== null && _b !== void 0 ? _b : undefined,
                    clientEditAtEpochMs: latestInputAtEpochMs || undefined,
                },
            };
        }
        const source = readEditorText(current.editor);
        return {
            sessionKey,
            buffers: new Map([[current.path, source]]),
            target,
            payload: {
                source,
                path: current.path,
                clientEditAtEpochMs: latestInputAtEpochMs || undefined,
            },
        };
    };
    const resetEdits = () => {
        pendingEdits.clear();
        flushEditsSoon.cancel();
        synced = new Set();
    };
    const retireObsoleteSession = (nextSessionKey) => {
        var _a;
        const queuedSessionIsObsolete = queuedSessionKey !== null && queuedSessionKey !== nextSessionKey;
        const visibleSessionIsObsolete = liveSessionKey !== null && liveSessionKey !== nextSessionKey;
        if (!queuedSessionIsObsolete && !visibleSessionIsObsolete)
            return;
        // Invalidate an in-flight result immediately. Otherwise a completed
        // /open for the previous project can briefly reactivate its iframe after
        // the editor has already switched.
        retireFirstPaper(true);
        pdfRetry = null;
        missingCommand = null;
        if (runningPdf)
            void ((_a = bridge === null || bridge === void 0 ? void 0 : bridge.supersedePdf) === null || _a === void 0 ? void 0 : _a.call(bridge, runningPdf.id));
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
    let limitedRetryTimer = null;
    const retryLimited = (sessionKey) => {
        if (limitedRetryTimer !== null)
            clearTimeout(limitedRetryTimer);
        limitedRetryTimer = setTimeout(() => {
            limitedRetryTimer = null;
            if (!active || limitedSessionKey !== sessionKey)
                return;
            limitedSessionKey = null;
            sourceRefreshPending = true;
            pushCurrent();
        }, 5000);
    };
    const enterPageLimit = (sessionKey, pending = false) => {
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
            if (firstPaperSession === sessionKey && liveTarget && !(hasSavedPaper === null || hasSavedPaper === void 0 ? void 0 : hasSavedPaper(liveTarget)))
                retireFirstPaper(false);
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
    const releaseBuildFor = (releaseBuildView, srcRev) => {
        if (!buildOwnsView || releaseBuildView !== buildViewVersion)
            return false;
        builtSnapshot = null;
        buildOwnsView = false;
        liveExpectedSrcRev = Number.isInteger(srcRev) ? Number(srcRev) : null;
        return true;
    };
    // The engine needs the editor's whole text again: one full push, however
    // many answers ask for it.
    const resyncSoon = createMicrotaskTask(() => {
        if (!active)
            return;
        sourceRefreshPending = true;
        pushCurrent();
    });
    const flushEdits = () => {
        var _a, _b;
        flushEditsSoon.cancel();
        if (!pendingEdits.size || !(bridge === null || bridge === void 0 ? void 0 : bridge.edit))
            return;
        const edits = [];
        for (const [path, entry] of pendingEdits) {
            if (entry.closed)
                edits.push({ path, closed: true });
            else if (entry.full) {
                if ((_b = (_a = entry.model).isDisposed) === null || _b === void 0 ? void 0 : _b.call(_a))
                    continue;
                edits.push({ path, full: entry.model.getValue() });
                synced.add(path);
            }
            else
                edits.push({ path, changes: entry.changes });
        }
        pendingEdits.clear();
        if (!edits.length)
            return;
        const sentSync = sync;
        const sentLifecycle = lifecycleVersion;
        // The first change after a Build lets Live take the paper back.
        const releaseBuildView = buildOwnsView && builtSnapshot ? buildViewVersion : null;
        void bridge.edit({ sync: sentSync, edits, clientEditAtEpochMs: latestInputAtEpochMs || undefined }).then((answer) => {
            if (!active || sentLifecycle !== lifecycleVersion || sentSync !== sync)
                return;
            if (!(answer === null || answer === void 0 ? void 0 : answer.ok)) {
                if (answer === null || answer === void 0 ? void 0 : answer.resync)
                    resyncSoon();
                return;
            }
            if (releaseBuildFor(releaseBuildView, answer.srcRev) && engineUrl)
                distributeLive(engineUrl, liveGeneration);
        }, (error) => {
            console.warn("[live-preview]", error instanceof Error ? error.message : String(error));
            if (active && sentSync === sync)
                resyncSoon();
        });
    };
    const flushEditsSoon = createMicrotaskTask(flushEdits);
    const recordEdit = (model, path, event) => {
        var _a;
        let entry = pendingEdits.get(path);
        if (!entry || entry.closed) {
            entry = { model, changes: [], full: !synced.has(path), closed: false };
            pendingEdits.set(path, entry);
        }
        entry.model = model;
        if (entry.full)
            return;
        // A flush or an EOL change replaces the text without saying where.
        if (event.isFlush || !((_a = event.changes) === null || _a === void 0 ? void 0 : _a.length)) {
            entry.full = true;
            entry.changes = [];
            return;
        }
        for (const change of event.changes) {
            entry.changes.push({ offset: change.rangeOffset, length: change.rangeLength, text: change.text });
        }
    };
    const onModelContent = (model, event) => {
        forgetStandalone(model, event);
        if (!active)
            return;
        const path = getEditorModelPath(model);
        if (!path || !PROJECT_SOURCE_RE.test(path))
            return;
        sourceEditVersion += 1;
        latestInputAtEpochMs = Date.now();
        if (usingPdf()) {
            pushSoon();
            return;
        }
        // Before the first push the engine has no document; that push reads this text.
        if (!sync || !queuedSessionKey || limitedSessionKey)
            return;
        recordEdit(model, path, event);
        // The editor lays out and paints the keystroke before its call
        // returns (6 ms measured). Plain typing does not wait for that; any
        // other change goes out when the call returns, with whatever the
        // editor adds to it.
        if (isPlainTypedChange(event))
            flushEdits();
        else
            flushEditsSoon();
    };
    const onModelDisposed = (model) => {
        if (!active || usingPdf() || !sync || !queuedSessionKey)
            return;
        const path = getEditorModelPath(model);
        if (!path || !PROJECT_SOURCE_RE.test(path))
            return;
        // The engine reads the file from disk again (an unsaved buffer that was
        // closed is gone with it).
        synced.delete(path);
        pendingEdits.set(path, { model, changes: [], full: false, closed: true });
        flushEditsSoon();
    };
    let modelsWatched = false;
    const watchModels = () => {
        var _a, _b, _c, _d;
        if (modelsWatched)
            return;
        const api = (_a = getMonacoApi()) === null || _a === void 0 ? void 0 : _a.editor;
        if (!(api === null || api === void 0 ? void 0 : api.onDidCreateModel))
            return;
        modelsWatched = true;
        const watch = (model) => {
            var _a;
            (_a = model.onDidChangeContent) === null || _a === void 0 ? void 0 : _a.call(model, (event) => onModelContent(model, event));
        };
        for (const model of (_c = (_b = api.getModels) === null || _b === void 0 ? void 0 : _b.call(api)) !== null && _c !== void 0 ? _c : [])
            watch(model);
        api.onDidCreateModel(watch);
        (_d = api.onWillDisposeModel) === null || _d === void 0 ? void 0 : _d.call(api, onModelDisposed);
    };
    // The push main has not answered yet: while the engine starts, main opens
    // the document in the chapter that is in front by then.
    let waitingPush = null;
    const moveWaitingPush = () => {
        var _a, _b;
        const session = waitingPush ? currentSession() : null;
        const path = (_a = session === null || session === void 0 ? void 0 : session.current) === null || _a === void 0 ? void 0 : _a.path;
        if (!waitingPush || !session || !path || session.sessionKey !== waitingPush.sessionKey || path === waitingPush.path)
            return;
        waitingPush.path = path;
        void ((_b = bridge === null || bridge === void 0 ? void 0 : bridge.inFront) === null || _b === void 0 ? void 0 : _b.call(bridge, { sync: waitingPush.sync, activePath: path }));
    };
    // One full push: the snapshot goes now, in order with the edits around it.
    const sendPush = async (snapshot, releaseBuildView) => {
        var _a;
        if (!(bridge === null || bridge === void 0 ? void 0 : bridge.push))
            return;
        sync += 1;
        const pushSync = sync;
        // The snapshot holds every change made so far: what is queued is in it,
        // and the files it sent whole are the ones the engine now has from the editor.
        synced = new Set(snapshot.buffers.keys());
        for (const [path, entry] of pendingEdits) {
            if (synced.has(path))
                pendingEdits.delete(path);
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
            !(hasSavedPaper === null || hasSavedPaper === void 0 ? void 0 : hasSavedPaper(target)) && (showKeptPaper === null || showKeptPaper === void 0 ? void 0 : showKeptPaper(target, null)));
        const buildStatesAtPush = buildStates;
        let result = null;
        let failure = null;
        try {
            const off = (_a = bridge.onOpeningPaper) === null || _a === void 0 ? void 0 : _a.call(bridge, paper => {
                var _a;
                if (paper.sync !== pushSync || sync !== pushSync || !active || pushLifecycle !== lifecycleVersion ||
                    pushVersion !== latestPushVersion || snapshot.sessionKey !== queuedSessionKey || buildOwnsView)
                    return;
                if (paper.data) {
                    // (a paper shown in the meantime, a Build's or Live's own, stays;
                    // Live may hold the pane for this open, with no paper yet: openingFor)
                    if (noPaper && target && firstPaperSession !== snapshot.sessionKey &&
                        (liveSessionKey !== snapshot.sessionKey || openingFor === snapshot.sessionKey) &&
                        buildStates === buildStatesAtPush && !(hasSavedPaper === null || hasSavedPaper === void 0 ? void 0 : hasSavedPaper(target)) &&
                        ((_a = currentSession()) === null || _a === void 0 ? void 0 : _a.sessionKey) === snapshot.sessionKey && (showKeptPaper === null || showKeptPaper === void 0 ? void 0 : showKeptPaper(target, paper.data))) {
                        firstPaperSession = snapshot.sessionKey;
                    }
                    return;
                }
                if (!paper.url)
                    return;
                if (paper.withdrawn) {
                    if (engineUrl === paper.url && liveSessionKey === snapshot.sessionKey) {
                        engineUrl = null;
                        distributeLive(null, ++liveGeneration);
                    }
                    return;
                }
                if (engineUrl !== paper.url || liveSessionKey !== snapshot.sessionKey)
                    liveGeneration += 1;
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
                if (snapshot.sessionKey !== liveSessionKey)
                    debouncedFocus();
                result = await pushing;
            }
            finally {
                off === null || off === void 0 ? void 0 : off();
                if ((waitingPush === null || waitingPush === void 0 ? void 0 : waitingPush.sync) === pushSync)
                    waitingPush = null;
                if (openingFor === snapshot.sessionKey)
                    openingFor = null;
            }
            if (!(result === null || result === void 0 ? void 0 : result.ok))
                failure = (result === null || result === void 0 ? void 0 : result.error) || "live preview push failed";
        }
        catch (error) {
            failure = error instanceof Error ? error.message : String(error);
        }
        const current = active && pushLifecycle === lifecycleVersion && snapshot.sessionKey === queuedSessionKey;
        if (failure !== null) {
            console.warn("[live-preview]", failure);
            if (!current || pushVersion !== latestPushVersion)
                return;
            // The engine could not take this document. Ask again later rather
            // than on every poll; a change on disk or a resync asks at once.
            pushFailures += 1;
            pushRetryAfter = Date.now() + Math.min(30000, 1000 * 2 ** (pushFailures - 1));
            queuedSessionKey = null;
            showLiveError(failure);
            return;
        }
        if (!current || !result)
            return;
        pushFailures = 0;
        pushRetryAfter = 0;
        engineHeldDocument = true;
        startFailures = 0;
        if (result.limited) {
            enterPageLimit(snapshot.sessionKey, result.pending === true);
            // Main is still reading what the chapter starts from: ask again.
            if (result.pending)
                retryLimited(snapshot.sessionKey);
            return;
        }
        if (pushSync === sync)
            windowed = result.windowed === true;
        // The engine accepted a source that differs from the Build's. A newer
        // push only moves it further, so an accepted release need not be the latest.
        const releasesBuild = releaseBuildFor(releaseBuildView, result.srcRev);
        if (result.url) {
            onRuntimeError(null);
            if (publishedFallback && !engineUrl && Number.isInteger(result.srcRev))
                liveExpectedSrcRev = Number(result.srcRev);
            // The URL opens the live document stream, including subsequent edits.
            if (engineUrl !== result.url || liveSessionKey !== snapshot.sessionKey)
                liveGeneration += 1;
            engineUrl = result.url;
            liveSessionKey = snapshot.sessionKey;
            liveTarget = snapshot.target;
            distributeLive(engineUrl, liveGeneration);
            offerFirstPaper(snapshot.sessionKey, snapshot.target);
        }
        else if (releasesBuild && engineUrl) {
            distributeLive(engineUrl, liveGeneration);
        }
    };
    // ---- the whole-document compile (pdfLaTeX/XeLaTeX/upLaTeX, past the Live length)
    const drainPdf = async () => {
        var _a, _b;
        if (compilingPdf || !(bridge === null || bridge === void 0 ? void 0 : bridge.compilePdf) || fallbackBuildInProgress)
            return;
        compilingPdf = true;
        try {
            while (active && pdfWanted && usingPdf() && !fallbackBuildInProgress) {
                pdfWanted = false;
                const snapshot = currentSnapshot();
                if (!snapshot)
                    break;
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
                }
                catch (error) {
                    result = { ok: false, error: error instanceof Error ? error.message : String(error) };
                }
                finally {
                    runningPdf = null;
                }
                if (!active || pushLifecycle !== lifecycleVersion)
                    continue;
                const busy = (result === null || result === void 0 ? void 0 : result.code) === "TDOM_BUILD_IN_PROGRESS" || (result === null || result === void 0 ? void 0 : result.code) === "TDOM_PREVIEW_BUSY";
                const ioFailure = !(result === null || result === void 0 ? void 0 : result.ok) && ((result === null || result === void 0 ? void 0 : result.code) === "TDOM_PREVIEW_IO_ERROR" || (!(result === null || result === void 0 ? void 0 : result.code) && Boolean(result === null || result === void 0 ? void 0 : result.error)));
                if (!busy && !ioFailure && pushVersion === latestPushVersion)
                    pdfRetry = null;
                // Display a finished revision of this paper even while its next
                // edit is queued. Waiting for typing to stop can hide every frame.
                if (snapshot.sessionKey !== queuedSessionKey || buildAtStart !== buildViewVersion || fallbackBuildInProgress)
                    continue;
                if ((result === null || result === void 0 ? void 0 : result.ok) && (result.data || result.url) && typeof result.generation === "number" && snapshot.target) {
                    missingCommand = result.command ? { name: result.command, checkAfter: Date.now() + 5000 } : null;
                    if (result.pendingBibliography && pushVersion === latestPushVersion)
                        sourceRefreshPending = true;
                    publishedFallback = true;
                    liveSessionKey = snapshot.sessionKey;
                    for (const group of getEditorGroups())
                        group.viewer.showFallbackPreview(snapshot.target, (_a = result.data) !== null && _a !== void 0 ? _a : null, result.generation, result.url);
                    void ((_b = bridge.showWindowPdf) === null || _b === void 0 ? void 0 : _b.call(bridge, result.generation));
                    if (engineUrl) {
                        engineUrl = null;
                        distributeLive(null, ++liveGeneration);
                    }
                    offerFirstPaper(snapshot.sessionKey, snapshot.target);
                    onRuntimeError(result.command
                        ? uiText(`Install ${result.command} to update the bibliography.`, `参考文献の更新には ${result.command} が必要です。`)
                        : result.warning || (result.pendingMathCloser
                            ? (result.pendingMathFile
                                ? uiText(`Close the formula in ${result.pendingMathFile} with ${result.pendingMathCloser}.`, `${result.pendingMathFile} の数式を ${result.pendingMathCloser} で閉じてください。`)
                                : uiText(`Close the formula with ${result.pendingMathCloser}.`, `数式の末尾に ${result.pendingMathCloser} を追加してください。`))
                            : result.missingDocumentEnd
                                ? uiText("Add \\end{document} to finish the manuscript.", "原稿の末尾に \\end{document} を追加してください。")
                                : null));
                }
                else if (pushVersion !== latestPushVersion) {
                    continue;
                }
                else if (busy) {
                    sourceRefreshPending = true;
                }
                else if ((result === null || result === void 0 ? void 0 : result.code) === "TDOM_TEX_COMMAND_MISSING") {
                    showMissingCommand(result.command || compileEngine);
                }
                else if ((result === null || result === void 0 ? void 0 : result.code) === "TDOM_PREVIEW_NO_PAGES") {
                    onRuntimeError(uiText("TeX produced no pages. Add document content to see the preview.", "本文を入力するとプレビューにページが表示されます。"));
                }
                else if ((result === null || result === void 0 ? void 0 : result.code) === "TDOM_TEX_ERROR") {
                    missingCommand = null;
                    onRuntimeError(result.error || uiText("Correct the TeX error to update the preview.", "原稿の組版エラーを修正するとプレビューが更新されます。"));
                }
                else if ((result === null || result === void 0 ? void 0 : result.code) === "TDOM_PREVIEW_SOURCE_LIMIT") {
                    onRuntimeError(uiText("The preview can stage up to 500 files per update, including the root manuscript.", "ルート原稿と未保存のファイルを合わせて500件までプレビューに反映できます。"));
                }
                else if (ioFailure) {
                    missingCommand = null;
                    if ((pdfRetry === null || pdfRetry === void 0 ? void 0 : pdfRetry.editVersion) !== editVersion)
                        pdfRetry = { editVersion, at: Date.now() + 2000 };
                    onRuntimeError((result === null || result === void 0 ? void 0 : result.error) || uiText("The preview could not finish typesetting.", "プレビューの組版を完了できませんでした。"));
                }
                else if ((result === null || result === void 0 ? void 0 : result.code) === "TDOM_PREVIEW_TIMEOUT") {
                    onRuntimeError(uiText("Typesetting the preview timed out.", "プレビューの組版が制限時間を超えました。"));
                }
            }
        }
        finally {
            compilingPdf = false;
        }
    };
    // ---- deciding what to send -------------------------------------------
    const pushCurrent = () => {
        var _a, _b, _c, _d, _e, _f;
        moveWaitingPush();
        // Only a start in flight (or backing off) holds the push: a document past
        // the Live length compiles with the engine stopped, and asking main again
        // for it (a Build, a chapter it was still reading) is a push main answers
        // without starting an engine just to ask.
        if (!active || !(bridge === null || bridge === void 0 ? void 0 : bridge.push) || (!engineStarted && (starting || Date.now() < retryStartAfter)))
            return;
        const session = currentSession();
        if (!session)
            return;
        if (limitedSessionKey === session.sessionKey && !usingPdf())
            return;
        retireObsoleteSession(session.sessionKey);
        const sessionChanged = session.sessionKey !== queuedSessionKey;
        let chapterMoved = false;
        if (usingPdf()) {
            if (!sessionChanged && !sourceRefreshPending && queuedEditVersion === sourceEditVersion)
                return;
        }
        else {
            // A tab switch is no change to the document, except in a window, which
            // keeps the chapter in front live.
            const windowMoved = windowed && ((_a = session.current) === null || _a === void 0 ? void 0 : _a.path) !== queuedActivePath;
            if (!sessionChanged && !sourceRefreshPending && !windowMoved)
                return;
            chapterMoved = windowMoved && !sessionChanged;
            // After a failure the same document is asked for again only later.
            if (sessionChanged && Date.now() < pushRetryAfter && !sourceRefreshPending)
                return;
        }
        // A Build keeps the paper until the engine accepts a source that differs
        // from the one it typeset; that push carries the release.
        const changedSinceBuild = Boolean(builtSnapshot) && (sourceRefreshPending ||
            session.sessionKey !== (builtSnapshot === null || builtSnapshot === void 0 ? void 0 : builtSnapshot.sessionKey) || sourceEditVersion !== (builtSnapshot === null || builtSnapshot === void 0 ? void 0 : builtSnapshot.editVersion));
        // Live shows the chapter it moves to. While the Build's PDF holds the
        // pane, nothing did: it stood where the Build left it (the cover, built
        // from the book's own file) whichever chapter came to the front, and the
        // first key typed there gave Live that place. The book's own file is no
        // chapter of it: Live keeps its chapter then, and so does this. Back in
        // the chapter already shown (from the PDF's own tab, a .bib, the book's
        // file), the paper stays where the reader has it.
        const front = (_b = session.current) === null || _b === void 0 ? void 0 : _b.path;
        if (sessionChanged)
            chapterInFront = null;
        if (front && /\.tex$/i.test(front) && session.rootFile && !sameFilePath(front, session.rootFile)) {
            if (chapterMoved && buildOwnsView && !changedSinceBuild && builtSnapshot &&
                !(builtSnapshot.chapter && sameFilePath(front, builtSnapshot.chapter))) {
                builtSnapshot.chapter = front;
                followInBuiltPaper === null || followInBuiltPaper === void 0 ? void 0 : followInBuiltPaper(front, session.rootFile, (_c = session.target) === null || _c === void 0 ? void 0 : _c.pdfPath);
            }
            chapterInFront = front;
        }
        if (session.target && firstPaperSession !== session.sessionKey && keptPendingFor !== session.sessionKey) {
            const saved = Boolean(hasSavedPaper === null || hasSavedPaper === void 0 ? void 0 : hasSavedPaper(session.target));
            const asked = sessionChanged && !usingPdf() && offerKeptPaper(session.sessionKey, session.target, saved);
            if (saved && !asked)
                offerFirstPaper(session.sessionKey, session.target);
        }
        queuedSessionKey = session.sessionKey;
        // For long books, main selects the chapter by the active path.
        queuedActivePath = (_d = session.current) === null || _d === void 0 ? void 0 : _d.path;
        queuedDefault = getRootFile();
        queuedLastBuild = (_e = getLastBuildTarget === null || getLastBuildTarget === void 0 ? void 0 : getLastBuildTarget()) !== null && _e !== void 0 ? _e : null;
        sourceRefreshPending = false;
        const releaseBuildView = changedSinceBuild ? buildViewVersion : null;
        if (usingPdf()) {
            pdfWanted = true;
            // Newer text stops the run in progress; the newest starts at once.
            if (runningPdf && !runningPdf.superseded && runningPdf.version !== sourceEditVersion) {
                runningPdf.superseded = true;
                void ((_f = bridge === null || bridge === void 0 ? void 0 : bridge.supersedePdf) === null || _f === void 0 ? void 0 : _f.call(bridge, runningPdf.id));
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
        var _a, _b;
        if (!active)
            return;
        const nextEditor = (_b = (_a = currentProjectSource()) === null || _a === void 0 ? void 0 : _a.editor) !== null && _b !== void 0 ? _b : null;
        if (nextEditor === boundEditor)
            return;
        cursorDisposable === null || cursorDisposable === void 0 ? void 0 : cursorDisposable.dispose();
        cursorDisposable = null;
        boundEditor = nextEditor;
        if (boundEditor === null || boundEditor === void 0 ? void 0 : boundEditor.onDidChangeCursorPosition) {
            cursorDisposable = boundEditor.onDidChangeCursorPosition(debouncedFocus);
        }
        debouncedFocus();
    };
    const startDidNotHold = (message) => {
        var _a, _b, _c, _d;
        startFailures += 1;
        if (startFailures >= START_ATTEMPTS) {
            retryStartAfter = Date.now() + START_RETRY_AFTER_STOP_MS;
            // (the slow retries say nothing new: the reason is on the list already)
            if (startGaveUpFor !== null)
                return;
            startGaveUpFor = (_d = (_c = (_b = (_a = currentSession()) === null || _a === void 0 ? void 0 : _a.sessionKey) !== null && _b !== void 0 ? _b : queuedSessionKey) !== null && _c !== void 0 ? _c : liveSessionKey) !== null && _d !== void 0 ? _d : "";
        }
        else {
            retryStartAfter = Date.now() + Math.min(60000, 2000 * 2 ** (startFailures - 1));
        }
        showLiveError(message);
    };
    // A Build of the document, or a saved source file: try again now.
    const retryStoppedStart = () => {
        if (startGaveUpFor === null)
            return;
        forgetStartFailures();
        if (active && !engineStarted && !starting)
            void start();
    };
    const start = async () => {
        if (!(bridge === null || bridge === void 0 ? void 0 : bridge.start) || starting || Date.now() < retryStartAfter || !currentSession())
            return;
        const startLifecycleVersion = lifecycleVersion;
        const request = {};
        starting = request;
        try {
            const result = await bridge.start(compileEngine);
            if (!active || startLifecycleVersion !== lifecycleVersion)
                return;
            if ((result === null || result === void 0 ? void 0 : result.code) === "TDOM_TEX_COMMAND_MISSING" && result.command) {
                // Started again as soon as the command is installed (checkHealth).
                retryStartAfter = Number.POSITIVE_INFINITY;
                showMissingCommand(result.command);
                return;
            }
            if (!(result === null || result === void 0 ? void 0 : result.ok) || (!result.url && !result.fallback)) {
                startDidNotHold((result === null || result === void 0 ? void 0 : result.error) || "");
                return;
            }
            fallback = result.fallback === true;
            engineStarted = true;
            engineKept = true;
            // An engine counts once it has taken the document (sendPush); the
            // whole-document compile needs none.
            engineHeldDocument = false;
            if (fallback)
                forgetStartFailures();
            missingCommand = null;
            onRuntimeError(null);
            bindActiveEditor();
            // Same document as the engine already holds (a return from AI mode or
            // a restore): main sends it into the engine's stream, no reopen.
            sourceRefreshPending = true;
            pushCurrent();
        }
        catch (error) {
            if (active && startLifecycleVersion === lifecycleVersion) {
                startDidNotHold(error instanceof Error ? error.message : String(error));
            }
        }
        finally {
            if (starting === request)
                starting = null;
        }
    };
    // Stop driving the engine. Unless the preview is switched off, the engine
    // keeps its document: AI mode and a history restore come back to it
    // without opening it again.
    const suspend = () => {
        var _a;
        retireFirstPaper(false);
        if (runningPdf)
            void ((_a = bridge === null || bridge === void 0 ? void 0 : bridge.supersedePdf) === null || _a === void 0 ? void 0 : _a.call(bridge, runningPdf.id));
        modelTexts = new WeakMap();
        if (usingPdf() || publishedFallback)
            clearFallbackPaper();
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
        cursorDisposable === null || cursorDisposable === void 0 ? void 0 : cursorDisposable.dispose();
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
    const applyActive = (next) => {
        if (active === next)
            return;
        active = next;
        if (active) {
            poll = window.setInterval(refresh, 200);
            healthPoll = window.setInterval(checkHealth, 2000);
            void start();
        }
        else {
            stopPolling();
            suspend();
        }
    };
    let historyBlocked = false;
    const refresh = () => {
        var _a, _b;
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
            if (runningPdf)
                void ((_a = bridge === null || bridge === void 0 ? void 0 : bridge.supersedePdf) === null || _a === void 0 ? void 0 : _a.call(bridge, runningPdf.id));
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
            void ((_b = bridge === null || bridge === void 0 ? void 0 : bridge.stop) === null || _b === void 0 ? void 0 : _b.call(bridge));
        }
        if (!active) {
            distributeLive(null);
            return;
        }
        const session = currentSession();
        if (limitedSessionKey) {
            if (!session)
                return;
            if (session.sessionKey !== limitedSessionKey) {
                retireObsoleteSession(session.sessionKey);
                limitedSessionKey = null;
            }
            else if (!usingPdf())
                return;
        }
        // Starts given up for one document do not hold for another.
        // (The old document is retired first: that would void a start already sent.)
        if (startGaveUpFor !== null && session && session.sessionKey !== startGaveUpFor) {
            retireObsoleteSession(session.sessionKey);
            forgetStartFailures();
        }
        if (!engineStarted && !starting && !limitedSessionKey)
            void start();
        bindActiveEditor();
        // A workspace switch can reuse the same Monaco editor instance while
        // swapping its model after currentFilePath changes; a tab switch can
        // select another document. The session key is the truth; pushCurrent
        // sends nothing when it and the document's text are already there.
        if (session)
            retireObsoleteSession(session.sessionKey);
        pushCurrent();
        if (engineUrl)
            distributeLive(engineUrl);
    };
    const refreshSource = (settledDiskChange = false) => {
        if (!active)
            return;
        sourceEditVersion += 1;
        sourceRefreshPending = true;
        latestInputAtEpochMs = Date.now();
        if (settledDiskChange)
            pushCurrent();
        else
            pushSoon();
    };
    // A Build is the one thing that can bring a limited document back under
    // the limit. Ask main again with the new paper; the answer either starts
    // Live or keeps the limit, and no engine is started just to ask.
    window.addEventListener("tex64:build-state", (event) => {
        var _a, _b, _c;
        buildStates += 1;
        const succeeded = event.detail;
        if ((succeeded === null || succeeded === void 0 ? void 0 : succeeded.state) === "success" && startGaveUpFor !== null && succeeded.targetFile) {
            const root = getWorkspaceRoot();
            const target = succeeded.targetFile.replace(/\\/g, "/");
            const keys = root ? [`${root}\0${target}`, `${root}\0${root.replace(/\\/g, "/").replace(/\/$/, "")}/${target}`] : [];
            if (!succeeded.workspaceRoot || succeeded.workspaceRoot === root) {
                if (keys.includes(startGaveUpFor))
                    retryStoppedStart();
            }
        }
        if (active && usingPdf()) {
            const detail = event.detail;
            if (!detail || (detail.workspaceRoot && detail.workspaceRoot !== getWorkspaceRoot()))
                return;
            if (detail.state === "building") {
                fallbackBuildInProgress = true;
                buildViewVersion += 1;
                latestPushVersion += 1;
                pdfWanted = false;
            }
            else if (detail.state === "success") {
                fallbackBuildInProgress = false;
                clearFallbackPaper();
                if (!limitedSessionKey && queuedEditVersion !== sourceEditVersion) {
                    sourceRefreshPending = true;
                    pushCurrent();
                }
            }
            else if (fallbackBuildInProgress) {
                fallbackBuildInProgress = false;
                sourceRefreshPending = true;
                pushCurrent();
            }
            if (!(limitedSessionKey && detail.state === "success"))
                return;
        }
        if (active && limitedSessionKey) {
            if (((_a = event.detail) === null || _a === void 0 ? void 0 : _a.state) !== "success")
                return;
            limitedSessionKey = null;
            sourceRefreshPending = true;
            pushCurrent();
            return;
        }
        if (!active || !liveTarget)
            return;
        const detail = event.detail;
        const normalize = (value) => value.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, "");
        const root = liveTarget.workspaceRoot;
        if (detail.workspaceRoot && normalize(detail.workspaceRoot) !== normalize(root !== null && root !== void 0 ? root : ""))
            return;
        const absolute = (value) => /^(?:\/|[A-Za-z]:\/)/.test(value)
            ? normalize(value) : `${normalize(root !== null && root !== void 0 ? root : "")}/${normalize(value)}`;
        const pdfPath = (_b = detail.pdfPath) !== null && _b !== void 0 ? _b : (_c = detail.targetFile) === null || _c === void 0 ? void 0 : _c.replace(/\.tex$/i, ".pdf");
        if (!pdfPath || absolute(pdfPath) !== absolute(liveTarget.pdfPath))
            return;
        if (detail.state === "building") {
            buildStartEditVersion !== null && buildStartEditVersion !== void 0 ? buildStartEditVersion : (buildStartEditVersion = sourceEditVersion);
            const targetPdf = absolute(pdfPath);
            const targetIsVisible = getEditorGroups().some((group) => group.viewer.getViewerMode() === "pdf" &&
                typeof group.currentFilePath === "string" &&
                absolute(group.currentFilePath) === targetPdf);
            if (detail.previousPdf === true && !targetIsVisible && !buildOwnsView) {
                const session = currentSession();
                builtSnapshot = session
                    ? { sessionKey: session.sessionKey, editVersion: sourceEditVersion, chapter: chapterInFront }
                    : null;
                buildOwnsView = Boolean(builtSnapshot);
                if (buildOwnsView) {
                    buildViewVersion += 1;
                    liveExpectedSrcRev = null;
                    if (engineUrl)
                        distributeLive(engineUrl);
                }
            }
            return;
        }
        const sourceChanged = buildStartEditVersion !== null && buildStartEditVersion !== sourceEditVersion ||
            getDirtyFileSnapshots(() => "").some((snapshot) => snapshot.isDirty && PROJECT_SOURCE_RE.test(snapshot.path));
        buildStartEditVersion = null;
        if (detail.state !== "success")
            return;
        detail.sourceChanged = sourceChanged;
        // A completed Build owns the paper only while this exact source remains
        // current. The engine keeps its accepted source, document generation and
        // warm checkpoints, so the next edit stays in its stream. Ownership travels
        // with the Live state: a PDF tab this Build has just opened applies it
        // once its viewer is ready, and late responses redistribute it unchanged.
        const built = sourceChanged ? null : currentSession();
        builtSnapshot = built ? { sessionKey: built.sessionKey, editVersion: sourceEditVersion, chapter: chapterInFront } : null;
        buildOwnsView = Boolean(builtSnapshot);
        if (buildOwnsView)
            buildViewVersion += 1;
        liveExpectedSrcRev = null;
        if (engineUrl)
            distributeLive(engineUrl);
        if (!buildOwnsView) {
            sourceRefreshPending = true;
            pushSoon();
        }
    });
    // History owns the writer barrier while it restores files. The renderer
    // stops sending at once so no edit of a buffer about to be replaced
    // reaches the engine; the engine keeps its document for the return.
    const history = window.tex64History;
    // Only the visible live preview needs to watch editor swaps.
    let poll;
    let healthPoll;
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
        if (!active || checkingHealth)
            return;
        if (usingPdf() && (pdfRetry === null || pdfRetry === void 0 ? void 0 : pdfRetry.at) != null && pdfRetry.editVersion === sourceEditVersion &&
            Date.now() >= pdfRetry.at && !compilingPdf && !fallbackBuildInProgress) {
            // Retry a transient file/launcher failure once. An unchanged permanent
            // failure must not keep starting TeX in the background.
            pdfRetry.at = null;
            sourceRefreshPending = true;
            pushCurrent();
            return;
        }
        const missing = missingCommand;
        if (!missing || Date.now() < missing.checkAfter || !(bridge === null || bridge === void 0 ? void 0 : bridge.commandAvailable) || fallbackBuildInProgress || compilingPdf)
            return;
        missing.checkAfter = Date.now() + 5000;
        checkingHealth = true;
        try {
            if (await bridge.commandAvailable(missing.name) && active && missingCommand === missing) {
                missingCommand = null;
                onRuntimeError(null);
                if (!engineStarted) {
                    retryStartAfter = 0;
                    void start();
                }
                else {
                    sourceRefreshPending = true;
                    pushCurrent();
                }
            }
        }
        catch {
            // A transient IPC failure leaves the missing-tool check scheduled.
        }
        finally {
            checkingHealth = false;
        }
    };
    // The engine process ended without being asked to (main says so at once).
    const unsubscribeEngineExit = (_a = bridge === null || bridge === void 0 ? void 0 : bridge.onEngineExited) === null || _a === void 0 ? void 0 : _a.call(bridge, (state) => {
        if (!active || fallback || !engineStarted)
            return;
        const key = queuedSessionKey !== null && queuedSessionKey !== void 0 ? queuedSessionKey : liveSessionKey;
        if ((state === null || state === void 0 ? void 0 : state.pageLimited) && key) {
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
        if (!engineHeldDocument)
            startDidNotHold((state === null || state === void 0 ? void 0 : state.error) || "");
        void start();
    });
    const unsubscribeSettings = editorSettings.subscribe((change) => {
        if (change.kind !== "flag" || change.id !== "preview.realtime")
            return;
        refresh();
    });
    const unsubscribeInputs = (_b = bridge === null || bridge === void 0 ? void 0 : bridge.onInputsChanged) === null || _b === void 0 ? void 0 : _b.call(bridge, ({ workspaceRoot, rootFile }) => {
        if (!active || !usingPdf() || workspaceRoot !== getWorkspaceRoot() ||
            queuedSessionKey !== `${workspaceRoot}\0${rootFile}`)
            return;
        refreshSource(true);
    });
    const unsubscribeHistory = history === null || history === void 0 ? void 0 : history.onChange((message) => {
        var _a, _b, _c;
        const phase = message.type === "workspace:operation" ? (_a = message.payload) === null || _a === void 0 ? void 0 : _a.phase
            : message.type === "updateWorkspace" ? (_c = (_b = message.payload) === null || _b === void 0 ? void 0 : _b.workspaceOperation) === null || _c === void 0 ? void 0 : _c.phase : undefined;
        if (typeof phase !== "string")
            return;
        historyBlocked = phase !== "idle";
        refresh();
    });
    window.addEventListener("pagehide", () => {
        unsubscribeSettings === null || unsubscribeSettings === void 0 ? void 0 : unsubscribeSettings();
        unsubscribeHistory === null || unsubscribeHistory === void 0 ? void 0 : unsubscribeHistory();
        unsubscribeInputs === null || unsubscribeInputs === void 0 ? void 0 : unsubscribeInputs();
        unsubscribeEngineExit === null || unsubscribeEngineExit === void 0 ? void 0 : unsubscribeEngineExit();
        stopPolling();
    }, { once: true });
    // Clear renderer state left by a reload before restoring the current
    // setting.
    distributeLive(null);
    refresh();
    const isLivePaper = (pdfPath) => {
        const root = currentLiveRoot();
        return active && root !== null && root.replace(/\.tex$/i, ".pdf") === pdfPath;
    };
    const environmentInstalled = () => {
        if (missingCommand)
            missingCommand.checkAfter = 0;
        if (!engineStarted) {
            retryStartAfter = 0;
            forgetStartFailures();
        }
        void checkHealth();
        refresh();
    };
    // A source file of the open project was saved (a preamble or root edit may
    // have removed what stopped the engine).
    const sourceSaved = (path) => {
        if (PROJECT_SOURCE_RE.test(path))
            retryStoppedStart();
    };
    return { isActive: () => active, isLivePaper, refreshMode: refresh, refreshSource, environmentInstalled, sourceSaved };
};
