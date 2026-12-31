import { openSnippets } from "./app/snippets-ui.js";
import { initGitUi } from "./app/git-ui.js";
import { initHistoryUi } from "./app/history-ui.js";
import { collabSession } from "./app/collab/session.js";
import { initCollabBinding } from "./app/collab/binding.js";
import { initCollabUi } from "./app/collab/ui.js";
import { getDomRefs } from "./app/dom.js";
import { createAppActions } from "./app/actions.js";
import { initEditorSettingsControls } from "./app/editor-settings/editor-settings-controls.js";
import { initFeedbackModal } from "./app/feedback-modal.js";
import { createAppContext } from "./app/context.js";
import { initBridgeHandlers } from "./app/bridge-handlers.js";
import { initBridgeSender } from "./app/bridge-sender.js";
import { initDiffModal } from "./app/diff-modal.js";
import { initContextMenu } from "./app/context-menu.js";
import { initEditorSession } from "./app/editor-session.js";
import { getEditorModelPath } from "./app/editor-session/model-path.js";
import { initEditorTabsUi } from "./app/editor-tabs-ui.js";
import { initEnvRegistry } from "./app/env-registry-ui.js";
import { initFileTreeUi } from "./app/file-tree-ui.js";
import { initMathCaptureUi } from "./app/math-capture-ui.js";
import { initMathCapture } from "./app/math-capture.js";
import { initLauncherUi } from "./app/launcher-ui.js";
import { initOnboardingUi } from "./app/onboarding-ui.js";
import { initPrismImportUi } from "./app/prism-import-ui.js";
import { initMonacoSetup } from "./app/monaco-setup.js";
import { createFilePreviewBroker } from "./app/file-preview.js";
import { createFileExcerptBroker } from "./app/file-excerpt.js";
import { recognizeMath } from "./app/math-ocr.js";
import { createMathCaptureHandler } from "./main-math-capture.js";
import { initAiChatUi } from "./app/ai-chat-ui.js";
import { createVoiceEditController } from "./app/voice-edit.js";
import { createAppState } from "./app/state.js";
import { createViewer } from "./app/viewer.js";
import { initBlockAutoDetection } from "./app/blocks/auto-detect.js";
import { initBlockEditSession } from "./app/blocks/edit-session.js";
import { initDetectedBlockUi } from "./app/blocks/detected-ui.js";
import { initBlockInputUi } from "./app/blocks/input-ui.js";
import { initMathLive } from "./app/blocks/mathlive.js";
import { initBlockInsertFlow } from "./app/blocks/insert-flow.js";
import { initBuildOpsUi } from "./app/build-ops-ui.js";
import { followsBuiltPaper } from "./app/jump-build-rules.js";
import { initIssuesUi } from "./app/issues-ui.js";
import { initOutlineUi } from "./app/outline-ui.js";
import { initRootSelectorUi } from "./app/root-selector-ui.js";
import { initSidebarResizer } from "./app/sidebar-resizer-ui.js";
import { initTabController } from "./app/tab-controller.js";
import { initUiEvents } from "./app/ui-events.js";
import { initSearchUi } from "./app/search-ui.js";
import { initSidebarVisibility } from "./app/sidebar-ui.js";
import { initSidebarSections } from "./app/sidebar-sections-ui.js";
import { initBottomPanelUi } from "./app/bottom-panel-ui.js";
import { initTerminalUi } from "./app/terminal-ui.js";
import { initBillingUi } from "./app/billing-ui.js";
import { initSettingsUi } from "./app/settings-ui.js";
import { initZoteroSettingsUi } from "./app/zotero-ui.js";
import { initWordCountUi } from "./app/word-count-ui.js";
import { setCitationDocumentResolver } from "./app/citation-insert.js";
import { initAnnouncementsUi } from "./app/announcements-ui.js";
import { initWorkspaceController } from "./app/workspace-controller.js";
import { getUiLocale, initI18n, onUiLocaleChange, uiText } from "./app/i18n.js";
import { initAppearanceTheme } from "./app/appearance.js";
import { createIssuesProxy } from "./app/issues-proxy.js";
import { APP_MODE_STORAGE_KEY, initAppModeUi, prepareCodeWorkspaceHandoff, prepareAppModeTransition, resolveInitialAppMode, } from "./app/app-mode.js";
import { initAiModeUi } from "./app/ai-mode-ui.js";
import { initProCanvasUi } from "./app/pro-canvas/canvas-ui.js";
import { initCodeLivePreview } from "./app/code-live-preview.js";
import { resolveLivePreviewWorkspacePath } from "./app/live-preview-path.js";
import { prepareRendererForQuit } from "./app/quit-preparation.js";
import { describeSaveFailure, setupSaveStatusUi } from "./app/save-status-ui.js";
import { showEditorNotice } from "./app/editor-notice.js";
import { revealInFileManagerLabel } from "./app/file-manager-label.js";
import { createKeptCopyNotices, keptCopyNoticeText } from "./app/kept-copy-notice.js";
import { INTERRUPTED_SAVE_HELP_PATH, tex64Url } from "./app/platform-links.js";
export const initMain = () => {
    window.addEventListener("DOMContentLoaded", () => {
        var _a, _b, _c, _d, _e, _f, _g, _h, _j;
        initAppearanceTheme();
        initI18n();
        requestAnimationFrame(() => {
            document.body.classList.add("is-ready");
        });
        const dom = getDomRefs();
        const { tabs, editorHost, editorViewer, editorViewerImage, editorViewerPdf, editorHostSecondary, editorViewerSecondary, editorViewerImageSecondary, editorViewerPdfSecondary, editorFallbackSecondary, } = dom;
        let postToNative = () => false;
        let requestLiveSource = (_payload) => { };
        // A place marked in the live preview names its source file the engine's
        // way; the chat needs the workspace path.
        const withResolvedPdfSource = (payload) => {
            var _a;
            const source = (_a = payload.source) !== null && _a !== void 0 ? _a : null;
            if (!source)
                return payload;
            const path = resolveLivePreviewWorkspacePath(source.file, getWorkspaceRootKey());
            return { ...payload, sourcePath: path !== null && path !== void 0 ? path : null };
        };
        let requestLiveEdit = (_payload) => { };
        let requestLiveAnchor = (payload, reply) => {
            reply({ sessionId: payload.sessionId, requestId: payload.requestId,
                activationId: payload.activationId, documentEpoch: payload.documentEpoch,
                file: payload.file, sourceRev: payload.sourceRev, ok: false });
        };
        let refreshCodeLivePreview = () => { };
        let openIntegratedTerminal = (_directory) => { };
        let isReverseSynctexEnabled = () => true;
        let blockAutoDetect = null;
        let blockEditSession = null;
        let blockInsertApi = null;
        let triggerBlockInsert = () => { };
        let resetBlockSession = (_options) => { };
        let editorSession;
        let collabBinding = null;
        let collabUi = null;
        const wordCountUi = initWordCountUi({ editorSession: () => editorSession, documentFor: (path) => buildOps === null || buildOps === void 0 ? void 0 : buildOps.documentFor(path) });
        // Citations go to the bibliography of the document the user chose to build.
        setCitationDocumentResolver((path) => buildOps === null || buildOps === void 0 ? void 0 : buildOps.documentFor(path));
        // Shared text files are saved by the collaboration session, not by autosave.
        const collabFileBridge = {
            isBound: (path) => Boolean(collabBinding === null || collabBinding === void 0 ? void 0 : collabBinding.isBound(path)),
            flush: () => collabSession.flush(),
        };
        let editorTabsUi;
        let buildOps;
        let outlineUi;
        let issuesUi;
        let rootSelectorUi;
        let resizerUi;
        let aiChatUi = null;
        let billingUi = null;
        let mathCapture = null;
        // The PDF pane has no tab strip: the × at the end of its toolbar closes the
        // PDF as the tab's × did (an emptied right-hand group gives its space back).
        const closePdfIn = (groupKey) => {
            const group = editorSession === null || editorSession === void 0 ? void 0 : editorSession.getEditorGroup(groupKey);
            const path = group === null || group === void 0 ? void 0 : group.currentFilePath;
            if (group && path && /\.pdf$/i.test(path))
                editorSession.closeTab(group, path);
        };
        const primaryViewer = createViewer({
            editorViewer,
            editorViewerImage,
            editorViewerPdf,
            editorHost,
            onPdfReverseRequest: (payload) => {
                if (!isReverseSynctexEnabled()) {
                    return;
                }
                postToNative({
                    type: "synctex:reverse",
                    page: payload.page,
                    x: payload.x,
                    y: payload.y,
                    pdfPath: payload.pdfPath,
                    context: payload.context,
                    fallbackGeneration: payload.fallbackGeneration,
                    ...(payload.kept ? { kept: true } : {}),
                }, true);
            },
            onLiveRuntimeError: (message) => issuesProxy.setLiveRuntimeError("primary", message),
            onLiveSourceRequest: (payload) => requestLiveSource(payload),
            onLiveEditRequest: (payload) => requestLiveEdit(payload),
            onLiveEditAnchorRequest: (payload, reply) => requestLiveAnchor(payload, reply),
            onPdfAskAxiom: (payload) => {
                openAxiomPanel();
                aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.askFromPdf(withResolvedPdfSource(payload));
            },
            onPdfClose: () => closePdfIn("primary"),
        });
        const secondaryViewer = createViewer({
            editorViewer: editorViewerSecondary,
            editorViewerImage: editorViewerImageSecondary,
            editorViewerPdf: editorViewerPdfSecondary,
            editorHost: editorHostSecondary,
            onPdfReverseRequest: (payload) => {
                if (!isReverseSynctexEnabled()) {
                    return;
                }
                postToNative({
                    type: "synctex:reverse",
                    page: payload.page,
                    x: payload.x,
                    y: payload.y,
                    pdfPath: payload.pdfPath,
                    context: payload.context,
                    fallbackGeneration: payload.fallbackGeneration,
                    ...(payload.kept ? { kept: true } : {}),
                }, true);
            },
            onLiveRuntimeError: (message) => issuesProxy.setLiveRuntimeError("secondary", message),
            onLiveSourceRequest: (payload) => requestLiveSource(payload),
            onLiveEditRequest: (payload) => requestLiveEdit(payload),
            onLiveEditAnchorRequest: (payload, reply) => requestLiveAnchor(payload, reply),
            onPdfAskAxiom: (payload) => {
                openAxiomPanel();
                aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.askFromPdf(withResolvedPdfSource(payload));
            },
            onPdfClose: () => closePdfIn("secondary"),
        });
        const bridgeWindow = window;
        bridgeWindow.__tex64TestRecognizeMath = (imageDataUrl) => recognizeMath(imageDataUrl);
        const appState = createAppState();
        const appActions = createAppActions(appState);
        const appContext = createAppContext({
            dom,
            bridgeWindow,
            viewers: { primary: primaryViewer, secondary: secondaryViewer },
        });
        let updateIssues = (_count, _summary, _status, _issues) => { };
        const issuesProxy = createIssuesProxy((count, summary, status, issues) => {
            updateIssues(count, summary, status, issues);
        });
        const updateIssuesProxy = issuesProxy.updateIssuesProxy;
        postToNative = initBridgeSender({
            bridgeWindow,
            updateIssues: updateIssuesProxy,
        });
        let workspaceSwitchInFlight = false;
        const requestWorkspaceChange = (payload) => {
            if (workspaceSwitchInFlight)
                return false;
            workspaceSwitchInFlight = true;
            const reportSwitchFailure = (message) => {
                launcherUi.setStatus({ isBusy: false, message });
                updateIssuesProxy(1, message, "error", [{ severity: "error", message }]);
            };
            void (async () => {
                var _a;
                try {
                    // A root switch changes what every relative path means. Save Code's
                    // buffers only after every old-root writer has really stopped.
                    const handoff = await prepareCodeWorkspaceHandoff({
                        quiesce: async () => { var _a, _b, _c; return (_c = (await ((_b = (_a = bridgeWindow.tex64Ai) === null || _a === void 0 ? void 0 : _a.quiesce) === null || _b === void 0 ? void 0 : _b.call(_a)))) !== null && _c !== void 0 ? _c : { ok: false }; },
                        saveCode: () => editorSession.saveDirtyFiles(),
                    });
                    if (!handoff.ok) {
                        const message = (_a = handoff.error) !== null && _a !== void 0 ? _a : (handoff.phase === "save"
                            ? uiText("Save the current files before changing projects.", "現在のファイルを保存してからプロジェクトを切り替えてください。")
                            : uiText("The current operation has not stopped yet. Try changing projects again.", "実行中の処理がまだ停止していません。もう一度プロジェクトを切り替えてください。"));
                        reportSwitchFailure(message);
                        return;
                    }
                    if (!postToNative(payload)) {
                        reportSwitchFailure(uiText("Native integration is not available.", "ネイティブ連携が利用できません。"));
                    }
                }
                catch (error) {
                    reportSwitchFailure(error instanceof Error ? error.message : uiText("Could not open the project.", "プロジェクトを開けませんでした。"));
                }
                finally {
                    workspaceSwitchInFlight = false;
                }
            })();
            return true;
        };
        const filePreviewBroker = createFilePreviewBroker((payload, silent) => postToNative(payload, silent));
        const fileExcerptBroker = createFileExcerptBroker((payload, silent) => postToNative(payload, silent));
        let workspaceController = null;
        const getWorkspaceRootKey = () => { var _a; return (_a = workspaceController === null || workspaceController === void 0 ? void 0 : workspaceController.getWorkspaceRootKey()) !== null && _a !== void 0 ? _a : null; };
        const getWorkspaceFiles = () => { var _a; return (_a = workspaceController === null || workspaceController === void 0 ? void 0 : workspaceController.getWorkspaceFiles()) !== null && _a !== void 0 ? _a : []; };
        const getWorkspaceFolders = () => { var _a; return (_a = workspaceController === null || workspaceController === void 0 ? void 0 : workspaceController.getWorkspaceFolders()) !== null && _a !== void 0 ? _a : []; };
        const getWorkspaceName = () => { var _a; return (_a = workspaceController === null || workspaceController === void 0 ? void 0 : workspaceController.getWorkspaceName()) !== null && _a !== void 0 ? _a : uiText("No workspace selected", "ワークスペース未選択"); };
        const getRootFilePath = () => { var _a; return (_a = workspaceController === null || workspaceController === void 0 ? void 0 : workspaceController.getRootFilePath()) !== null && _a !== void 0 ? _a : null; };
        const getRootSource = () => { var _a; return (_a = workspaceController === null || workspaceController === void 0 ? void 0 : workspaceController.getRootSource()) !== null && _a !== void 0 ? _a : "auto"; };
        const getBuildProfiles = () => { var _a; return (_a = workspaceController === null || workspaceController === void 0 ? void 0 : workspaceController.getBuildProfiles()) !== null && _a !== void 0 ? _a : []; };
        const getBuildProfileId = () => { var _a; return (_a = workspaceController === null || workspaceController === void 0 ? void 0 : workspaceController.getBuildProfileId()) !== null && _a !== void 0 ? _a : null; };
        const getIndexLabels = () => { var _a; return (_a = workspaceController === null || workspaceController === void 0 ? void 0 : workspaceController.getIndexLabels()) !== null && _a !== void 0 ? _a : []; };
        const getIndexCitations = () => { var _a; return (_a = workspaceController === null || workspaceController === void 0 ? void 0 : workspaceController.getIndexCitations()) !== null && _a !== void 0 ? _a : []; };
        const getIndexSections = () => { var _a; return (_a = workspaceController === null || workspaceController === void 0 ? void 0 : workspaceController.getIndexSections()) !== null && _a !== void 0 ? _a : []; };
        const getIndexTodos = () => { var _a; return (_a = workspaceController === null || workspaceController === void 0 ? void 0 : workspaceController.getIndexTodos()) !== null && _a !== void 0 ? _a : []; };
        const getCurrentIssues = () => { var _a; return (_a = workspaceController === null || workspaceController === void 0 ? void 0 : workspaceController.getCurrentIssues()) !== null && _a !== void 0 ? _a : []; };
        let setPendingBuildIssuesFocus = (_value) => { };
        let onFilesTabActive = () => { };
        let onSettingsTabActive = () => { };
        let updateEditorWordWrap = (_enabled) => { };
        let pendingEditorWordWrapEnabled = null;
        const tabController = initTabController(appContext, {
            onFilesTabActive: () => onFilesTabActive(),
            onSettingsTabActive: () => onSettingsTabActive(),
        });
        const sidebarSections = initSidebarSections();
        // Outline and History are sections of the file panel now, and Project is
        // the first group of Settings > Build: anything that asks for those panels
        // lands there.
        let previousSettingsTab = "files";
        let settingsOpener = null;
        const setActiveTab = (tabKey) => {
            const currentTab = tabController.getActiveTab();
            if ((tabKey === "settings" || tabKey === "project") && currentTab !== "settings" && currentTab !== "project") {
                previousSettingsTab = currentTab;
                settingsOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
            }
            if (tabKey === "outline" || tabKey === "history") {
                if (!bottomPanelUi.isSidebarVisible())
                    bottomPanelUi.toggleSidebar();
                tabController.setActiveTab("files");
                sidebarSections.open(tabKey);
                return;
            }
            if (tabKey === "project") {
                tabController.setActiveTab("settings");
                settingsUi.openSettingsPage("build");
                return;
            }
            tabController.setActiveTab(tabKey);
        };
        // The full-screen settings overlay covers the sidebar rail, so closing it
        // needs its own affordances: the top-right close button and Escape.
        const closeSettings = () => {
            setActiveTab(previousSettingsTab);
            if (settingsOpener === null || settingsOpener === void 0 ? void 0 : settingsOpener.isConnected)
                settingsOpener.focus({ preventScroll: true });
            settingsOpener = null;
        };
        const openAxiomPanel = () => {
            if (!bottomPanelUi.isSidebarVisible())
                bottomPanelUi.toggleSidebar();
            setActiveTab("ai");
        };
        const settingsCloseButton = document.getElementById("settings-close");
        if (settingsCloseButton instanceof HTMLElement) {
            settingsCloseButton.addEventListener("click", closeSettings);
        }
        window.addEventListener("keydown", (event) => {
            if (event.key === "Escape" &&
                !event.defaultPrevented &&
                tabController.getActiveTab() === "settings") {
                event.preventDefault();
                closeSettings();
            }
        });
        const envRegistry = initEnvRegistry(appContext, {
            getWorkspaceRootKey: appActions.getWorkspaceRootKey,
            onRefreshDetectedBlock: (allowTabSwitch = false) => {
                blockEditSession === null || blockEditSession === void 0 ? void 0 : blockEditSession.refreshDetectedBlock(allowTabSwitch);
            },
        });
        let codeLivePreview;
        const settingsUi = initSettingsUi(appContext, {
            envRegistry,
            getWorkspaceRootKey: appActions.getWorkspaceRootKey,
            getBuildProfiles,
            getBuildProfileId,
            postToNative: (payload, silent) => postToNative(payload, silent),
            onEditorWordWrapChange: (enabled) => {
                pendingEditorWordWrapEnabled = enabled;
                updateEditorWordWrap(enabled);
            },
            onPdfViewerModeChange: (mode) => {
                void mode;
            },
            saveDirtyFiles: () => editorSession.saveDirtyFiles(),
            onRuntimeDetection: (ready) => {
                if (ready) {
                    if (onboardingUi.isVisible()) {
                        onboardingUi.finish();
                    }
                    return;
                }
                if (onboardingUi.isVisible()) {
                    return;
                }
                onboardingUi.showChoice();
            },
            onRuntimeInstallEvent: (event) => {
                var _a, _b, _c, _d, _e;
                if (event.kind === "result" && event.success)
                    codeLivePreview === null || codeLivePreview === void 0 ? void 0 : codeLivePreview.environmentInstalled();
                const variant = event.variant === "full" ? "full" : "light";
                if (!onboardingUi.isVisible()) {
                    return;
                }
                if (event.kind === "result") {
                    if (event.success) {
                        // The whole point of the gate: the editor appears the moment TeX works.
                        onboardingUi.finish();
                    }
                    else {
                        onboardingUi.showFailure((_a = event.message) !== null && _a !== void 0 ? _a : "");
                    }
                    return;
                }
                onboardingUi.showProgress({
                    variant,
                    percent: event.kind === "start" ? 0 : (_b = event.percent) !== null && _b !== void 0 ? _b : null,
                    phase: (_c = event.phase) !== null && _c !== void 0 ? _c : "",
                    current: (_d = event.current) !== null && _d !== void 0 ? _d : null,
                    total: (_e = event.total) !== null && _e !== void 0 ? _e : null,
                });
            },
            onRequestFirstBuild: () => {
                setActiveTab("files");
                if (buildOps && typeof buildOps.startBuild === "function") {
                    buildOps.startBuild();
                }
            },
        });
        initZoteroSettingsUi();
        isReverseSynctexEnabled = () => settingsUi.getReverseSynctexEnabled();
        onSettingsTabActive = () => settingsUi.checkEnvironmentStatus();
        initEditorSettingsControls();
        initFeedbackModal(appContext, {
            submitFeedback: settingsUi.submitFeedback,
            onFeedbackStatus: settingsUi.onFeedbackStatus,
        });
        const announcementsUi = initAnnouncementsUi({
            submitFeedback: settingsUi.submitFeedback,
            postToNative: (payload, silent) => postToNative(payload, silent),
            openAxiom: () => {
                openAxiomPanel();
                window.requestAnimationFrame(() => { var _a; return (_a = document.getElementById("ai-input")) === null || _a === void 0 ? void 0 : _a.focus(); });
            },
        });
        const contextMenu = initContextMenu(appContext);
        const launcherUi = initLauncherUi(appContext, {
            onCreate: () => {
                requestWorkspaceChange({ type: "createProject", locale: getUiLocale() });
            },
            onOpen: () => {
                requestWorkspaceChange({ type: "openWorkspace", locale: getUiLocale() });
            },
            onOpenRecent: (path) => {
                requestWorkspaceChange({ type: "openRecentProject", path });
            },
            onRemoveRecent: (path) => {
                postToNative({ type: "removeRecentProject", path });
            },
        });
        // First-run gate for TeX. It is created before anything asks about the
        // environment so the very first detection result can raise it, and it sits
        // above the launcher: a machine without TeX answers this before picking a
        // project.
        const revealAppBehindOnboarding = () => {
            if (!getWorkspaceRootKey()) {
                launcherUi.setVisible(true);
                launcherUi.setStatus({ isBusy: false, message: null });
            }
        };
        const onboardingUi = initOnboardingUi({
            startInstall: (variant) => {
                postToNative({ type: "env:install", target: "basictex", variant });
            },
            onFinished: () => {
                revealAppBehindOnboarding();
                prismImportUi.resume();
            },
        });
        // Prism export zips: File menu, or a .zip dropped on the launcher / file tree.
        const prismImportUi = initPrismImportUi({
            openProjectPath: (path) => {
                requestWorkspaceChange({ type: "openProjectPath", path });
            },
            getWorkspaceRoot: () => getWorkspaceRootKey(),
            showIssues: (summary, issues) => {
                updateIssuesProxy(issues.length, summary, issues.length ? "error" : "info", issues);
                setActiveTab("issues");
            },
            requestRuntimeSetup: () => {
                if (!onboardingUi.isVisible())
                    onboardingUi.showChoice();
            },
        });
        prismImportUi.attachZipDrop(appContext.dom.launcher);
        prismImportUi.attachZipDrop(appContext.dom.fileTree);
        // Request recent projects on startup
        postToNative({ type: "getRecentProjects" });
        const fileTreeUi = initFileTreeUi(appContext, {
            contextMenu,
            getWorkspaceRootKey,
            getWorkspaceName,
            getWorkspaceFiles,
            getWorkspaceFolders,
            getActiveFilePath: () => editorSession.getActiveFilePath(),
            getActiveEditorGroupKey: () => editorSession.getActiveEditorGroupKey(),
            requestOpenFile: (path, groupKey, force) => editorSession.requestOpenFile(path, groupKey, force),
            updateIssues: updateIssuesProxy,
            isAnyGroupComposing: () => editorSession.isAnyGroupComposing(),
            postToNative: (payload) => postToNative({ ...payload, expectedWorkspaceRoot: getWorkspaceRootKey() }),
            getDirtyPaths: () => editorSession.getDirtyPaths(),
            openTerminal: (directory) => openIntegratedTerminal(directory),
        });
        const detectedBlockUi = initDetectedBlockUi(dom);
        let activeBlockContext = null;
        let currentBlockDraft = null;
        /* const settingsAutoBuildButton = document.getElementById("settings-auto-build"); */ // Removed
        const { setAutoDetectedUi } = detectedBlockUi;
        const handleCursorPositionChange = (position) => {
            const activeGroup = editorSession.getActiveGroup();
            if (!activeGroup.editor)
                return;
            if (activeGroup.currentFilePath) {
                editorSession.recordCursorPosition(activeGroup.currentFilePath, position);
            }
            blockEditSession === null || blockEditSession === void 0 ? void 0 : blockEditSession.handleCursorPositionChange(position);
            aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.refreshContextBar();
        };
        let lastBuildMainFile = null;
        const documentOwners = new Map();
        const lastDocumentOwners = new Map();
        const documentOwnerOf = (path) => {
            var _a;
            const chosen = buildOps === null || buildOps === void 0 ? void 0 : buildOps.documentFor(path);
            if (chosen)
                return chosen;
            const key = `${(_a = getWorkspaceRootKey()) !== null && _a !== void 0 ? _a : ""}\0${path}`;
            if (!documentOwners.has(key)) {
                documentOwners.set(key, null);
                const bridge = window.tex64WordCount;
                if (!bridge) {
                    documentOwners.set(key, false);
                    return null;
                }
                void bridge.documentFor(path).then((result) => {
                    if (documentOwners.get(key) !== null)
                        return;
                    const owner = (result === null || result === void 0 ? void 0 : result.ok) && (typeof result.document === "string" || result.document === null)
                        ? { document: result.document, including: Array.isArray(result.including) ? result.including.filter((entry) => typeof entry === "string") : [] }
                        : false;
                    documentOwners.set(key, owner);
                    lastDocumentOwners.set(key, owner);
                }, () => { if (documentOwners.get(key) === null)
                    documentOwners.set(key, false); });
            }
            const answered = documentOwners.get(key);
            const owner = answered === null ? lastDocumentOwners.get(key) : answered;
            if (owner === false)
                return null;
            return lastBuildMainFile === path ? path : owner === null || owner === void 0 ? void 0 : owner.document;
        };
        const noteBuildTarget = (path) => {
            lastBuildMainFile = path;
            documentOwners.clear();
        };
        // A failed Build's issues (issues-proxy.ts): taken down by an edit of a
        // document that reads the failed file, shown again when that file is in
        // front. A document's owner counts only once main has answered for it.
        const knownOwnerOf = (path) => {
            var _a, _b, _c;
            const key = `${(_a = getWorkspaceRootKey()) !== null && _a !== void 0 ? _a : ""}\0${path}`;
            const answered = (_b = documentOwners.get(key)) !== null && _b !== void 0 ? _b : lastDocumentOwners.get(key);
            return answered ? answered.document : (_c = buildOps === null || buildOps === void 0 ? void 0 : buildOps.documentFor(path)) !== null && _c !== void 0 ? _c : null;
        };
        let editsWatched = false;
        const watchEditsForBuildIssues = () => {
            var _a, _b, _c, _d;
            const api = (_b = (_a = appActions.getMonacoApi) === null || _a === void 0 ? void 0 : _a.call(appActions)) === null || _b === void 0 ? void 0 : _b.editor;
            if (editsWatched || !(api === null || api === void 0 ? void 0 : api.onDidCreateModel))
                return;
            editsWatched = true;
            const watch = (model) => {
                var _a;
                (_a = model.onDidChangeContent) === null || _a === void 0 ? void 0 : _a.call(model, (event) => {
                    // (a file loaded into the model is no edit)
                    if (event === null || event === void 0 ? void 0 : event.isFlush)
                        return;
                    const path = getEditorModelPath(model);
                    if (path && /\.tex$/i.test(path))
                        issuesProxy.documentEdited(path, knownOwnerOf(path));
                });
            };
            for (const model of (_d = (_c = api.getModels) === null || _c === void 0 ? void 0 : _c.call(api)) !== null && _d !== void 0 ? _d : [])
                watch(model);
            api.onDidCreateModel(watch);
        };
        // "The last save did not finish": a recovery file the host had to keep for
        // the file (kept-copy-notice.ts). Show in Finder (in File Explorer on
        // Windows) leads to what that save was writing, written out beside the file
        // (project-file-writes.cjs).
        const keptCopyNotices = createKeptCopyNotices({
            activePath: () => { var _a, _b; return (_b = (_a = editorSession === null || editorSession === void 0 ? void 0 : editorSession.getActiveFilePath) === null || _a === void 0 ? void 0 : _a.call(editorSession)) !== null && _b !== void 0 ? _b : null; },
            show: (path, copy) => showEditorNotice(null, keptCopyNoticeText(path, uiText("The last save did not finish.", "前回の保存が完了していません。")), {
                owner: "kept-copy",
                durationMs: 10000,
                action: {
                    label: revealInFileManagerLabel(),
                    run: () => {
                        keptCopyNotices.revealed(copy);
                        postToNative({ type: "revealKeptCopy", path, copy });
                    },
                },
                help: {
                    label: uiText("Help", "ヘルプ"),
                    run: () => { postToNative({ type: "shell:openExternal", url: tex64Url(INTERRUPTED_SAVE_HELP_PATH, getUiLocale()) }, true); },
                },
            }).shown,
        });
        // The file on screen changed (each editor group's tab switch).
        const noteActiveFile = () => {
            var _a;
            watchEditsForBuildIssues();
            const path = (_a = editorSession === null || editorSession === void 0 ? void 0 : editorSession.getActiveFilePath) === null || _a === void 0 ? void 0 : _a.call(editorSession);
            if (path && /\.tex$/i.test(path))
                issuesProxy.documentShown(path, knownOwnerOf(path));
            keptCopyNotices.shown(path);
        };
        // A failed Build: which documents read the file it typeset.
        const noteFailedBuild = (path) => {
            issuesProxy.noteFailedBuild(path);
            const bridge = window.tex64WordCount;
            if (!path || !bridge)
                return;
            void bridge.documentFor(path).then((answer) => {
                if ((answer === null || answer === void 0 ? void 0 : answer.ok) && Array.isArray(answer.including)) {
                    issuesProxy.setFailedBuildReaders(path, answer.including.filter((entry) => typeof entry === "string"));
                }
            }, () => { });
        };
        let blockPreviewActive = false;
        let activeBlockOriginalSnippet = null;
        let activeBlockEditMode = "none";
        let detectedBlockSnapshot = null;
        let pendingBlockApply = null;
        let updateFallback = (message) => { };
        editorSession = initEditorSession(appContext, {
            isLivePaper: path => { var _a; return (_a = codeLivePreview === null || codeLivePreview === void 0 ? void 0 : codeLivePreview.isLivePaper(path)) !== null && _a !== void 0 ? _a : false; },
            getWorkspaceRoot: getWorkspaceRootKey,
            getWorkspaceFiles,
            getRootFilePath,
            postToNative: (payload, silent) => postToNative(payload.type === "openFile" ? { ...payload, expectedWorkspaceRoot: getWorkspaceRootKey() } : payload, silent),
            updateIssues: updateIssuesProxy,
            getRecentIssuesSnapshot: () => issuesProxy.getLastIssueSnapshot(),
            setAutoDetectedUi,
            setBlockPreviewActive: (active) => {
                blockPreviewActive = active;
            },
            updateFallback: (message) => updateFallback(message),
            fileTree: {
                setSelection: (path, kind) => fileTreeUi.setSelection(path, kind),
                clearSelection: () => fileTreeUi.clearSelection(),
                render: () => fileTreeUi.render(),
                loadOpenState: () => fileTreeUi.loadOpenState(),
                setTreeFocus: (value) => fileTreeUi.setTreeFocus(value),
                handleRenameResult: (payload) => fileTreeUi.handleRenameResult(payload),
            },
            outline: {
                render: () => outlineUi.render(),
            },
            editorTabs: {
                render: (group) => editorTabsUi.render(group),
            },
            buildOps: {
                updateSynctexButtonState: () => {
                    buildOps.updateSynctexButtonState();
                    noteActiveFile();
                },
                handleSaveFormatError: (error) => buildOps.handleSaveFormatError(error),
            },
            settings: {
                buildFormatSettingsPayload: settingsUi.buildFormatSettingsPayload,
                updateEnvStatus: (command, available) => settingsUi.updateEnvStatus(command, available),
            },
            search: {
                handleSearchUpdate: (payload) => searchUi.handleSearchUpdate(payload),
                handleRenameResult: (payload) => searchUi.handleRenameResult(payload),
            },
            getMonacoApi: appActions.getMonacoApi,
            onLivePreviewSourceChanged: () => refreshCodeLivePreview(),
            collab: collabFileBridge,
        });
        collabBinding = initCollabBinding({ editorSession, getMonacoApi: appActions.getMonacoApi });
        collabUi = initCollabUi(getWorkspaceRootKey);
        const reportInvalidLivePreviewPath = () => {
            const message = uiText("The PDF edit is outside this workspace.", "PDF編集対象がワークスペース外です。");
            updateIssuesProxy(1, message, "error", [{ severity: "error", message }]);
        };
        requestLiveSource = (payload) => {
            const path = resolveLivePreviewWorkspacePath(payload.file, getWorkspaceRootKey());
            if (!path) {
                reportInvalidLivePreviewPath();
                return;
            }
            editorSession.jumpToFileLine(path, payload.line, "primary", {
                force: true,
                focus: true,
                column: payload.column,
            });
        };
        requestLiveEdit = (payload) => {
            const path = resolveLivePreviewWorkspacePath(payload.file, getWorkspaceRootKey());
            if (!path) {
                reportInvalidLivePreviewPath();
                return;
            }
            const ok = editorSession.applyLivePreviewEdit({ ...payload, path });
            if (!ok) {
                const message = uiText("The source changed. Click the text again to edit it.", "ソースが更新されています。文字をもう一度クリックしてください。");
                updateIssuesProxy(1, message, "error", [{ severity: "error", message }]);
            }
        };
        requestLiveAnchor = (payload, reply) => {
            const root = getWorkspaceRootKey();
            const path = resolveLivePreviewWorkspacePath(payload.file, root);
            const correlation = { sessionId: payload.sessionId, requestId: payload.requestId,
                activationId: payload.activationId, documentEpoch: payload.documentEpoch,
                file: payload.file, sourceRev: payload.sourceRev };
            if (!path) {
                reply({ ...correlation, ok: false });
                return;
            }
            void editorSession.getLivePreviewSourceAnchor({ ...payload, path }).then((anchor) => {
                reply(anchor && root === getWorkspaceRootKey()
                    ? { ...correlation, ...anchor, ok: true }
                    : { ...correlation, ok: false });
            }, () => reply({ ...correlation, ok: false }));
        };
        initProCanvasUi({
            getActiveGroup: editorSession.getActiveGroup,
        });
        const aiModeApi = initAiModeUi({
            openSource: (path, line) => {
                appModeApi.setMode("code");
                editorSession.jumpToFileLine(path, line, "primary", { force: true, focus: true });
            },
            postToNative: (payload, silent) => {
                if (payload.type === "openWorkspace" ||
                    payload.type === "openRecentProject" ||
                    payload.type === "createProject") {
                    return requestWorkspaceChange(payload);
                }
                return postToNative(payload, silent);
            },
            openPlans: (plan) => window.dispatchEvent(new CustomEvent("tex64:open-plans", {
                detail: plan ? { plan } : undefined,
            })),
        });
        // The embedded app receives the same host events as Code, then applies its
        // own narrow allowlist. A second listener leaves the existing dispatcher
        // and Code workspace behavior untouched.
        (_b = (_a = bridgeWindow.tex64Bridge) === null || _a === void 0 ? void 0 : _a.onMessage) === null || _b === void 0 ? void 0 : _b.call(_a, (message) => aiModeApi.deliver(message));
        let quitPreparation = null;
        (_d = (_c = bridgeWindow.tex64Bridge) === null || _c === void 0 ? void 0 : _c.onMessage) === null || _d === void 0 ? void 0 : _d.call(_c, (message) => {
            if (message.type !== "prepareQuit")
                return;
            const payload = message.payload && typeof message.payload === "object"
                ? message.payload
                : {};
            const requestId = typeof payload.requestId === "string" ? payload.requestId : "";
            if (!requestId)
                return;
            if (!quitPreparation) {
                const stopWriters = async () => {
                    var _a, _b, _c;
                    return (_c = (await ((_b = (_a = bridgeWindow.tex64Ai) === null || _a === void 0 ? void 0 : _a.quiesce) === null || _b === void 0 ? void 0 : _b.call(_a)))) !== null && _c !== void 0 ? _c : {
                        ok: false, error: "Native integration is not available.",
                    };
                };
                quitPreparation = prepareRendererForQuit({
                    getCompositionError: () => editorSession.isAnyGroupComposing()
                        ? uiText("Finish text conversion before closing the window.", "文字の変換を確定してからウィンドウを閉じてください。")
                        : null,
                    quiesce: stopWriters,
                    saveDirtyFiles: async () => {
                        await monacoSetup.flushComments();
                        return editorSession.saveDirtyFiles();
                    },
                    getDirtyFileCount: () => editorSession.getDirtyPaths().size + Number(monacoSetup.hasPendingComments()),
                    // Shared documents are written by main, also for files never opened here.
                    drainShared: () => collabSession.drain(),
                    freeze: () => {
                        document.documentElement.dataset.quitPrepared = "true";
                        document.body.inert = true;
                    },
                });
            }
            void quitPreparation.then((result) => {
                if (!result.ok) {
                    const fallback = result.phase === "save"
                        ? uiText("Some files could not be saved. Quit was canceled.", "保存できなかったファイルがあるため、終了を中止しました。")
                        : uiText("The current operation could not be stopped. Quit was canceled.", "実行中の処理を停止できなかったため、終了を中止しました。");
                    const status = editorSession.getSaveStatus();
                    const error = result.error === "Saving failed."
                        ? (status.kind === "error" ? describeSaveFailure(status.message) : fallback)
                        : result.error || fallback;
                    updateIssuesProxy(1, error, "error", [{ severity: "error", message: error }]);
                    if (status.kind !== "error" || !document.querySelector(".editor-notice.is-error")) {
                        showEditorNotice(appContext.dom.buildIssueCount, error, { tone: "error", owner: "quit" });
                    }
                    quitPreparation = null;
                }
                postToNative({
                    type: "prepareQuit:result",
                    requestId,
                    ok: result.ok,
                    error: result.error,
                }, true);
            });
        });
        // The host decides whether this build offers AI mode; without it the
        // switcher stays hidden and the app stays in Code.
        const aiModeEnabled = ((_e = bridgeWindow.tex64Bridge) === null || _e === void 0 ? void 0 : _e.aiModeEnabled) !== false;
        (_f = document.getElementById("mode-switcher")) === null || _f === void 0 ? void 0 : _f.toggleAttribute("hidden", !aiModeEnabled);
        let appModeApi;
        appModeApi = initAppModeUi({
            initialMode: aiModeEnabled ? resolveInitialAppMode(localStorage.getItem(APP_MODE_STORAGE_KEY)) : "code",
            beforeModeChange: (mode, previous) => {
                if (mode === "ai" && !aiModeEnabled)
                    return false;
                if (previous === null)
                    return true;
                return (async () => {
                    var _a;
                    const result = await prepareAppModeTransition({
                        next: mode,
                        previous,
                        saveCode: () => editorSession.saveDirtyFiles(),
                    });
                    if ((result === null || result === void 0 ? void 0 : result.ok) === true)
                        return true;
                    if (result.phase === "save")
                        return false;
                    const message = (_a = result === null || result === void 0 ? void 0 : result.error) !== null && _a !== void 0 ? _a : uiText("The current operation has not stopped yet. Try switching modes again.", "実行中の処理がまだ停止していません。もう一度モードを切り替えてください。");
                    updateIssuesProxy(1, message, "error", [{ severity: "error", message }]);
                    return false;
                })();
            },
            onModeChange: (mode) => {
                codeLivePreview === null || codeLivePreview === void 0 ? void 0 : codeLivePreview.refreshMode();
                if (mode === "ai") {
                    fileTreeUi.cancelDialogs();
                    aiModeApi.activate();
                }
                else
                    aiModeApi.deactivate();
            },
        });
        codeLivePreview = initCodeLivePreview({
            getMonacoApi: appActions.getMonacoApi,
            getCompileEngine: () => {
                var _a;
                return ((_a = getBuildProfiles().find(p => p.id === getBuildProfileId())) === null || _a === void 0 ? void 0 : _a.engine) ||
                    localStorage.getItem("tex64.compileEngine") || "lualatex";
            },
            getActiveGroup: editorSession.getActiveGroup,
            getEditorGroups: editorSession.getEditorGroups,
            getAppMode: () => appModeApi.getMode(),
            getWorkspaceRoot: getWorkspaceRootKey,
            getWorkspaceFiles,
            getRootFile: getRootFilePath,
            getRootSource,
            hasSavedPaper: target => target.workspaceRoot === getWorkspaceRootKey() && getWorkspaceFiles().includes(target.pdfPath),
            showFirstPaper: (target) => {
                if (!(target === null || target === void 0 ? void 0 : target.workspaceRoot) || target.workspaceRoot !== getWorkspaceRootKey())
                    return;
                if (settingsUi.getPdfViewerMode() === "window")
                    return "window";
                editorSession.openFirstPreview(target.pdfPath, getWorkspaceFiles().includes(target.pdfPath));
            },
            showKeptPaper: (target, data) => {
                if (!(target === null || target === void 0 ? void 0 : target.workspaceRoot) || target.workspaceRoot !== getWorkspaceRootKey())
                    return false;
                if (settingsUi.getPdfViewerMode() === "window")
                    return false;
                return editorSession.openKeptPreview(target.pdfPath, data);
            },
            closeFirstPaper: (switchingDocument) => {
                editorSession.cancelPendingFirstPreview();
                const right = editorSession.getEditorGroup("secondary");
                const path = right.viewer.getUnbuiltPdfPath();
                if (!path || right.currentFilePath !== path)
                    return;
                // (a tab the person opened is theirs: it shows its file again)
                const byHand = right.automaticPreviewPath !== path;
                if ((!switchingDocument || byHand) && getWorkspaceFiles().includes(path))
                    editorSession.requestOpenFile(path, "secondary", true);
                else
                    editorSession.closeTab(right, path);
            },
            // (a Jump of the Build's own kind: on the PDF of the document last built,
            // and silent where the line has no place)
            followInBuiltPaper: (path, document, pdfPath) => {
                const right = editorSession.getEditorGroup("secondary");
                if (followsBuiltPaper({
                    windowMode: settingsUi.getPdfViewerMode() === "window", splitOpen: editorSession.getSplitViewEnabled(),
                    paneFile: right.currentFilePath, paneMode: right.viewer.getViewerMode(), pdfPath, lastBuilt: lastBuildMainFile, document,
                }))
                    buildOps === null || buildOps === void 0 ? void 0 : buildOps.requestSynctexForward(path, { fallbackToTop: false, source: "auto-build" });
            },
            getLastBuildTarget: () => lastBuildMainFile,
            getDocumentFor: (path) => documentOwnerOf(path),
            getDocumentsIncluding: (path) => {
                var _a, _b;
                if (buildOps === null || buildOps === void 0 ? void 0 : buildOps.documentFor(path))
                    return [];
                const key = `${(_a = getWorkspaceRootKey()) !== null && _a !== void 0 ? _a : ""}\0${path}`;
                const known = (_b = documentOwners.get(key)) !== null && _b !== void 0 ? _b : lastDocumentOwners.get(key);
                return known ? known.including : null;
            },
            onRuntimeError: (message) => issuesProxy.setLiveRuntimeError("preview-startup", message),
            getDirtyFileSnapshots: (readModelText) => editorSession.getOpenFileSnapshots({
                readModelText,
                maxFiles: Number.POSITIVE_INFINITY,
                maxChars: Number.POSITIVE_INFINITY,
                onlyDirty: true,
            }).snapshots,
        });
        refreshCodeLivePreview = codeLivePreview.refreshSource;
        onFilesTabActive = () => editorSession.updateMiniOutline();
        const mathCaptureHandler = createMathCaptureHandler({
            recognizeMath,
            onInsertMath: (normalized) => {
                blockEditSession === null || blockEditSession === void 0 ? void 0 : blockEditSession.setMode("insert");
                blockInputApi.setActiveBlockType("math");
                blockInputApi.setMathInputValue(normalized);
            },
        });
        const diffModalApi = initDiffModal(appContext, {
            getMonacoApi: appActions.getMonacoApi,
            getActiveFilePath: () => editorSession.getActiveFilePath(),
        });
        initHistoryUi(editorSession, diffModalApi);
        initGitUi(editorSession, diffModalApi);
        const setPendingBlockApply = (payload) => {
            pendingBlockApply = payload;
        };
        const mathCaptureUi = initMathCaptureUi(appContext);
        mathCapture = initMathCapture(appContext, {
            captureUi: mathCaptureUi,
            onCaptureImage: mathCaptureHandler.handleMathCaptureImage,
            updateIssues: updateIssuesProxy,
            getCurrentIssues,
            setStatus: (message) => {
                updateIssuesProxy(1, message, "info", [{ severity: "warning", message }]);
            },
        });
        aiChatUi = initAiChatUi(appContext, {
            openProjectFile: path => editorSession.requestOpenFile(path, editorSession.getActiveEditorGroupKey()),
            prepareEditorForAgent: async () => {
                const root = getWorkspaceRootKey();
                const assertCompositionFinished = () => {
                    if (editorSession.isAnyGroupComposing())
                        throw new Error(uiText("Finish text conversion before sending this edit.", "文字の変換を確定してから編集を依頼してください。"));
                };
                assertCompositionFinished();
                const saved = await editorSession.saveDirtyFiles();
                if (root !== getWorkspaceRootKey())
                    throw new Error(uiText("The project changed.", "プロジェクトが切り替わりました。"));
                const state = editorSession.getSaveStatus();
                if (!saved || state.kind !== "saved")
                    throw new Error(state.kind === "error"
                        ? state.message : uiText("Save your changes and send this edit again.", "原稿を保存してから編集を依頼してください。"));
                assertCompositionFinished();
            },
            postToNative: (payload, silent) => postToNative(payload, silent),
            getActiveFilePath: () => editorSession.getActiveFilePath(),
            getActiveFileSnapshot: () => editorSession.getActiveFileSnapshot(),
            getActiveCursorPosition: () => {
                const path = editorSession.getActiveFilePath();
                if (!path)
                    return null;
                const stored = editorSession.getStoredCursorPosition(path);
                if (!stored)
                    return null;
                return { lineNumber: stored.line, column: stored.column };
            },
            getActiveSelectionSnapshot: () => editorSession.getActiveSelectionSnapshot(),
            getOpenFileSnapshots: (options) => editorSession.getOpenFileSnapshots(options),
            getRecentIssuesSnapshot: () => issuesProxy.getLastIssueSnapshot(),
            getWorkspaceFiles,
            getWorkspaceRoot: getWorkspaceRootKey,
            showDiffModal: diffModalApi.showDiffModal,
            showMultiFileDiff: diffModalApi.showMultiFileDiff,
            setDiffContext: diffModalApi.setDiffContext,
        });
        const blockInputApi = initBlockInputUi(appContext, {
            getActiveBlockContext: () => activeBlockContext,
            getWorkspaceRootKey: appActions.getWorkspaceRootKey,
            onMathFieldSubmit: () => {
                triggerBlockInsert();
            },
            onMathCaptureRequest: () => {
                mathCapture === null || mathCapture === void 0 ? void 0 : mathCapture.openCapture();
            },
        });
        const mathLiveApi = initMathLive(appContext, {
            onMathFieldCreated: blockInputApi.setMathInputElement,
            onAttachMathFieldEvents: blockInputApi.attachMathFieldEvents,
            onMathLiveReady: () => { },
            onEnsureMathLiveReady: () => { },
        });
        blockAutoDetect = initBlockAutoDetection({
            envRegistry,
            getActiveGroup: () => editorSession.getActiveGroup(),
            getActiveBlockContext: () => activeBlockContext,
            setActiveBlockContext: (context) => {
                activeBlockContext = context;
            },
            getActiveBlockEditMode: () => activeBlockEditMode,
            setActiveBlockEditMode: (mode) => {
                activeBlockEditMode = mode;
            },
            setActiveBlockType: blockInputApi.setActiveBlockType,
            setActiveBlockOriginalSnippet: (snippet) => {
                activeBlockOriginalSnippet = snippet;
            },
            setDetectedBlockSnapshot: (snapshot) => {
                detectedBlockSnapshot = snapshot;
            },
            setCurrentBlockDraft: (draft) => {
                currentBlockDraft = draft;
            },
            setAutoDetectedUi,
            setMathInputValue: blockInputApi.setMathInputValue,
        });
        blockEditSession = initBlockEditSession({
            getActiveGroup: () => editorSession.getActiveGroup(),
            autoDetect: blockAutoDetect,
            clearMathInput: () => blockInputApi.setMathInputValue(""),
            setBlockModeUi: detectedBlockUi.setBlockMode,
        });
        detectedBlockUi.onBlockModeToggle((mode) => {
            blockEditSession === null || blockEditSession === void 0 ? void 0 : blockEditSession.setMode(mode);
        });
        blockInsertApi = initBlockInsertFlow(appContext, {
            getBlockDraft: blockInputApi.getBlockDraft,
            getDetectedBlockSnapshot: () => detectedBlockSnapshot,
            getActiveGroup: () => editorSession.getActiveGroup(),
            getMonacoApi: appActions.getMonacoApi,
            updateIssues: updateIssuesProxy,
            updateFallback: (message) => {
                updateFallback(message);
            },
            getEditorAlignEnvEnabled: settingsUi.getEditorAlignEnvEnabled,
            requestFormatCurrentFile: (source) => {
                buildOps.requestFormatCurrentFile(source);
            },
            postToNative: (payload, silent) => postToNative({ ...payload, expectedWorkspaceRoot: getWorkspaceRootKey() }, silent),
            getBlockMode: () => { var _a; return (_a = blockEditSession === null || blockEditSession === void 0 ? void 0 : blockEditSession.getMode()) !== null && _a !== void 0 ? _a : "insert"; },
            resetBlockSession: (options) => resetBlockSession(options),
            getPendingBlockApply: () => pendingBlockApply,
            setPendingBlockApply: (payload) => {
                pendingBlockApply = payload;
            },
            setCurrentBlockDraft: (draft) => {
                currentBlockDraft = draft;
            },
            getBlockPreviewActive: () => blockPreviewActive,
            setBlockPreviewActive: (active) => {
                blockPreviewActive = active;
            },
            showDiffModal: diffModalApi.showDiffModal,
            refreshDetectedBlock: (position, options) => {
                blockAutoDetect === null || blockAutoDetect === void 0 ? void 0 : blockAutoDetect.syncDetectedBlockAtPosition(position, options);
            },
        });
        triggerBlockInsert = blockInsertApi.triggerInsert;
        const searchUi = initSearchUi(appContext, {
            getWorkspaceRootKey: appActions.getWorkspaceRootKey,
            getSearchDrafts: () => editorSession.getOpenFileSnapshots({ onlyDirty: true, maxFiles: 0, maxChars: 0 })
                .snapshots.map(({ path, content }) => ({ path, content })),
            postToNative: (message) => {
                postToNative(message);
            },
            openAiPanel: () => {
                openAxiomPanel();
            },
            buildRenameContext: () => {
                const context = {};
                const activeSnapshot = editorSession.getActiveFileSnapshot();
                if (activeSnapshot) {
                    context.activeFilePath = activeSnapshot.path;
                    context.activeFileContent = activeSnapshot.content;
                    context.activeFileIsDirty = activeSnapshot.isDirty;
                    context.activeFileContentTruncated = false;
                    context.activeFileContentLength = activeSnapshot.content.length;
                }
                const openSnapshots = editorSession.getOpenFileSnapshots({
                    maxFiles: 0,
                    maxChars: 0,
                    onlyDirty: true,
                    excludePath: activeSnapshot === null || activeSnapshot === void 0 ? void 0 : activeSnapshot.path,
                });
                if (openSnapshots) {
                    const dirtySnapshots = openSnapshots.snapshots.filter((snapshot) => snapshot.isDirty);
                    if (dirtySnapshots.length > 0) {
                        context.openFiles = openSnapshots.files;
                        context.openFileSnapshots = dirtySnapshots;
                    }
                }
                return context;
            },
            openSearchResult: (result) => {
                editorSession.jumpToFileLine(result.path, result.line, editorSession.getActiveEditorGroupKey(), {
                    column: result.column,
                });
            },
        });
        resetBlockSession = (options) => {
            var _a;
            blockPreviewActive = false;
            activeBlockOriginalSnippet = null;
            activeBlockContext = null;
            activeBlockEditMode = "none";
            detectedBlockSnapshot = null;
            pendingBlockApply = null;
            currentBlockDraft = null;
            const applyMode = (_a = options === null || options === void 0 ? void 0 : options.applyMode) !== null && _a !== void 0 ? _a : "new";
            if (applyMode === "new") {
                blockInputApi.setMathInputValue("");
            }
            if (applyMode === "detected") {
                blockEditSession === null || blockEditSession === void 0 ? void 0 : blockEditSession.refreshDetectedBlock();
            }
            else {
                blockEditSession === null || blockEditSession === void 0 ? void 0 : blockEditSession.exitEditMode();
            }
        };
        const handleLauncherStatus = (payload) => {
            var _a;
            launcherUi.setStatus({
                isBusy: typeof payload.isBusy === "boolean" ? payload.isBusy : undefined,
                message: (_a = payload.message) !== null && _a !== void 0 ? _a : null,
            });
        };
        const sidebarUi = initSidebarVisibility(appContext, {
            contextMenu,
            getActiveTab: tabController.getActiveTab,
            setActiveTab,
            normalizeTabKey: tabController.normalizeTabKey,
        });
        const terminalUi = initTerminalUi(appContext);
        const bottomPanelUi = initBottomPanelUi(appContext, {
            onTerminalShow: () => terminalUi.show(),
            onTerminalHide: () => terminalUi.hide(),
            onTerminalRestart: () => terminalUi.restart(),
            onTerminalCreate: () => terminalUi.create(),
            onTerminalSplit: () => terminalUi.split(),
        });
        openIntegratedTerminal = (directory) => {
            terminalUi.create(directory);
            bottomPanelUi.openTerminal();
        };
        // In-app billing: the Plans modal opens on the "tex64:open-plans" event fired
        // by the AI upsell CTAs and the Settings > Account entry; it reads/refreshes
        // plan + usage state through the AI chat UI.
        billingUi = initBillingUi(appContext, {
            getCurrentPlan: () => { var _a; return (_a = aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.getCurrentPlan()) !== null && _a !== void 0 ? _a : "free"; },
            onPlanRefresh: () => aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.refreshPlan(),
            getUsageSnapshot: () => { var _a; return (_a = aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.getUsageSnapshot()) !== null && _a !== void 0 ? _a : null; },
            refreshUsage: () => aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.refreshUsage(),
            startSignIn: () => {
                postToNative({ type: "auth:google:start" });
            },
        });
        // Keep the account page underneath so dismissing Plans returns focus to its opener.
        (_g = document.getElementById("settings-plan-open")) === null || _g === void 0 ? void 0 : _g.addEventListener("click", () => {
            window.dispatchEvent(new CustomEvent("tex64:open-plans"));
        });
        window.addEventListener("focus", () => aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.refreshPlan(false));
        editorTabsUi = initEditorTabsUi(appContext, {
            getGroups: () => editorSession.getEditorGroups(),
            getGroup: editorSession.getEditorGroup,
            getTreeDragPayload: fileTreeUi.getDragPayload,
            isActiveGroup: editorSession.isActiveGroup,
            setActiveGroup: editorSession.setActiveGroup,
            requestOpenFile: editorSession.requestOpenFile,
            closeTab: editorSession.closeTab,
            addOpenTab: editorSession.addOpenTab,
            scheduleAfterComposition: editorSession.scheduleAfterComposition,
            getDirtyPaths: () => editorSession.getDirtyPaths(),
            setEditorEmptyState: editorSession.setEditorGroupEmptyState,
            updateSynctexButtonState: () => {
                buildOps.updateSynctexButtonState();
                noteActiveFile();
            },
            getSplitViewEnabled: () => editorSession.getSplitViewEnabled(),
            setSplitViewEnabled: editorSession.setSplitViewEnabled,
        });
        buildOps = initBuildOpsUi(appContext, {
            getActiveGroup: editorSession.getActiveGroup,
            getActiveFilePath: () => editorSession.getActiveFilePath(),
            getWorkspaceFiles,
            getRootFilePath,
            getLastBuildMainFile: () => lastBuildMainFile,
            getWorkspaceRootKey,
            getBuildTargetChoices: (path, remembered) => {
                const bridge = window.tex64WordCount;
                return (bridge === null || bridge === void 0 ? void 0 : bridge.buildTargetChoices) ? bridge.buildTargetChoices(path, remembered) : Promise.resolve(null);
            },
            getStoredCursorPosition: (path) => editorSession.getStoredCursorPosition(path),
            cacheCurrentBuffer: editorSession.cacheCurrentBuffer,
            captureFormatTarget: editorSession.captureFormatTarget,
            saveDirtyFiles: () => editorSession.saveDirtyFiles(),
            postToNative: (payload, silent) => postToNative(payload, silent),
            updateIssues: updateIssuesProxy,
            setPendingBuildIssuesFocus: (value) => setPendingBuildIssuesFocus(value),
            getEditorGroups: () => editorSession.getEditorGroups(),
            requestOpenFile: editorSession.requestOpenFile,
            openPaper: editorSession.openPaper,
            getSplitViewEnabled: () => editorSession.getSplitViewEnabled(),
            setSplitViewEnabled: (enabled) => editorSession.setSplitViewEnabled(enabled),
            contextMenu,
            settings: {
                getPdfViewerMode: settingsUi.getPdfViewerMode,
                getAutoSynctexOnBuildEnabled: settingsUi.getAutoSynctexOnBuildEnabled,
                buildFormatSettingsPayload: settingsUi.buildFormatSettingsPayload,
                getRuntimeStatusSummary: settingsUi.getRuntimeStatusSummary,
                checkEnvironmentStatus: settingsUi.checkEnvironmentStatus,
            },
        });
        rootSelectorUi = initRootSelectorUi(appContext, {
            getWorkspaceRootKey,
            getWorkspaceFiles,
            getRootFilePath,
            getRootSource,
            postToNative: (payload, silent) => postToNative(payload, silent),
            updateIssues: updateIssuesProxy,
        });
        resizerUi = initSidebarResizer(appContext, {
            collapseSidebar: () => {
                if (bottomPanelUi.isSidebarVisible()) {
                    bottomPanelUi.toggleSidebar();
                }
            },
            layoutEditors: () => {
                editorSession.forEachEditorGroup((group) => {
                    var _a;
                    const editor = group.editor;
                    (_a = editor === null || editor === void 0 ? void 0 : editor.layout) === null || _a === void 0 ? void 0 : _a.call(editor);
                });
            },
            setEditorsAutomaticLayout: (enabled) => {
                editorSession.forEachEditorGroup((group) => {
                    var _a;
                    const editor = group.editor;
                    (_a = editor === null || editor === void 0 ? void 0 : editor.updateOptions) === null || _a === void 0 ? void 0 : _a.call(editor, { automaticLayout: enabled });
                });
            },
        });
        outlineUi = initOutlineUi(appContext, {
            getWorkspaceFiles,
            getActiveFilePath: () => editorSession.getActiveFilePath(),
            getWorkspaceRootKey,
            getIndexLabels,
            getIndexCitations,
            getIndexSections,
            getIndexTodos,
            onJumpToLocation: editorSession.jumpToLocation,
            onJumpToSection: (entry) => {
                editorSession.jumpToFileLine(entry.path, entry.line, editorSession.getActiveEditorGroupKey(), {
                    focus: false,
                });
            },
        });
        issuesUi = initIssuesUi(appContext, {
            parseIssueDetail: editorSession.parseIssueDetail,
            onFocusIssue: (issue) => {
                editorSession.focusIssue(issue);
            },
            onOpenRuntimeSettings: () => {
                setActiveTab("settings");
                settingsUi.openSettingsPage("build");
            },
        });
        workspaceController = initWorkspaceController(appContext, {
            setWorkspaceRootKey: appActions.setWorkspaceRootKey,
            getActiveTab: tabController.getActiveTab,
            setActiveTab,
            issuesUi,
            editorSession: {
                clearIssueHighlight: editorSession.clearIssueHighlight,
                syncIssueMarkers: editorSession.syncIssueMarkers,
                syncWorkspaceFiles: editorSession.syncWorkspaceFiles,
                requestInitialOpen: editorSession.requestInitialOpen,
                saveDirtyFiles: editorSession.saveDirtyFiles,
            },
            outlineUi,
            buildOps,
            settingsUi,
            launcherUi,
            searchUi,
            diffModal: {
                getDiffContext: diffModalApi.getDiffContext,
                closeDiffModal: diffModalApi.closeDiffModal,
                setDiffContext: diffModalApi.setDiffContext,
            },
            envRegistry,
            rootSelectorUi,
            resetBuildFeedback: () => {
                buildOps.handleBuildLog(null);
                buildOps.setBuildState("idle");
                issuesProxy.resetWorkspace();
            },
            setLastBuildMainFile: (path) => noteBuildTarget(path),
        });
        updateIssues = workspaceController.updateIssues;
        setPendingBuildIssuesFocus = workspaceController.setPendingBuildIssuesFocus;
        // The count beside Build is the way to the Problems panel (no rail icon).
        (_h = appContext.dom.buildIssueCount) === null || _h === void 0 ? void 0 : _h.addEventListener("click", () => {
            if (!bottomPanelUi.isSidebarVisible())
                bottomPanelUi.toggleSidebar();
            setActiveTab("issues");
        });
        const storedActiveTab = (() => {
            var _a;
            try {
                return (_a = localStorage.getItem("tex64.activeTab")) !== null && _a !== void 0 ? _a : undefined;
            }
            catch {
                return undefined;
            }
        })();
        const storedTab = tabController.normalizeTabKey(storedActiveTab !== null && storedActiveTab !== void 0 ? storedActiveTab : (_j = tabs.find((tab) => tab.classList.contains("is-active"))) === null || _j === void 0 ? void 0 : _j.dataset.tab);
        // Settings covers the whole editor. Restore a work panel on launch.
        const initialTab = storedTab === "project" || storedTab === "settings" ? "files" : storedTab;
        setActiveTab(initialTab);
        sidebarUi.loadVisibility();
        sidebarUi.applyVisibility();
        workspaceController.syncWorkspaceLabel();
        editorSession.updateBreadcrumbs();
        fileTreeUi.render();
        outlineUi.render();
        blockInputApi.setActiveBlockType(blockInputApi.getActiveBlockType());
        editorTabsUi.setupInteractions();
        try {
            mathLiveApi.setupMathField();
        }
        catch (e) {
            console.error("setupMathField error:", e);
            updateIssuesProxy(1, uiText(`Failed to initialize formula editor: ${e.message}`, "Failed to initialize formula editor: " + e.message), "error", []);
        }
        try {
            resizerUi.setup();
        }
        catch (e) {
            console.error("setupResizer error:", e);
            // リサイズ機能のIssuesは致命的ではないので通知しないか、infoレベルで
        }
        try {
            blockInputApi.attachMathInputListener();
        }
        catch (e) {
            console.error("attachMathInputListener error:", e);
            // updateIssues(1, "Formula input listener error: " + e.message, "error", []);
        }
        searchUi.render();
        rootSelectorUi.render();
        buildOps.updateSynctexButtonState();
        settingsUi.loadStartupSettings();
        updateIssuesProxy(0, uiText("Build results are summarized here.", "The build results are summarized here."), "info", []);
        if (!workspaceController.getWorkspaceRootKey()) {
            launcherUi.setVisible(true);
            launcherUi.setStatus({ isBusy: false, message: null });
        }
        postToNative({ type: "ready" }, true);
        // Keep the main process in sync with the in-app language so native surfaces
        // (permission dialogs, menu, notifications) match the UI, not the OS locale.
        postToNative({ type: "uiLocale", locale: getUiLocale() });
        onUiLocaleChange((locale) => {
            postToNative({ type: "uiLocale", locale });
            issuesUi.render(getCurrentIssues());
        });
        const uiEvents = initUiEvents(appContext, {
            setActiveTab,
            normalizeTabKey: tabController.normalizeTabKey,
            getCurrentIssues,
            fileTree: {
                setTreeFocus: (value) => fileTreeUi.setTreeFocus(value),
            },
            diffModal: {
                getDiffContext: diffModalApi.getDiffContext,
                closeDiffModal: diffModalApi.closeDiffModal,
            },
            aiOps: aiChatUi,
            blockInsert: blockInsertApi,
            buildOps: {
                setupActionButtons: () => buildOps.setupActionButtons(),
            },
            rootSelectorUi: {
                setupActions: () => rootSelectorUi.setupActions(),
            },
            saveCurrentFile: () => editorSession.saveCurrentFile(),
        });
        uiEvents.setup();
        setupSaveStatusUi({
            button: appContext.dom.saveButton,
            getStatus: () => editorSession.getSaveStatus(),
            saveDirtyFiles: () => editorSession.saveDirtyFiles(),
            setDocumentEdited: (edited) => postToNative({ type: "window:documentEdited", edited }, false),
        });
        window.addEventListener("beforeunload", () => {
            // Native Quit uses the acknowledged prepareQuit batch above. Keep this as
            // a best-effort fallback for an isolated renderer reload/window close.
            if (editorSession.getDirtyPaths().size > 0) {
                editorSession.saveDirtyFiles().catch(() => { });
            }
        });
        document.addEventListener("click", (event) => {
            var _a, _b, _c, _d, _e;
            const target = event.target;
            if (!(target instanceof HTMLElement)) {
                return;
            }
            const actionable = target.closest("[data-tex64-href], a[href]");
            const href = (_b = (_a = actionable === null || actionable === void 0 ? void 0 : actionable.getAttribute("data-tex64-href")) !== null && _a !== void 0 ? _a : actionable === null || actionable === void 0 ? void 0 : actionable.getAttribute("href")) !== null && _b !== void 0 ? _b : "";
            if (!href.startsWith("tex64://")) {
                return;
            }
            let url = null;
            try {
                url = new URL(href);
            }
            catch {
                url = null;
            }
            if (!url) {
                return;
            }
            const action = url.hostname || url.pathname.replace(/^\/+/, "");
            if (action !== "view-on-pdf" && action !== "open-source") {
                return;
            }
            const path = (_c = url.searchParams.get("path")) !== null && _c !== void 0 ? _c : "";
            const line = Number.parseInt((_d = url.searchParams.get("line")) !== null && _d !== void 0 ? _d : "", 10);
            const column = Number.parseInt((_e = url.searchParams.get("column")) !== null && _e !== void 0 ? _e : "1", 10);
            if (!path || !Number.isFinite(line) || line < 1) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            if (action === "open-source") {
                const groupKey = editorSession.getActiveEditorGroupKey();
                editorSession.jumpToFileLine(path, line, groupKey, {
                    force: true,
                    focus: true,
                    column: Number.isFinite(column) && column > 0 ? column : 1,
                });
                return;
            }
            postToNative({
                type: "synctex:forward",
                path,
                line,
                column: Number.isFinite(column) && column > 0 ? column : 1,
                fallbackToTop: true,
                pdfViewerMode: settingsUi.getPdfViewerMode(),
            }, false);
        });
        const fallbackPrimary = document.getElementById("editor-fallback");
        const fallbackSecondary = editorFallbackSecondary;
        updateFallback = (message) => {
            [fallbackPrimary, fallbackSecondary].forEach((fallback) => {
                if (!fallback) {
                    return;
                }
                const body = fallback.querySelector("p");
                if (body) {
                    body.textContent = message;
                }
            });
        };
        initBridgeHandlers({
            onPdfWindowIssue: message => issuesProxy.setLiveRuntimeError("pdf-window", message),
            onBlockHistorySaveError: (invalid) => {
                const message = invalid
                    ? uiText("The formula was applied. Its insertion history could not be read. Check .tex64/blocks.json.", "数式を原稿に反映しました。履歴ファイル（.tex64/blocks.json）の形式を確認してください。")
                    : uiText("The formula was applied. Its insertion history could not be saved.", "数式を原稿に反映しました。挿入履歴を保存できませんでした。");
                showEditorNotice(appContext.dom.blockInsertButton, message, { tone: "error", owner: "block-history" });
            },
            bridgeWindow,
            postToNative: (payload, silent) => postToNative(payload, silent),
            onKeptCopies: (path, copies) => keptCopyNotices.opened(path, copies),
            updateIssues: updateIssuesProxy,
            handleWorkspaceUpdate: (payload) => {
                // The chat list belongs to the workspace root: it is fetched when the
                // root changes, not on every file-tree refresh (writes during a turn
                // produce many of those). Everything else about a chat arrives as
                // events while it happens.
                const rootChanged = (aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.handleWorkspaceChanged(payload.rootPath)) === true;
                if (getWorkspaceRootKey() !== payload.rootPath)
                    fileTreeUi.resetWorkspace();
                workspaceController.handleWorkspaceUpdate(payload);
                terminalUi.setWorkspace(payload.rootPath);
                if (rootChanged)
                    postToNative({ type: "agent:state:get" }, true);
                // A voice edit belongs to the project it started in.
                if (rootChanged)
                    voiceEdit.cancel();
            },
            handleIndexUpdate: workspaceController.handleIndexUpdate,
            handleLauncherStatus,
            handleRecentProjects: (projects) => launcherUi.updateRecentProjects(projects),
            app: {
                handleCommand: (command) => {
                    var _a, _b, _c, _d, _e;
                    if (command === "math:capture") {
                        appModeApi.setMode("code");
                        if (!bottomPanelUi.isSidebarVisible())
                            bottomPanelUi.toggleSidebar();
                        setActiveTab("blocks");
                        void (mathCapture === null || mathCapture === void 0 ? void 0 : mathCapture.openCapture());
                        return;
                    }
                    if (command === "snippets:open") {
                        // The paper has no source cursor. A hidden Code tab may belong to
                        // another file, so expose only the library while the paper is open.
                        openSnippets(appModeApi.getMode() === "ai" ? null : undefined);
                        return;
                    }
                    if (command === "file:new") {
                        setActiveTab("files");
                        fileTreeUi.requestCreate("file");
                        return;
                    }
                    if (command === "project:new") {
                        requestWorkspaceChange({ type: "createProject", locale: getUiLocale() });
                        return;
                    }
                    if (command === "project:open") {
                        requestWorkspaceChange({ type: "openWorkspace", locale: getUiLocale() });
                        return;
                    }
                    if (command === "prism:import") {
                        prismImportUi.start();
                        return;
                    }
                    if (command === "file:save" || command === "edit:find") {
                        if (appModeApi.getMode() === "ai") {
                            aiModeApi.deliver({ type: "paper:command", payload: { command: command === "file:save" ? "save" : "find" } });
                        }
                        else if (command === "file:save") {
                            editorSession.saveCurrentFile();
                        }
                        else {
                            // Find goes to the PDF when that is what has focus (or what the
                            // active group shows); the menu shortcut would otherwise always
                            // open the source editor's find widget.
                            const activeGroup = editorSession.getActiveGroup();
                            const pdfGroup = (_a = editorSession.getEditorGroups().find((group) => group.viewer.hasPdfFocus())) !== null && _a !== void 0 ? _a : ((activeGroup === null || activeGroup === void 0 ? void 0 : activeGroup.viewer.getViewerMode()) === "pdf" ? activeGroup : null);
                            if (pdfGroup === null || pdfGroup === void 0 ? void 0 : pdfGroup.viewer.openPdfFind())
                                return;
                            const editor = activeGroup === null || activeGroup === void 0 ? void 0 : activeGroup.editor;
                            (_c = (_b = editor === null || editor === void 0 ? void 0 : editor.getAction) === null || _b === void 0 ? void 0 : _b.call(editor, "actions.find")) === null || _c === void 0 ? void 0 : _c.run();
                        }
                        return;
                    }
                    if (command === "settings:open") {
                        setActiveTab("settings");
                        settingsCloseButton === null || settingsCloseButton === void 0 ? void 0 : settingsCloseButton.focus();
                        return;
                    }
                    if (command === "collab:open") {
                        void (collabUi === null || collabUi === void 0 ? void 0 : collabUi.openDialog());
                        return;
                    }
                    if (command === "wordcount:open") {
                        void wordCountUi.open();
                        return;
                    }
                    if (command === "edit:undo" || command === "edit:redo") {
                        // The menu sends these only during a session (app-menu.cjs): a bound
                        // Monaco model undoes its own edits through the shared undo manager;
                        // anything else keeps the native behaviour.
                        const active = document.activeElement;
                        const editorGroup = editorSession.getEditorGroups().find((group) => {
                            var _a, _b;
                            const node = (_b = (_a = group.editor) === null || _a === void 0 ? void 0 : _a.getDomNode) === null || _b === void 0 ? void 0 : _b.call(_a);
                            return Boolean(node && active && node.contains(active));
                        });
                        if (editorGroup === null || editorGroup === void 0 ? void 0 : editorGroup.editor) {
                            const handled = command === "edit:undo" ? collabBinding === null || collabBinding === void 0 ? void 0 : collabBinding.undo(editorGroup.editor) : collabBinding === null || collabBinding === void 0 ? void 0 : collabBinding.redo(editorGroup.editor);
                            if (!handled)
                                (_e = (_d = editorGroup.editor).trigger) === null || _e === void 0 ? void 0 : _e.call(_d, "menu", command === "edit:undo" ? "undo" : "redo", null);
                            return;
                        }
                        document.execCommand(command === "edit:undo" ? "undo" : "redo");
                        return;
                    }
                },
            },
            billing: {
                handleCheckoutClosed: (payload) => billingUi === null || billingUi === void 0 ? void 0 : billingUi.handleCheckoutClosed(payload),
            },
            livePreview: {
                source: (payload) => requestLiveSource(payload),
                edit: (payload) => requestLiveEdit(payload),
                anchor: (payload, reply) => requestLiveAnchor(payload, reply),
            },
            search: {
                handleSearchUpdate: (payload) => searchUi.handleSearchUpdate(payload),
                handleRenameResult: (payload) => searchUi.handleRenameResult(payload),
            },
            build: {
                handleBuildPreviewState: (payload) => buildOps.handleBuildPreviewState(payload),
                setBuildState: (state, message) => buildOps.setBuildState(state, message),
                setBuildTarget: (path) => {
                    noteBuildTarget(path);
                    issuesProxy.noteBuilt(path);
                },
                noteFailedBuild: (path) => noteFailedBuild(path),
                chooseBuildTarget: (payload) => buildOps.chooseBuildTarget(payload),
                handleFormatResult: (payload) => buildOps.handleFormatResult(payload),
                handleBuildLog: (log) => buildOps.handleBuildLog(log),
                handleSynctexForwardResult: (payload) => buildOps.handleSynctexForwardResult(payload),
                handleSynctexReverseResult: (payload) => {
                    var _a;
                    if ((payload === null || payload === void 0 ? void 0 : payload.ok) && payload.path && typeof payload.line === "number") {
                        editorSession.jumpToFileLine(payload.path, payload.line, "primary", {
                            focus: true,
                            className: "synctex-reverse-highlight",
                        });
                        return;
                    }
                    const errorMessage = (_a = payload === null || payload === void 0 ? void 0 : payload.error) !== null && _a !== void 0 ? _a : uiText("SyncTeX failed.", "SyncTeXで位置を特定できませんでした。");
                    const lower = errorMessage.toLowerCase();
                    const hasMissing = errorMessage.includes("not found") || lower.includes("not found");
                    const issue = { severity: "error", message: errorMessage };
                    if (hasMissing && lower.includes("synctex")) {
                        issue.action = "open-runtime";
                    }
                    updateIssuesProxy(1, errorMessage, "error", [issue]);
                },
            },
            settings: {
                updateEnvStatus: (command, available) => settingsUi.updateEnvStatus(command, available),
                handleEnvDetectResult: (payload) => settingsUi.handleEnvDetectResult(payload),
                handleEnvInstallStart: (payload) => settingsUi.handleEnvInstallStart(payload),
                // Without this the install progress bar never moves: the events arrive on
                // the bridge and land on an undefined handler.
                handleEnvInstallProgress: (payload) => settingsUi.handleEnvInstallProgress(payload),
                handleEnvInstallResult: (payload) => settingsUi.handleEnvInstallResult(payload),
                getSettingsSnapshot: () => settingsUi.getSettingsSnapshot(),
                applySettingsPatch: (patch) => settingsUi.applySettingsPatch(patch),
            },
            agent: {
                handleSettings: (settings) => aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.handleSettings(settings),
                handleState: (state) => aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.handleState(state),
                handleStatus: (state, message, conversationId) => aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.handleStatus(state, message, conversationId),
                handleMessage: (text, conversationId, extras) => aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.handleMessage(text, conversationId, extras),
                handleTitle: (payload) => aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.handleTitle(payload),
                handleMessageReset: (payload) => aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.handleMessageReset(payload),
                askFromPdf: (payload) => {
                    openAxiomPanel();
                    aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.askFromPdf(withResolvedPdfSource(payload));
                },
                handlePdfReverseResult: (payload) => aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.handlePdfReverseResult(payload),
                handleFeedbackResult: (payload) => aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.handleFeedbackResult(payload),
                handleBranchResult: (payload) => aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.handleBranchResult(payload),
                handleProposalScope: (payload) => aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.handleProposalScope(payload),
                handleTranscribeResult: (payload) => {
                    // The editor's voice edit and the composer microphone share the
                    // host's transcription; the request id says whose clip it was.
                    if (voiceEdit.ownsRequest(payload === null || payload === void 0 ? void 0 : payload.requestId))
                        voiceEdit.handleTranscribeResult(payload);
                    else
                        aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.handleTranscribeResult(payload);
                },
                handleSteerResult: (payload) => aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.handleSteerResult(payload),
                handleDocumentMap: (payload) => aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.handleDocumentMap(payload),
                handleMessageDelta: (text, conversationId) => aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.handleMessageDelta(text, conversationId),
                handleTool: (payload) => aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.handleTool(payload),
                handleProposal: (proposal) => aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.handleProposal(proposal),
                handleApplyResult: (payload) => aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.handleApplyResult(payload),
                handleUndoResult: (payload) => aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.handleUndoResult(payload),
                handleScratchpad: (payload) => aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.handleScratchpad(payload),
                handleThought: (payload) => aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.handleThought(payload),
                handleError: (message, conversationId) => aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.handleError(message, conversationId),
                handleRequestRejected: (payload) => aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.handleRequestRejected(payload),
            },
            api: {
                handleUsage: () => { },
            },
            platform: {
                handleAuth: (payload) => {
                    aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.handlePlatformAuth(payload);
                    settingsUi.handlePlatformAuth(payload);
                },
                handleAiAccess: (payload) => {
                    aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.handlePlatformAiAccess(payload);
                    settingsUi.handlePlatformAiAccess(payload);
                    billingUi === null || billingUi === void 0 ? void 0 : billingUi.handlePlanUpdated();
                },
                handleUsage: (payload) => {
                    aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.handlePlatformUsage(payload);
                    settingsUi.handlePlatformUsage(payload);
                    billingUi === null || billingUi === void 0 ? void 0 : billingUi.handleUsageUpdated();
                },
                handleUpdate: (payload) => {
                    settingsUi.handlePlatformUpdate(payload);
                },
                handleUpdateStatus: (payload) => settingsUi.handlePlatformUpdateStatus(payload),
                handleFeedback: (payload) => settingsUi.handlePlatformFeedback(payload),
                handleAnnouncements: (payload) => announcementsUi.handleAnnouncements(payload),
            },
            filePreview: {
                handlePreviewResult: (payload) => filePreviewBroker.handlePreviewResult(payload),
                setWorkspaceScope: (scope) => filePreviewBroker.setWorkspaceScope(scope),
            },
            fileExcerpt: {
                handleExcerptResult: (payload) => fileExcerptBroker.handleExcerptResult(payload),
                setWorkspaceScope: (scope) => fileExcerptBroker.setWorkspaceScope(scope),
            },
            editorSession: {
                handleOpenFileResult: (payload) => editorSession.handleOpenFileResult(payload),
                handleSaveResult: (payload) => {
                    editorSession.handleSaveResult(payload);
                    if (payload.ok)
                        codeLivePreview === null || codeLivePreview === void 0 ? void 0 : codeLivePreview.sourceSaved(payload.path);
                },
                handleRenameResult: (payload) => editorSession.handleRenameResult(payload),
                applyContentToOpenFile: (path, content, options) => editorSession.applyContentToOpenFile(path, content, options),
                handleExternalFileChange: editorSession.handleExternalFileChange,
            },
        });
        postToNative({ type: "agent:settings:get" }, true);
        postToNative({ type: "agent:state:get" }, true);
        postToNative({ type: "announcements:check" }, true);
        const voiceEdit = createVoiceEditController({
            getWorkspaceRootKey,
            postToNative: (payload, silent) => postToNative(payload, silent),
            holdSelection: (selection) => aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.holdVoiceSelection(selection),
            sendInstruction: (text) => {
                openAxiomPanel();
                aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.sendVoiceInstruction(text);
            },
        });
        const monacoSetup = initMonacoSetup(appContext, {
            saveActiveFile: () => { void editorSession.saveCurrentFile(); },
            editorSession,
            fileTree: {
                setTreeFocus: (focus) => fileTreeUi.setTreeFocus(focus),
            },
            updateFallback,
            setMonacoApi: (api) => appActions.setMonacoApi(api),
            getIndexLabels,
            getIndexCitations,
            getWorkspaceFiles,
            getRootFilePath,
            getWorkspaceRoot: getWorkspaceRootKey,
            onCursorPositionChange: handleCursorPositionChange,
            onCursorSelectionChange: handleCursorPositionChange,
            voiceEdit,
            openAiWithSelection: () => {
                openAxiomPanel();
                // The selection chip in the composer reflects what was selected.
                aiChatUi === null || aiChatUi === void 0 ? void 0 : aiChatUi.refreshContextBar();
                const input = document.getElementById("ai-input");
                if (input instanceof HTMLTextAreaElement) {
                    input.focus();
                }
            },
            getEditorWordWrapEnabled: () => settingsUi.getEditorWordWrapEnabled(),
            collab: {
                isBound: (path) => collabFileBridge.isBound(path),
                undo: (editor) => Boolean(collabBinding === null || collabBinding === void 0 ? void 0 : collabBinding.undo(editor)),
                redo: (editor) => Boolean(collabBinding === null || collabBinding === void 0 ? void 0 : collabBinding.redo(editor)),
                comments: {
                    sessionDoc: () => { var _a; return (_a = collabBinding === null || collabBinding === void 0 ? void 0 : collabBinding.sessionDoc()) !== null && _a !== void 0 ? _a : null; },
                    sessionText: (path) => { var _a; return (_a = collabBinding === null || collabBinding === void 0 ? void 0 : collabBinding.sessionText(path)) !== null && _a !== void 0 ? _a : null; },
                    getVendor: () => { var _a; return (_a = collabBinding === null || collabBinding === void 0 ? void 0 : collabBinding.getVendor()) !== null && _a !== void 0 ? _a : null; },
                    onSessionDoc: (listener) => { var _a; return (_a = collabBinding === null || collabBinding === void 0 ? void 0 : collabBinding.onSessionDoc(listener)) !== null && _a !== void 0 ? _a : (() => { }); },
                },
            },
            requestFilePreview: (path) => filePreviewBroker.requestPreview(path),
            requestFileExcerpt: (path, line, options) => fileExcerptBroker.requestExcerpt(path, line, options),
        });
        updateEditorWordWrap = monacoSetup.setWordWrapEnabled;
        updateEditorWordWrap(settingsUi.getEditorWordWrapEnabled());
        if (pendingEditorWordWrapEnabled !== null) {
            updateEditorWordWrap(pendingEditorWordWrapEnabled);
        }
    });
};
