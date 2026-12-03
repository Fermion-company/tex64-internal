import { uiText } from "./i18n.js";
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
    // The document of the failed Build whose errors are shown (tex64-internal
    // #145). A failed Build's errors are about that document: a chapter built
    // on its own by mistake fails for want of \documentclass, and its errors
    // stayed on the problems list (and the count beside Build) while the
    // document that reads the chapter was being edited and typeset. Editing
    // another document takes them down; editing that one keeps them.
    let failedBuildOf = null;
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
    const setLiveRuntimeError = (viewer, message) => {
        var _a;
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
        failedBuildOf = status === "error" ? failedBuildNext : null;
        failedBuildNext = null;
        publish();
    };
    /** A Build of `document` failed; the issues main sends next are its. */
    const noteFailedBuild = (document) => {
        failedBuildNext = document || null;
    };
    /** `document` (the one the edited file belongs to) was edited. */
    const documentEdited = (document) => {
        if (!failedBuildOf || !document || document === failedBuildOf)
            return;
        failedBuildOf = null;
        base = { count: 0, summary: "", status: "info", issues: [] };
        publish();
    };
    return {
        updateIssuesProxy,
        resetWorkspace: () => {
            liveErrors.clear();
            failedBuildNext = null;
            updateIssuesProxy(0, "", "info", []);
        },
        setLiveRuntimeError,
        noteFailedBuild,
        documentEdited,
        getLastIssueSnapshot: () => lastIssueSnapshot,
    };
};
