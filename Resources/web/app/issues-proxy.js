import { uiText } from "./i18n.js";
// What the preview engine says in its own words (tdom-engine, forkshim.js).
const ENGINE_MESSAGES = new Set([
    "The real-time preview needs the 64-bit LuaTeX of TeX Live 2023 or later; this TeX has the 32-bit one.",
]);
export const createIssuesProxy = (onUpdate) => {
    let lastIssueSnapshot = null;
    const recordIssuesSnapshot = (count, summary, status, issues) => {
        lastIssueSnapshot = {
            count,
            summary,
            status,
            issues,
            updatedAt: Date.now(),
        };
    };
    let base = {
        count: 0, summary: "", status: "info", issues: [],
    };
    const liveErrors = new Map();
    const failedBuilds = new Map();
    // (main's answer to which documents read a file, asked when its Build failed)
    const readersOf = new Map();
    let shownFailedBuild = null;
    let failedBuildNext = null;
    const publish = () => {
        const message = liveErrors.values().next().value;
        const extra = message && !base.issues.some(issue => issue.message === message)
            ? [{ severity: "warning", message }] : [];
        const issues = [...base.issues, ...extra];
        const count = base.count + extra.length;
        const summary = base.summary || message || "";
        const status = extra.length && base.status === "success" ? "info" : base.status;
        recordIssuesSnapshot(count, summary, status, issues);
        onUpdate(count, summary, status, issues);
    };
    const setLiveRuntimeError = (viewer, raw) => {
        var _a;
        // TeX's own messages stay as TeX wrote them; the engine's are translated.
        const message = raw && ENGINE_MESSAGES.has(raw) ? uiText(raw) : raw;
        if (((_a = liveErrors.get(viewer)) !== null && _a !== void 0 ? _a : null) === message)
            return;
        if (message)
            liveErrors.set(viewer, message);
        else
            liveErrors.delete(viewer);
        publish();
    };
    const updateIssuesProxy = (count, summary, status, issues) => {
        const normalizedIssues = issues.length > 0
            ? issues
            : count > 0
                ? [
                    {
                        severity: status === "error" ? "error" : "warning",
                        message: (summary === null || summary === void 0 ? void 0 : summary.trim()) || uiText("An error has occurred.", "エラーが発生しました。"),
                    },
                ]
                : [];
        const normalizedCount = count > 0 ? Math.max(count, normalizedIssues.length) : normalizedIssues.length;
        base = { count: normalizedCount, summary, status, issues: normalizedIssues };
        // (main reports a failed Build, then its issues)
        shownFailedBuild = status === "error" ? failedBuildNext : null;
        if (shownFailedBuild)
            failedBuilds.set(shownFailedBuild, base);
        failedBuildNext = null;
        publish();
    };
    /** A Build of `file` failed; the issues main sends next are its. */
    const noteFailedBuild = (file) => {
        failedBuildNext = file || null;
    };
    /** The documents that read `file` (main's answer, asked when its Build failed). */
    const setFailedBuildReaders = (file, readBy) => {
        readersOf.set(file, readBy);
    };
    /** A Build of `document` succeeded: its failure, and that of a file it reads, are over. */
    const noteBuilt = (document) => {
        var _a;
        for (const file of [...failedBuilds.keys()]) {
            if (file === document || ((_a = readersOf.get(file)) === null || _a === void 0 ? void 0 : _a.includes(document)))
                failedBuilds.delete(file);
        }
    };
    /** `path` was edited; `owner` is its document when that is known. */
    const documentEdited = (path, owner) => {
        const file = shownFailedBuild;
        const readBy = file ? readersOf.get(file) : null;
        if (!file || !readBy || path === file)
            return;
        if (!readBy.includes(path) && !(owner && readBy.includes(owner)))
            return;
        shownFailedBuild = null;
        base = { count: 0, summary: "", status: "info", issues: [] };
        publish();
    };
    /** `path` is in front; `owner` is its document when that is known. */
    const documentShown = (path, owner) => {
        const file = failedBuilds.has(path) ? path : owner && failedBuilds.has(owner) ? owner : null;
        if (!file || shownFailedBuild === file)
            return;
        shownFailedBuild = file;
        base = failedBuilds.get(file);
        publish();
    };
    return {
        updateIssuesProxy,
        resetWorkspace: () => {
            liveErrors.clear();
            failedBuildNext = null;
            failedBuilds.clear();
            readersOf.clear();
            updateIssuesProxy(0, "", "info", []);
        },
        setLiveRuntimeError,
        noteFailedBuild,
        setFailedBuildReaders,
        noteBuilt,
        documentEdited,
        documentShown,
        getLastIssueSnapshot: () => lastIssueSnapshot,
    };
};
