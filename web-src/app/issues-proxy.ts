import { uiText } from "./i18n.js";
import type { IssueItem, IssuesStatus } from "./types.js";

type UpdateIssuesFn = (
  count: number,
  summary: string,
  status: IssuesStatus,
  issues: IssueItem[]
) => void;

// What the preview engine says in its own words (tdom-engine, forkshim.js).
const ENGINE_MESSAGES = new Set([
  "The real-time preview needs the 64-bit LuaTeX of TeX Live 2023 or later; this TeX has the 32-bit one.",
]);

export const createIssuesProxy = (onUpdate: UpdateIssuesFn) => {
  let lastIssueSnapshot: {
    count: number;
    summary: string;
    status: IssuesStatus;
    issues: IssueItem[];
    updatedAt: number;
  } | null = null;

  const recordIssuesSnapshot = (
    count: number,
    summary: string,
    status: IssuesStatus,
    issues: IssueItem[]
  ) => {
    lastIssueSnapshot = {
      count,
      summary,
      status,
      issues,
      updatedAt: Date.now(),
    };
  };

  let base: { count: number; summary: string; status: IssuesStatus; issues: IssueItem[] } = {
    count: 0, summary: "", status: "info", issues: [],
  };
  const liveErrors = new Map<string, string>();
  // Failed Builds' issues, by the file each typeset (tex64-internal #145).
  // A chapter built on its own by mistake fails for want of \documentclass;
  // its errors stayed on the problems list (and the count beside Build) while
  // the document that reads the chapter was edited and typeset. Editing a
  // document that reads the failed file takes them down; an independent
  // document's errors stay until the next Build, as in v0.1.34. A file's own
  // failed issues come back when it is in front again, until a Build of it
  // (or of a document that reads it) succeeds.
  type IssueSet = { count: number; summary: string; status: IssuesStatus; issues: IssueItem[] };
  const failedBuilds = new Map<string, IssueSet>();
  // (main's answer to which documents read a file, asked when its Build failed)
  const readersOf = new Map<string, string[]>();
  let shownFailedBuild: string | null = null;
  let failedBuildNext: string | null = null;
  const publish = () => {
    const message = liveErrors.values().next().value as string | undefined;
    const extra: IssueItem[] = message && !base.issues.some(issue => issue.message === message)
      ? [{ severity: "warning", message }] : [];
    const issues = [...base.issues, ...extra];
    const count = base.count + extra.length;
    const summary = base.summary || message || "";
    const status = extra.length && base.status === "success" ? "info" : base.status;
    recordIssuesSnapshot(count, summary, status, issues);
    onUpdate(count, summary, status, issues);
  };

  const setLiveRuntimeError = (viewer: string, raw: string | null) => {
    // TeX's own messages stay as TeX wrote them; the engine's are translated.
    const message = raw && ENGINE_MESSAGES.has(raw) ? uiText(raw) : raw;
    if ((liveErrors.get(viewer) ?? null) === message) return;
    if (message) liveErrors.set(viewer, message);
    else liveErrors.delete(viewer);
    publish();
  };

  const updateIssuesProxy = (
    count: number,
    summary: string,
    status: IssuesStatus,
    issues: IssueItem[]
  ) => {
    const normalizedIssues: IssueItem[] =
      issues.length > 0
        ? issues
        : count > 0
        ? [
            {
              severity: status === "error" ? "error" : "warning",
              message: summary?.trim() || uiText("An error has occurred.", "エラーが発生しました。"),
            },
          ]
        : [];
    const normalizedCount =
      count > 0 ? Math.max(count, normalizedIssues.length) : normalizedIssues.length;
    base = { count: normalizedCount, summary, status, issues: normalizedIssues };
    // (main reports a failed Build, then its issues)
    shownFailedBuild = status === "error" ? failedBuildNext : null;
    if (shownFailedBuild) failedBuilds.set(shownFailedBuild, base);
    failedBuildNext = null;
    publish();
  };

  /** A Build of `file` failed; the issues main sends next are its. */
  const noteFailedBuild = (file: string | null) => {
    failedBuildNext = file || null;
  };

  /** The documents that read `file` (main's answer, asked when its Build failed). */
  const setFailedBuildReaders = (file: string, readBy: string[]) => {
    readersOf.set(file, readBy);
  };

  /** A Build of `document` succeeded: its failure, and that of a file it reads, are over. */
  const noteBuilt = (document: string) => {
    for (const file of [...failedBuilds.keys()]) {
      if (file === document || readersOf.get(file)?.includes(document)) failedBuilds.delete(file);
    }
  };

  /** `path` was edited; `owner` is its document when that is known. */
  const documentEdited = (path: string, owner?: string | null) => {
    const file = shownFailedBuild;
    const readBy = file ? readersOf.get(file) : null;
    if (!file || !readBy || path === file) return;
    if (!readBy.includes(path) && !(owner && readBy.includes(owner))) return;
    shownFailedBuild = null;
    base = { count: 0, summary: "", status: "info", issues: [] };
    publish();
  };

  /** `path` is in front; `owner` is its document when that is known. */
  const documentShown = (path: string, owner?: string | null) => {
    const file = failedBuilds.has(path) ? path : owner && failedBuilds.has(owner) ? owner : null;
    if (!file || shownFailedBuild === file) return;
    shownFailedBuild = file;
    base = failedBuilds.get(file)!;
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
