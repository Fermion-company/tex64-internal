import { updatePdfSourceState } from "./viewer.js";
import { uiText } from "./i18n.js";
import { parseLiveAnchorRequest, parseLiveEditRequest, parseLiveSourceRequest } from "./viewer.js";
const AI_MODE_CONVERSATION_PREFIX = "tex64-ai-mode:";
const isAiModeAgentPayload = (payload) => {
    if (!payload || typeof payload !== "object")
        return false;
    const body = payload;
    const directId = body.conversationId;
    if (typeof directId === "string" &&
        directId.startsWith(AI_MODE_CONVERSATION_PREFIX)) {
        return true;
    }
    const proposal = body.proposal;
    return Boolean(proposal &&
        typeof proposal === "object" &&
        typeof proposal.conversationId === "string" &&
        proposal.conversationId.startsWith(AI_MODE_CONVERSATION_PREFIX));
};
export const initBridgeHandlers = (deps) => {
    var _a;
    const { bridgeWindow } = deps;
    let externalWorkspaceRoot = null;
    let externalWorkspaceGeneration;
    let buildSourceWarning = null;
    bridgeWindow.tex64SetBuildState = (payload) => {
        var _a, _b, _c, _d, _e, _f, _g, _h, _j;
        updatePdfSourceState(payload.pdfSourceState);
        if (payload.state === "building")
            buildSourceWarning = null;
        const detail = {
            state: payload.state,
            message: payload.message,
            pdfPath: payload.pdfPath,
            targetFile: payload.targetFile,
            workspaceRoot: (_a = payload.workspaceRoot) !== null && _a !== void 0 ? _a : (_b = payload.pdfSourceState) === null || _b === void 0 ? void 0 : _b.rootPath,
            previousPdf: payload.previousPdf === true,
            sourceChanged: false,
        };
        (_d = (_c = deps.build).handleBuildPreviewState) === null || _d === void 0 ? void 0 : _d.call(_c, detail);
        window.dispatchEvent(new CustomEvent("tex64:build-state", { detail }));
        if (detail.sourceChanged)
            buildSourceWarning =
                "Sources changed during the build. The saved PDF is from an earlier version; build again to update it.";
        // Only a Build that succeeded becomes the document last built (Live, Jump
        // and Build from a non-TeX tab follow it); a failed one never does.
        if (payload.state === "success" && payload.targetFile && !payload.requestId)
            (_f = (_e = deps.build).setBuildTarget) === null || _f === void 0 ? void 0 : _f.call(_e, payload.targetFile);
        if (payload.state === "failed" && !payload.requestId)
            (_h = (_g = deps.build).noteFailedBuild) === null || _h === void 0 ? void 0 : _h.call(_g, (_j = payload.targetFile) !== null && _j !== void 0 ? _j : null);
        deps.build.setBuildState(payload.state, payload.message);
    };
    bridgeWindow.tex64UpdateIssues = (payload) => {
        var _a, _b, _c;
        const status = (_a = payload.status) !== null && _a !== void 0 ? _a : (payload.count > 0 ? "error" : "success");
        if (buildSourceWarning && status !== "error") {
            const issues = [...((_b = payload.issues) !== null && _b !== void 0 ? _b : []), { severity: "warning", message: buildSourceWarning, line: null }];
            deps.updateIssues(Math.max(payload.count, issues.length), buildSourceWarning, "info", issues);
            return;
        }
        deps.updateIssues(payload.count, payload.summary, status, (_c = payload.issues) !== null && _c !== void 0 ? _c : []);
    };
    bridgeWindow.tex64UpdateWorkspace = (payload) => {
        var _a, _b;
        if (payload.rootPath !== externalWorkspaceRoot || payload.workspaceGeneration !== externalWorkspaceGeneration) {
            buildSourceWarning = null;
        }
        updatePdfSourceState(payload.pdfSourceState, true);
        externalWorkspaceRoot = payload.rootPath;
        externalWorkspaceGeneration = payload.workspaceGeneration;
        (_a = deps.filePreview) === null || _a === void 0 ? void 0 : _a.setWorkspaceScope(payload);
        (_b = deps.fileExcerpt) === null || _b === void 0 ? void 0 : _b.setWorkspaceScope(payload);
        deps.handleWorkspaceUpdate(payload);
    };
    bridgeWindow.tex64UpdateIndex = (payload) => {
        deps.handleIndexUpdate(payload);
    };
    bridgeWindow.tex64UpdateSearch = (payload) => {
        deps.search.handleSearchUpdate(payload);
    };
    bridgeWindow.tex64OpenFileResult = (payload) => {
        var _a;
        deps.editorSession.handleOpenFileResult(payload);
        // after the tab is in place: the notice is for the file on screen
        if (typeof (payload === null || payload === void 0 ? void 0 : payload.path) === "string" && !payload.error)
            (_a = deps.onKeptCopies) === null || _a === void 0 ? void 0 : _a.call(deps, payload.path, payload.keptCopies);
    };
    bridgeWindow.tex64SaveResult = (payload) => {
        deps.editorSession.handleSaveResult(payload);
    };
    bridgeWindow.tex64FormatResult = (payload) => {
        deps.build.handleFormatResult(payload);
    };
    bridgeWindow.tex64SynctexForwardResult = (payload) => {
        deps.build.handleSynctexForwardResult(payload);
    };
    bridgeWindow.tex64SynctexReverseResult = (payload) => {
        deps.build.handleSynctexReverseResult(payload);
    };
    bridgeWindow.tex64RenameResult = (payload) => {
        deps.editorSession.handleRenameResult(payload);
    };
    bridgeWindow.tex64AgentSettings = (payload) => {
        var _a;
        (_a = deps.agent) === null || _a === void 0 ? void 0 : _a.handleSettings(payload.settings);
    };
    bridgeWindow.tex64AgentStatus = (payload) => {
        var _a;
        if (isAiModeAgentPayload(payload))
            return;
        (_a = deps.agent) === null || _a === void 0 ? void 0 : _a.handleStatus(payload.state, payload.message, payload.conversationId);
    };
    bridgeWindow.tex64AgentMessage = (payload) => {
        var _a;
        if (isAiModeAgentPayload(payload))
            return;
        (_a = deps.agent) === null || _a === void 0 ? void 0 : _a.handleMessage(payload.text, payload.conversationId);
    };
    bridgeWindow.tex64AgentMessageDelta = (payload) => {
        var _a, _b;
        if (isAiModeAgentPayload(payload))
            return;
        (_b = (_a = deps.agent) === null || _a === void 0 ? void 0 : _a.handleMessageDelta) === null || _b === void 0 ? void 0 : _b.call(_a, payload.text, payload.conversationId);
    };
    bridgeWindow.tex64AgentTool = (payload) => {
        var _a;
        if (isAiModeAgentPayload(payload))
            return;
        (_a = deps.agent) === null || _a === void 0 ? void 0 : _a.handleTool(payload);
    };
    bridgeWindow.tex64AgentProposal = (payload) => {
        var _a;
        if (isAiModeAgentPayload(payload))
            return;
        (_a = deps.agent) === null || _a === void 0 ? void 0 : _a.handleProposal(payload.proposal);
    };
    bridgeWindow.tex64AgentApplyResult = (payload) => {
        var _a;
        (_a = deps.agent) === null || _a === void 0 ? void 0 : _a.handleApplyResult(payload);
    };
    bridgeWindow.tex64AgentError = (payload) => {
        var _a;
        if (isAiModeAgentPayload(payload))
            return;
        (_a = deps.agent) === null || _a === void 0 ? void 0 : _a.handleError(payload.message, payload.conversationId);
    };
    const handleBridgeMessage = (message) => {
        var _a, _b, _c, _d, _e, _f, _g, _h, _j, _k, _l, _m, _o, _p, _q, _r, _s, _t, _u, _v, _w, _x, _y, _z, _0, _1, _2, _3, _4, _5, _6, _7, _8, _9, _10, _11, _12, _13, _14, _15, _16, _17, _18, _19, _20, _21, _22, _23, _24, _25, _26, _27, _28, _29, _30, _31, _32, _33, _34, _35, _36, _37, _38, _39, _40, _41, _42, _43, _44, _45, _46, _47, _48, _49, _50, _51, _52, _53, _54, _55, _56, _57, _58, _59, _60, _61, _62, _63, _64, _65, _66, _67, _68, _69, _70, _71;
        if (!(message === null || message === void 0 ? void 0 : message.type)) {
            return;
        }
        switch (message.type) {
            case "setBuildState":
                (_a = bridgeWindow.tex64SetBuildState) === null || _a === void 0 ? void 0 : _a.call(bridgeWindow, message.payload);
                break;
            case "updateIssues":
                (_b = bridgeWindow.tex64UpdateIssues) === null || _b === void 0 ? void 0 : _b.call(bridgeWindow, message.payload);
                break;
            case "updateWorkspace":
                (_c = bridgeWindow.tex64UpdateWorkspace) === null || _c === void 0 ? void 0 : _c.call(bridgeWindow, message.payload);
                break;
            case "updateIndex":
                (_d = bridgeWindow.tex64UpdateIndex) === null || _d === void 0 ? void 0 : _d.call(bridgeWindow, message.payload);
                break;
            case "updateSearch":
                (_e = bridgeWindow.tex64UpdateSearch) === null || _e === void 0 ? void 0 : _e.call(bridgeWindow, message.payload);
                break;
            case "search:renameResult":
                (_g = (_f = deps.search).handleRenameResult) === null || _g === void 0 ? void 0 : _g.call(_f, message.payload);
                break;
            case "openFileResult":
                (_h = bridgeWindow.tex64OpenFileResult) === null || _h === void 0 ? void 0 : _h.call(bridgeWindow, message.payload);
                break;
            case "file:externalChange": {
                const change = message.payload;
                if (change.root === externalWorkspaceRoot && change.workspaceGeneration === externalWorkspaceGeneration) {
                    deps.editorSession.handleExternalFileChange(change);
                }
                break;
            }
            case "saveResult":
                (_j = bridgeWindow.tex64SaveResult) === null || _j === void 0 ? void 0 : _j.call(bridgeWindow, message.payload);
                break;
            case "formatResult":
                (_k = bridgeWindow.tex64FormatResult) === null || _k === void 0 ? void 0 : _k.call(bridgeWindow, message.payload);
                break;
            case "buildLog":
                deps.build.handleBuildLog((_m = (_l = message.payload) === null || _l === void 0 ? void 0 : _l.log) !== null && _m !== void 0 ? _m : null);
                break;
            case "build:chooseTarget":
                (_p = (_o = deps.build).chooseBuildTarget) === null || _p === void 0 ? void 0 : _p.call(_o, message.payload);
                break;
            case "synctex:forwardResult":
                deps.build.handleSynctexForwardResult(message.payload);
                break;
            case "synctex:reverseResult": {
                const reverse = message.payload;
                if (typeof (reverse === null || reverse === void 0 ? void 0 : reverse.requestId) === "string" && reverse.requestId.startsWith("ask-axiom:")) {
                    (_r = (_q = deps.agent) === null || _q === void 0 ? void 0 : _q.handlePdfReverseResult) === null || _r === void 0 ? void 0 : _r.call(_q, message.payload);
                    break;
                }
                // A click on the paper shown while the document still opens: main has
                // no source map for it yet, and says so instead of naming an error.
                if ((reverse === null || reverse === void 0 ? void 0 : reverse.opening) === true)
                    break;
                deps.build.handleSynctexReverseResult(message.payload);
                break;
            }
            case "pdf:askAxiom":
                (_t = (_s = deps.agent) === null || _s === void 0 ? void 0 : _s.askFromPdf) === null || _t === void 0 ? void 0 : _t.call(_s, message.payload);
                break;
            case "pdf:liveIssue":
                (_u = deps.onPdfWindowIssue) === null || _u === void 0 ? void 0 : _u.call(deps, typeof message.payload === "string" ? message.payload : null);
                break;
            case "pdf:liveSource":
                {
                    const request = parseLiveSourceRequest(message.payload);
                    if (request)
                        (_v = deps.livePreview) === null || _v === void 0 ? void 0 : _v.source(request);
                }
                break;
            case "pdf:liveEdit":
                {
                    const request = parseLiveEditRequest(message.payload);
                    if (request)
                        (_w = deps.livePreview) === null || _w === void 0 ? void 0 : _w.edit(request);
                }
                break;
            case "pdf:liveEditAnchor": {
                const envelope = message.payload;
                const request = parseLiveAnchorRequest(envelope === null || envelope === void 0 ? void 0 : envelope.request);
                if (!(envelope === null || envelope === void 0 ? void 0 : envelope.windowRequestId) || !request)
                    break;
                const reply = (result) => {
                    var _a, _b;
                    void ((_b = (_a = bridgeWindow.tex64Tdom) === null || _a === void 0 ? void 0 : _a.replyWindowAnchor) === null || _b === void 0 ? void 0 : _b.call(_a, {
                        windowRequestId: envelope.windowRequestId,
                        result,
                    }));
                };
                if (deps.livePreview)
                    deps.livePreview.anchor(request, reply);
                else
                    reply({
                        sessionId: request.sessionId,
                        requestId: request.requestId,
                        activationId: request.activationId,
                        documentEpoch: request.documentEpoch,
                        file: request.file,
                        sourceRev: request.sourceRev,
                        ok: false,
                    });
                break;
            }
            case "renameResult":
                (_x = bridgeWindow.tex64RenameResult) === null || _x === void 0 ? void 0 : _x.call(bridgeWindow, message.payload);
                break;
            case "env:checkResult":
                (_y = deps.settings) === null || _y === void 0 ? void 0 : _y.updateEnvStatus((_z = message.payload.command) !== null && _z !== void 0 ? _z : "", Boolean(message.payload.available));
                break;
            case "env:detectResult":
                (_1 = (_0 = deps.settings) === null || _0 === void 0 ? void 0 : _0.handleEnvDetectResult) === null || _1 === void 0 ? void 0 : _1.call(_0, message.payload);
                break;
            case "env:installStart":
                (_3 = (_2 = deps.settings) === null || _2 === void 0 ? void 0 : _2.handleEnvInstallStart) === null || _3 === void 0 ? void 0 : _3.call(_2, message.payload);
                break;
            case "env:installResult":
                (_5 = (_4 = deps.settings) === null || _4 === void 0 ? void 0 : _4.handleEnvInstallResult) === null || _5 === void 0 ? void 0 : _5.call(_4, message.payload);
                break;
            case "env:installProgress":
                (_7 = (_6 = deps.settings) === null || _6 === void 0 ? void 0 : _6.handleEnvInstallProgress) === null || _7 === void 0 ? void 0 : _7.call(_6, message.payload);
                break;
            case "launcherStatus":
                deps.handleLauncherStatus(message.payload);
                break;
            case "recentProjects":
                deps.handleRecentProjects((_8 = message.payload.projects) !== null && _8 !== void 0 ? _8 : []);
                break;
            case "agent:settings":
                (_9 = deps.agent) === null || _9 === void 0 ? void 0 : _9.handleSettings(message.payload.settings);
                break;
            case "agent:state":
                // AI mode shares the renderer-wide host bus, but its request-correlated
                // state belongs only to the embedded document workspace. Passing it to
                // Code would replace Code's chat list with the AI document thread.
                if (!isAiModeAgentPayload(message.payload)) {
                    (_11 = (_10 = deps.agent) === null || _10 === void 0 ? void 0 : _10.handleState) === null || _11 === void 0 ? void 0 : _11.call(_10, message.payload);
                }
                break;
            case "blocks:saveError": {
                const payload = message.payload;
                if (payload.rootPath === externalWorkspaceRoot)
                    (_12 = deps.onBlockHistorySaveError) === null || _12 === void 0 ? void 0 : _12.call(deps, payload.invalid === true);
                break;
            }
            case "settings:request": {
                const payload = message.payload;
                const requestId = payload === null || payload === void 0 ? void 0 : payload.requestId;
                if (!requestId) {
                    break;
                }
                let snapshot = null;
                let ok = false;
                if ((payload === null || payload === void 0 ? void 0 : payload.action) === "set") {
                    snapshot = (_16 = (_14 = (_13 = deps.settings) === null || _13 === void 0 ? void 0 : _13.applySettingsPatch) === null || _14 === void 0 ? void 0 : _14.call(_13, (_15 = payload.settings) !== null && _15 !== void 0 ? _15 : {})) !== null && _16 !== void 0 ? _16 : null;
                    ok = Boolean(snapshot);
                }
                else {
                    snapshot = (_19 = (_18 = (_17 = deps.settings) === null || _17 === void 0 ? void 0 : _17.getSettingsSnapshot) === null || _18 === void 0 ? void 0 : _18.call(_17)) !== null && _19 !== void 0 ? _19 : null;
                    ok = Boolean(snapshot);
                }
                const keys = Array.isArray(payload === null || payload === void 0 ? void 0 : payload.keys) ? payload.keys : [];
                let settings = snapshot;
                if (snapshot && keys.length > 0) {
                    const filtered = {};
                    const snapshotRecord = snapshot;
                    keys.forEach((key) => {
                        if (key in snapshotRecord) {
                            filtered[key] = snapshotRecord[key];
                        }
                    });
                    settings = filtered;
                }
                deps.postToNative({
                    type: "settings:response",
                    requestId,
                    ok,
                    settings,
                    error: ok ? undefined : uiText("Settings could not be retrieved.", "設定が取得できませんでした。"),
                }, true);
                break;
            }
            case "agent:status":
                if (isAiModeAgentPayload(message.payload))
                    break;
                (_20 = deps.agent) === null || _20 === void 0 ? void 0 : _20.handleStatus(message.payload.state, message.payload.message, message.payload.conversationId);
                break;
            case "agent:requestRejected":
                if (isAiModeAgentPayload(message.payload))
                    break;
                (_22 = (_21 = deps.agent) === null || _21 === void 0 ? void 0 : _21.handleRequestRejected) === null || _22 === void 0 ? void 0 : _22.call(_21, message.payload);
                break;
            case "agent:message": {
                if (isAiModeAgentPayload(message.payload))
                    break;
                const reply = message.payload;
                (_23 = deps.agent) === null || _23 === void 0 ? void 0 : _23.handleMessage((_24 = reply.text) !== null && _24 !== void 0 ? _24 : "", reply.conversationId, {
                    proposals: Array.isArray(reply.proposals) ? reply.proposals : undefined,
                    question: reply.question && typeof reply.question === "object" ? reply.question : undefined,
                    plan: reply.plan && typeof reply.plan === "object" ? reply.plan : undefined,
                });
                break;
            }
            case "agent:messageReset":
                if (isAiModeAgentPayload(message.payload))
                    break;
                (_26 = (_25 = deps.agent) === null || _25 === void 0 ? void 0 : _25.handleMessageReset) === null || _26 === void 0 ? void 0 : _26.call(_25, message.payload);
                break;
            case "agent:title":
                if (isAiModeAgentPayload(message.payload))
                    break;
                (_28 = (_27 = deps.agent) === null || _27 === void 0 ? void 0 : _27.handleTitle) === null || _28 === void 0 ? void 0 : _28.call(_27, message.payload);
                break;
            case "agent:feedbackResult":
                (_30 = (_29 = deps.agent) === null || _29 === void 0 ? void 0 : _29.handleFeedbackResult) === null || _30 === void 0 ? void 0 : _30.call(_29, message.payload);
                break;
            case "agent:branchResult":
                (_32 = (_31 = deps.agent) === null || _31 === void 0 ? void 0 : _31.handleBranchResult) === null || _32 === void 0 ? void 0 : _32.call(_31, message.payload);
                break;
            case "agent:proposalScope":
                if (isAiModeAgentPayload(message.payload))
                    break;
                (_34 = (_33 = deps.agent) === null || _33 === void 0 ? void 0 : _33.handleProposalScope) === null || _34 === void 0 ? void 0 : _34.call(_33, message.payload);
                break;
            case "agent:transcribeResult":
                (_36 = (_35 = deps.agent) === null || _35 === void 0 ? void 0 : _35.handleTranscribeResult) === null || _36 === void 0 ? void 0 : _36.call(_35, message.payload);
                break;
            case "agent:steerResult":
                // The AI workspace reads its own answers through its webview.
                if (isAiModeAgentPayload(message.payload))
                    break;
                (_38 = (_37 = deps.agent) === null || _37 === void 0 ? void 0 : _37.handleSteerResult) === null || _38 === void 0 ? void 0 : _38.call(_37, message.payload);
                break;
            case "agent:documentMap":
                (_40 = (_39 = deps.agent) === null || _39 === void 0 ? void 0 : _39.handleDocumentMap) === null || _40 === void 0 ? void 0 : _40.call(_39, message.payload);
                break;
            case "agent:messageDelta":
                if (isAiModeAgentPayload(message.payload))
                    break;
                (_42 = (_41 = deps.agent) === null || _41 === void 0 ? void 0 : _41.handleMessageDelta) === null || _42 === void 0 ? void 0 : _42.call(_41, (_43 = message.payload.text) !== null && _43 !== void 0 ? _43 : "", message.payload.conversationId);
                break;
            case "agent:tool":
                if (isAiModeAgentPayload(message.payload))
                    break;
                (_44 = deps.agent) === null || _44 === void 0 ? void 0 : _44.handleTool(message.payload);
                break;
            case "agent:proposal":
                if (isAiModeAgentPayload(message.payload))
                    break;
                (_45 = deps.agent) === null || _45 === void 0 ? void 0 : _45.handleProposal(message.payload.proposal);
                break;
            case "agent:applyResult":
                (_46 = deps.agent) === null || _46 === void 0 ? void 0 : _46.handleApplyResult(message.payload);
                break;
            case "agent:undoResult":
                if (isAiModeAgentPayload(message.payload))
                    break;
                (_47 = deps.agent) === null || _47 === void 0 ? void 0 : _47.handleUndoResult(message.payload);
                break;
            case "agent:undoAvailability":
                if (isAiModeAgentPayload(message.payload))
                    break;
                (_49 = (_48 = deps.agent) === null || _48 === void 0 ? void 0 : _48.handleUndoAvailability) === null || _49 === void 0 ? void 0 : _49.call(_48, message.payload);
                break;
            case "agent:scratchpad":
                if (isAiModeAgentPayload(message.payload))
                    break;
                (_51 = (_50 = deps.agent) === null || _50 === void 0 ? void 0 : _50.handleScratchpad) === null || _51 === void 0 ? void 0 : _51.call(_50, message.payload);
                break;
            case "agent:thought":
                if (isAiModeAgentPayload(message.payload))
                    break;
                (_53 = (_52 = deps.agent) === null || _52 === void 0 ? void 0 : _52.handleThought) === null || _53 === void 0 ? void 0 : _53.call(_52, message.payload);
                break;
            case "agent:error":
                if (isAiModeAgentPayload(message.payload))
                    break;
                (_54 = deps.agent) === null || _54 === void 0 ? void 0 : _54.handleError((_55 = message.payload.message) !== null && _55 !== void 0 ? _55 : uiText("Axiom error", "Axiomエラー"), message.payload.conversationId);
                break;
            case "api:usage":
                (_56 = deps.api) === null || _56 === void 0 ? void 0 : _56.handleUsage(message.payload);
                break;
            case "platform:auth":
                (_57 = deps.platform) === null || _57 === void 0 ? void 0 : _57.handleAuth(message.payload);
                break;
            case "platform:aiAccess":
                (_58 = deps.platform) === null || _58 === void 0 ? void 0 : _58.handleAiAccess(message.payload);
                break;
            case "platform:usage":
                (_59 = deps.platform) === null || _59 === void 0 ? void 0 : _59.handleUsage(message.payload);
                break;
            case "platform:update":
                (_60 = deps.platform) === null || _60 === void 0 ? void 0 : _60.handleUpdate(message.payload);
                break;
            case "platform:updateStatus":
                (_61 = deps.platform) === null || _61 === void 0 ? void 0 : _61.handleUpdateStatus(message.payload);
                break;
            case "platform:feedback":
                (_62 = deps.platform) === null || _62 === void 0 ? void 0 : _62.handleFeedback(message.payload);
                break;
            case "platform:announcements":
                (_64 = (_63 = deps.platform) === null || _63 === void 0 ? void 0 : _63.handleAnnouncements) === null || _64 === void 0 ? void 0 : _64.call(_63, message.payload);
                break;
            case "billing:checkoutClosed":
                (_65 = deps.billing) === null || _65 === void 0 ? void 0 : _65.handleCheckoutClosed(message.payload);
                break;
            case "app:command":
                (_66 = deps.app) === null || _66 === void 0 ? void 0 : _66.handleCommand((_67 = message.payload.command) !== null && _67 !== void 0 ? _67 : "");
                break;
            case "file:previewResult":
                (_68 = deps.filePreview) === null || _68 === void 0 ? void 0 : _68.handlePreviewResult(message.payload);
                break;
            case "file:excerptResult":
                (_69 = deps.fileExcerpt) === null || _69 === void 0 ? void 0 : _69.handleExcerptResult(message.payload);
                break;
            case "agent:applyContent":
                {
                    const applyPayload = message.payload;
                    // A conflict is reported to Axiom whether the edit applied at once or
                    // waited for an IME composition to end.
                    const reportConflict = () => {
                        var _a, _b;
                        if (typeof applyPayload.conversationId === "string" && applyPayload.conversationId.trim()) {
                            deps.postToNative({
                                type: "agent:contentConflict",
                                conversationId: applyPayload.conversationId,
                                path: (_b = (_a = applyPayload.fileIdentity) !== null && _a !== void 0 ? _a : applyPayload.path) !== null && _b !== void 0 ? _b : "",
                            });
                        }
                    };
                    const applyResult = deps.editorSession.applyContentToOpenFile((_70 = applyPayload.path) !== null && _70 !== void 0 ? _70 : "", (_71 = applyPayload.content) !== null && _71 !== void 0 ? _71 : "", {
                        fileIdentity: applyPayload.fileIdentity,
                        updateSaved: applyPayload.updateSaved === true,
                        ...(typeof applyPayload.expectedContent === "string"
                            ? { expectedContent: applyPayload.expectedContent }
                            : {}),
                        expectedFileMissing: applyPayload.expectedFileMissing === true,
                        fileDeleted: applyPayload.fileDeleted === true,
                        ...(typeof applyPayload.conversationId === "string"
                            ? { conversationId: applyPayload.conversationId }
                            : {}),
                        showAiDiff: applyPayload.showAiDiff === true ||
                            (applyPayload.showAiDiff !== false && applyPayload.source !== "ai-direct-edit"),
                        onDeferredConflict: reportConflict,
                    });
                    if (applyResult.conflict)
                        reportConflict();
                }
                break;
            default:
                break;
        }
    };
    if ((_a = bridgeWindow.tex64Bridge) === null || _a === void 0 ? void 0 : _a.onMessage) {
        bridgeWindow.tex64Bridge.onMessage(handleBridgeMessage);
    }
};
