// Jump and a running Build, as plain decisions (build-ops-ui.ts applies them).

/**
 * Whether the Jump button can be pressed. While a Build runs, Jump answers
 * for the paper on screen: the Live paper, which goes on being typeset, or
 * the previous Build's PDF, which stays in place with its SyncTeX until the
 * Build swaps in the new one at its very end. With neither (a first Build)
 * there is nothing to answer for, so it waits. Saving before a Build is brief.
 */
export const jumpButtonEnabled = ({ hasTarget, preparingBuild, building, previousPdf, livePaper }: {
  hasTarget: boolean;
  preparingBuild: boolean;
  building: boolean;
  previousPdf: boolean;
  livePaper: boolean;
}) => hasTarget && !preparingBuild && (!building || previousPdf || livePaper);

/**
 * A Jump made while the Build ran already moved the paper, and a Jump that
 * started the Build is about to: no second, automatic one.
 */
export const autoJumpAfterBuild = ({ enabled, jumpedDuringBuild, jumpFollowsBuild = false }: {
  enabled: boolean;
  jumpedDuringBuild: boolean;
  jumpFollowsBuild?: boolean;
}) => enabled && !jumpedDuringBuild && !jumpFollowsBuild;

/**
 * What a Jump whose document has no PDF yet does.
 *  - "notice": this Jump already followed a Build that left none (another
 *    Build would end the same way).
 *  - "follow": a Build of this document is running already; the Jump follows it.
 *  - "queue": a Build of another document is running: once it ends, this
 *    Jump builds its own document and jumps, as it does with none running.
 *  - "build": start the Build, then jump. With no target named, the Build
 *    resolves the document from the active file, as the Build button does.
 */
export const needsBuildAction = ({ afterBuild, building, targetFile, runningTarget }: {
  afterBuild: boolean;
  building: boolean;
  targetFile?: string;
  /** The document the running Build typesets, when main named it. */
  runningTarget?: string | null;
}): "notice" | "follow" | "queue" | "build" => {
  if (afterBuild) return "notice";
  if (!building) return "build";
  return targetFile && runningTarget && targetFile !== runningTarget ? "queue" : "follow";
};

/**
 * While a Build's PDF holds the pane, a chapter of a long book that comes to
 * the front is shown in it, as Live shows the chapter it moves to. Only where
 * that PDF is what the pane shows now: a pane the person closed, their own
 * tab in front of it, or the PDF in a window of its own is left as it is.
 */
export const followsBuiltPaper = ({ windowMode, splitOpen, paneFile, paneMode, pdfPath, lastBuilt, document }: {
  windowMode: boolean;
  splitOpen: boolean;
  paneFile: string | null;
  paneMode: string;
  pdfPath: string | null | undefined;
  lastBuilt: string | null;
  document: string;
}) => !windowMode && splitOpen && Boolean(pdfPath) && paneFile === pdfPath && paneMode === "pdf" && lastBuilt === document;

/**
 * A Jump parked until another document's Build ends is made only while the
 * reader is still where it was asked for: that file in front, its tab open.
 */
export const parkedJumpStillWanted = ({ jumpPath, activePath, openTabs }: {
  jumpPath: string;
  activePath: string | null | undefined;
  openTabs: string[];
}) => activePath === jumpPath && openTabs.includes(jumpPath);

/**
 * The viewer asks again, once the PDF a Build made is on screen, for the line
 * of a Jump made while that Build ran. Not while another Build is on its way
 * (that PDF is about to go), and not after the automatic Jump that followed
 * the Build (it would be a second move).
 */
export const recheckAllowed = ({ preparingBuild, building, autoJumped }: {
  preparingBuild: boolean;
  building: boolean;
  autoJumped: boolean;
}) => !preparingBuild && !building && !autoJumped;

/** The text that line is a line of: the one it had when the Jump was made, else the editor's now. */
export const recheckText = ({ jump, file, line, current }: {
  jump: { path: string; line: number; text: string } | null;
  file: string;
  line: number;
  current: string | undefined;
}) => (jump && jump.path === file && jump.line === line ? jump.text : current);
