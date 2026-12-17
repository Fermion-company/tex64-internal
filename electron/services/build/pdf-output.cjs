const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const { isPathWithinRoot, stripOutDirFromLatexmkArgs } = require("./utils.cjs");
const os = require("os");
const { pidAlive, processStartTime } = require("../workspace-window-lock.cjs");

const IGNORED_SOURCE_DIRECTORIES = new Set([
  ".git",
  ".tex64",
  ".swiftpm",
  ".next",
  "node_modules",
  "DerivedData",
  "build",
]);
const MAX_STAGED_SOURCE_DIRECTORIES = 10_000;
const MAX_LATEXMK_HISTORY_BYTES = 8 * 1024 * 1024;
const SYNC_OUTPUT_SUFFIXES = [".synctex.gz", ".synctex"];
// TeX reads these back on the next run: the table of contents, labels,
// bibliography and index state. A staged build starts from the last good
// set so one run usually suffices and the workspace copies stay current.
const AUXILIARY_SUFFIXES = [
  ".aux", ".toc", ".lof", ".lot", ".loa", ".lol", ".out", ".bbl", ".bcf", ".blg",
  ".run.xml", ".idx", ".ind", ".ilg", ".glo", ".gls", ".acn", ".acr", ".ist", ".xdy",
  ".nav", ".snm", ".vrb", ".thm",
];

const copyRegularFile = (fromPath, toPath) => {
  const stats = lstatOrNull(fromPath);
  if (!stats || !stats.isFile() || stats.isSymbolicLink()) return false;
  const targetStats = lstatOrNull(toPath);
  if (targetStats && (!targetStats.isFile() || targetStats.isSymbolicLink())) return false;
  fs.copyFileSync(fromPath, toPath);
  return true;
};

const auxiliaryFileNames = (stem, directory, extraSuffixes = []) => {
  const names = [...AUXILIARY_SUFFIXES, ...extraSuffixes].map((suffix) => `${stem}${suffix}`);
  // Chapters pulled in with \include keep their own .aux beside the main one.
  let entries = [];
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith(".aux") && !names.includes(entry.name)) {
      names.push(entry.name);
    }
  }
  return names;
};

/** Seeds the staging directory with the previous build's auxiliary files. */
const seedStagedAuxiliaries = ({ outputDir, stagingDir, stem }) => {
  for (const name of auxiliaryFileNames(stem, outputDir)) {
    try {
      copyRegularFile(path.join(outputDir, name), path.join(stagingDir, name));
    } catch {
      // A missing or unreadable auxiliary only costs an extra TeX run.
    }
  }
};

/** After the PDF is committed, the auxiliaries and log follow it. */
const carryBackStagedAuxiliaries = ({ outputDir, stagingDir, stem }) => {
  for (const name of auxiliaryFileNames(stem, stagingDir, [".log"])) {
    try {
      copyRegularFile(path.join(stagingDir, name), path.join(outputDir, name));
    } catch {
      // The paper is already in place; stale auxiliaries are refreshed next time.
    }
  }
};

const sha256Hex = (value) => crypto.createHash("sha256").update(value).digest("hex");

const normalizedStagingOutDir = (value) => {
  if (typeof value !== "string") return null;
  const normalized = value.trim().split("\\").join("/");
  const segments = normalized.split("/");
  if (
    !normalized
    || path.posix.isAbsolute(normalized)
    || /^[a-z]:\//i.test(normalized)
    || segments.some((segment) => !segment || segment === "." || segment === "..")
    || segments.length < 2
    || !/^\.tex64-build-[a-z0-9_-]+$/i.test(segments.at(-2))
    || segments.at(-1) !== "output"
  ) {
    return null;
  }
  return normalized;
};

const latexmkHistoryPathHash = ({ rootRealPath, outDir }) => sha256Hex(JSON.stringify({
  version: 1,
  rootPath: rootRealPath,
  outDir,
}));

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const replacePathPrefix = (contents, oldPrefix, newPrefix) => {
  if (!oldPrefix || oldPrefix === newPrefix) return { contents, replacements: 0 };
  const pattern = new RegExp(
    `(^|[\\s"'=])${escapeRegExp(oldPrefix)}(?=$|[\\s/\\\\"'])`,
    "gm",
  );
  let replacements = 0;
  return {
    contents: contents.replace(pattern, (_match, boundary) => {
      replacements += 1;
      return `${boundary}${newPrefix}`;
    }),
    replacements,
  };
};

/**
 * Reuse latexmk's dependency history without interpreting its private rule
 * format. The current Build is still forced with -g; this only lets latexmk
 * compare generated inputs such as .toc against their pre-run state.
 */
const seedLatexmkHistory = ({ rootPath, rootRealPath, stagingDir, stem, seed }) => {
  try {
    if (!seed || typeof seed.path !== "string" || !path.isAbsolute(seed.path)) return false;
    if (!/^[0-9a-f]{64}$/.test(seed.sha256 ?? "")) return false;
    const oldOutDir = normalizedStagingOutDir(seed.oldOutDir);
    const newOutDir = normalizedStagingOutDir(path.relative(path.resolve(rootPath), stagingDir));
    if (!oldOutDir || !newOutDir || oldOutDir === newOutDir) return false;
    if (seed.pathHash !== latexmkHistoryPathHash({ rootRealPath, outDir: oldOutDir })) return false;
    if (
      typeof seed.oldWorkingRoot !== "string"
      || !path.isAbsolute(seed.oldWorkingRoot)
      || resolveRealPath(seed.oldWorkingRoot) !== rootRealPath
    ) {
      return false;
    }

    const stats = fs.lstatSync(seed.path);
    if (!stats.isFile() || stats.isSymbolicLink() || stats.size > MAX_LATEXMK_HISTORY_BYTES) {
      return false;
    }
    const bytes = fs.readFileSync(seed.path);
    if (bytes.length !== stats.size || sha256Hex(bytes) !== seed.sha256) return false;
    const contents = bytes.toString("utf8");
    if (contents.includes("\0") || !Buffer.from(contents, "utf8").equals(bytes)) return false;
    if (!/^# Fdb version 4\r?\n/.test(contents)) return false;

    const oldAbsolute = path.resolve(seed.oldWorkingRoot, ...oldOutDir.split("/"));
    const newAbsolute = path.resolve(rootPath, ...newOutDir.split("/"));
    const oldRealAbsolute = path.resolve(rootRealPath, ...oldOutDir.split("/"));
    const newRealAbsolute = path.resolve(rootRealPath, ...newOutDir.split("/"));
    const forms = [
      [oldAbsolute.split(path.sep).join("/"), newAbsolute.split(path.sep).join("/")],
      [oldAbsolute, newAbsolute],
      [oldRealAbsolute.split(path.sep).join("/"), newRealAbsolute.split(path.sep).join("/")],
      [oldRealAbsolute, newRealAbsolute],
      [oldOutDir, newOutDir],
      [oldOutDir.split("/").join(path.sep), newOutDir.split("/").join(path.sep)],
    ]
      .filter(([oldPrefix], index, all) => all.findIndex(([candidate]) => candidate === oldPrefix) === index)
      .sort(([left], [right]) => right.length - left.length);
    let rebased = contents;
    let replacements = 0;
    for (const [oldPrefix, newPrefix] of forms) {
      const result = replacePathPrefix(rebased, oldPrefix, newPrefix);
      rebased = result.contents;
      replacements += result.replacements;
    }
    if (replacements === 0 || forms.some(([oldPrefix]) => rebased.includes(oldPrefix))) return false;

    const newToken = newOutDir.split("/").at(-2);
    for (const match of rebased.matchAll(
      /(?:^|[/\\\s"'=])(\.tex64-build-[a-z0-9_-]+)(?=[/\\])/gim,
    )) {
      if (match[1] !== newToken) return false;
    }
    const targetPath = path.join(stagingDir, `${stem}.fdb_latexmk`);
    fs.writeFileSync(targetPath, rebased, { encoding: "utf8", flag: "wx", mode: 0o600 });
    return true;
  } catch {
    return false;
  }
};

const resolveRealPath = (value) => {
  try {
    return fs.realpathSync(value);
  } catch {
    return null;
  }
};

// ---- Transactions a Build left behind --------------------------------------
//
// A Build killed with the app (or the app quit hard) leaves its
// ".tex64-build-*" folder beside the PDF: the staged output and the backups
// of the PDF and SyncTeX it was about to replace (tex64-internal #135). Each
// transaction writes who owns it and how far it got (transaction.json); the
// next Build into that folder settles those whose owner has ended:
//  - "committed" (the new PDF is in place): removed, as the Build would have;
//  - "building" (nothing replaced yet): the staged output is removed, and a
//    backup only where the file it copies is still the same bytes;
//  - "promoting" (killed between the SyncTeX and the PDF): if the PDF moved
//    in, as committed; else rolled back as the Build would have (the backups
//    put back, a SyncTeX it had moved in removed).
// A backup that may be the only copy of a version is never removed; its
// folder stays with just those, and a final file written after the record
// (rebuilt outside TeX64 since) is never rolled back. A folder with no
// record (a Build before this one, or killed before writing it), and one
// whose owner is not known to have ended (another computer's Build in a
// synced folder, or a process this one cannot identify), is settled only when
// nothing in it has changed for 15 minutes, and only by the same byte
// comparison.
const TRANSACTION_RECORD = "transaction.json";
const UNRECORDED_TRANSACTION_AGE_MS = 15 * 60_000;
const processToken = crypto.randomUUID();
const processStartedAt = Date.now() - process.uptime() * 1000;
const START_TOLERANCE_MS = 5_000;
const activeTransactionDirs = new Set();

const writeTransactionRecord = (transaction, phase) => {
  const record = {
    version: 1,
    owner: { pid: process.pid, startedAt: processStartedAt, token: processToken, host: os.hostname() },
    phase,
    pdf: path.basename(transaction.finalPdfPath),
    outputs: transaction.trackedOutputs.map((output) => ({
      name: path.basename(output.finalPath),
      backup: output.backupPath ? path.relative(transaction.transactionDir, output.backupPath) : null,
    })),
  };
  // (whole or not at all: written beside it, then renamed over it)
  const file = path.join(transaction.transactionDir, TRANSACTION_RECORD);
  const temporary = `${file}.tmp-${process.pid}`;
  const descriptor = fs.openSync(temporary, "w", 0o600);
  try {
    fs.writeSync(descriptor, JSON.stringify(record));
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  fs.renameSync(temporary, file);
};

const readTransactionRecord = (transactionDir) => {
  try {
    const record = JSON.parse(fs.readFileSync(path.join(transactionDir, TRANSACTION_RECORD), "utf8"));
    const named = (value) => typeof value === "string" && value && path.basename(value) === value;
    if (record?.version !== 1 || !["building", "promoting", "committed"].includes(record.phase) ||
        !named(record.pdf) || !Array.isArray(record.outputs) ||
        !record.outputs.every((output) => named(output?.name) &&
          (output.backup === null || /^backup[/\\]\d+\.backup$/.test(String(output.backup))))) return null;
    return record;
  } catch {
    return null;
  }
};

// "ended", "running", or "unknown" (another computer's, or not identified).
const ownerState = (owner) => {
  if (!Number.isInteger(owner?.pid) || owner.pid <= 0 || !Number.isFinite(owner.startedAt) ||
      typeof owner.token !== "string") return "unknown";
  if (owner.host !== os.hostname()) return "unknown";
  if (owner.pid === process.pid) return owner.token === processToken ? "running" : "ended";
  if (!pidAlive(owner.pid)) return "ended";
  // the pid runs: the owner only if it started when the owner did
  const started = processStartTime(owner.pid);
  if (!Number.isFinite(started)) return "unknown";
  return Math.abs(started - owner.startedAt) > START_TOLERANCE_MS ? "ended" : "running";
};

// The last time anything in the folder changed.
const lastChange = (dirPath) => {
  let latest = 0;
  const pending = [dirPath];
  for (let visited = 0; pending.length && visited < 10_000; visited += 1) {
    const current = pending.pop();
    let stats;
    try { stats = fs.lstatSync(current); } catch { continue; }
    latest = Math.max(latest, stats.mtimeMs);
    if (!stats.isDirectory()) continue;
    try {
      for (const name of fs.readdirSync(current)) pending.push(path.join(current, name));
    } catch { /* unreadable: its own times count */ }
  }
  return latest;
};

const sameBytes = (left, right) => {
  try {
    const a = fs.lstatSync(left);
    const b = fs.lstatSync(right);
    if (!a.isFile() || !b.isFile() || a.isSymbolicLink() || b.isSymbolicLink() || a.size !== b.size) return false;
    return fs.readFileSync(left).equals(fs.readFileSync(right));
  } catch {
    return false;
  }
};

const removeIfEmpty = (dirPath) => {
  try {
    if (fs.readdirSync(dirPath).length === 0) fs.rmdirSync(dirPath);
  } catch {
    // gone already, or something is still in it
  }
};

// Removes the copies in `dirPath` that some file of `outputDir` still holds.
const dropDuplicatedCopies = (dirPath, outputDir) => {
  let entries = [];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  const finals = fs.readdirSync(outputDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(?:pdf|synctex(?:\.gz)?)$/i.test(entry.name))
    .map((entry) => path.join(outputDir, entry.name));
  for (const entry of entries) {
    const copy = path.join(dirPath, entry.name);
    if (entry.isFile() && finals.some((final) => sameBytes(copy, final))) fs.unlinkSync(copy);
  }
  removeIfEmpty(dirPath);
};

const settleAbandonedTransaction = (outputDir, transactionDir) => {
  const record = readTransactionRecord(transactionDir);
  const staged = path.join(transactionDir, "output");
  const owner = record ? ownerState(record.owner) : "unknown";
  if (owner === "running") return;
  if (owner === "unknown") {
    if (Date.now() - lastChange(transactionDir) < UNRECORDED_TRANSACTION_AGE_MS) return;
    removeDirectory(staged);
    dropDuplicatedCopies(path.join(transactionDir, "backup"), outputDir);
    dropDuplicatedCopies(path.join(transactionDir, "discarded"), outputDir);
    if (!lstatOrNull(path.join(transactionDir, "backup")) && !lstatOrNull(path.join(transactionDir, "discarded"))) {
      try { fs.rmSync(path.join(transactionDir, TRANSACTION_RECORD), { force: true }); } catch {}
    }
    removeIfEmpty(transactionDir);
    return;
  }
  const recordedAt = lstatOrNull(path.join(transactionDir, TRANSACTION_RECORD))?.mtimeMs ?? Infinity;
  const finalOf = (name) => path.join(outputDir, name);
  const backupOf = (output) => (output.backup ? path.join(transactionDir, output.backup) : null);
  let committed = record.phase === "committed";
  if (record.phase === "promoting") {
    // The PDF is the commit point: it left the staging folder for its place.
    const pdf = record.outputs.find((output) => output.name === record.pdf);
    const pdfBackup = pdf ? backupOf(pdf) : null;
    const finalPdf = lstatOrNull(finalOf(record.pdf));
    committed = !lstatOrNull(path.join(staged, record.pdf)) && Boolean(finalPdf) &&
      (!pdfBackup || !lstatOrNull(pdfBackup) || !sameBytes(pdfBackup, finalOf(record.pdf)));
    if (!committed) {
      let kept = false;
      for (const output of record.outputs) {
        const backup = backupOf(output);
        const final = finalOf(output.name);
        const finalStats = lstatOrNull(final);
        // written after this Build recorded its promotion: not its own, kept
        if (finalStats && finalStats.mtimeMs > recordedAt) {
          kept = true;
          continue;
        }
        if (backup && lstatOrNull(backup)) {
          if (!sameBytes(backup, final)) fs.renameSync(backup, final);
        } else if (!backup && output.name !== record.pdf && finalStats &&
            !lstatOrNull(path.join(staged, output.name))) {
          // A SyncTeX this Build had moved in beside the old PDF: its own output.
          fs.unlinkSync(final);
        }
      }
      // What promotion moved aside is in the backups just put back.
      if (!kept) removeDirectory(path.join(transactionDir, "discarded"));
    }
  }
  if (committed) {
    removeDirectory(transactionDir);
    return;
  }
  removeDirectory(staged);
  for (const output of record.outputs) {
    const backup = backupOf(output);
    if (backup && sameBytes(backup, finalOf(output.name))) fs.unlinkSync(backup);
  }
  removeIfEmpty(path.join(transactionDir, "backup"));
  dropDuplicatedCopies(path.join(transactionDir, "discarded"), outputDir);
  if (!lstatOrNull(path.join(transactionDir, "backup")) && !lstatOrNull(path.join(transactionDir, "discarded"))) {
    removeDirectory(transactionDir);
  }
};

const settleAbandonedTransactions = (outputDir) => {
  let entries = [];
  try {
    entries = fs.readdirSync(outputDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\.tex64-build-[a-z0-9_-]+$/i.test(entry.name)) continue;
    const transactionDir = path.join(outputDir, entry.name);
    if (activeTransactionDirs.has(transactionDir)) continue;
    try {
      settleAbandonedTransaction(outputDir, transactionDir);
    } catch (error) {
      console.warn("[build] Could not settle a Build left unfinished:", error?.message ?? error);
    }
  }
};

const removeDirectory = (dirPath) => {
  if (!dirPath) return;
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch (error) {
    console.warn("[build] Failed to remove staged PDF output:", error?.message ?? error);
  }
};

const lstatOrNull = (filePath) => {
  try {
    return fs.lstatSync(filePath);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
};

const assertRegularWorkspaceFile = ({ filePath, rootRealPath, label }) => {
  const stats = lstatOrNull(filePath);
  if (!stats) return null;
  if (!stats.isFile() || stats.isSymbolicLink()) {
    throw new Error(`The existing ${label} output is not a regular workspace file.`);
  }
  const realPath = resolveRealPath(filePath);
  if (!realPath || !isPathWithinRoot(rootRealPath, realPath)) {
    throw new Error(`The existing ${label} output is outside the current workspace.`);
  }
  return { stats, realPath };
};

const sameFileIdentity = (left, right) => {
  const leftInode = Number(left?.ino);
  const rightInode = Number(right?.ino);
  if (!(leftInode > 0) || !(rightInode > 0)) return false;
  return Number(left?.dev) === Number(right?.dev) && leftInode === rightInode;
};

const recordedFileIdentityMatches = (current, recorded) => {
  const currentInode = Number(current?.ino);
  const recordedInode = Number(recorded?.ino);
  // Some Windows/network filesystems do not expose a useful inode. Realpath
  // and boundary checks still apply there; only skip the replacement signal.
  if (!(currentInode > 0) || !(recordedInode > 0)) return true;
  return sameFileIdentity(current, recorded);
};

const assertTransactionDirectories = (transaction, { requireStaging = true } = {}) => {
  const currentOutputDirRealPath = resolveRealPath(transaction.outputDir);
  const currentTransactionDirRealPath = resolveRealPath(transaction.transactionDir);
  if (
    currentOutputDirRealPath !== transaction.outputDirRealPath ||
    currentTransactionDirRealPath !== transaction.transactionDirRealPath ||
    !isPathWithinRoot(transaction.outputDirRealPath, currentTransactionDirRealPath)
  ) {
    throw new Error("The PDF output directory changed during the build.");
  }
  const currentOutputDirStats = fs.statSync(transaction.outputDir);
  const currentTransactionDirStats = fs.statSync(transaction.transactionDir);
  if (
    !recordedFileIdentityMatches(currentOutputDirStats, transaction.outputDirIdentity) ||
    !recordedFileIdentityMatches(currentTransactionDirStats, transaction.transactionDirIdentity)
  ) {
    throw new Error("The PDF output directory was replaced during the build.");
  }
  if (!requireStaging) return;
  const currentStagingDirRealPath = resolveRealPath(transaction.stagingDir);
  if (
    currentStagingDirRealPath !== transaction.stagingDirRealPath ||
    !isPathWithinRoot(currentTransactionDirRealPath, currentStagingDirRealPath) ||
    !recordedFileIdentityMatches(
      fs.statSync(transaction.stagingDir),
      transaction.stagingDirIdentity,
    )
  ) {
    throw new Error("The staged PDF output directory changed during the build.");
  }
};

const moveCurrentOutputAside = (transaction, filePath, label) => {
  const stats = lstatOrNull(filePath);
  if (!stats) return;
  if (stats.isDirectory()) {
    throw new Error(`The current ${label} output is not replaceable.`);
  }
  const discardedDir = path.join(transaction.transactionDir, "discarded");
  fs.mkdirSync(discardedDir, { recursive: true });
  const discardedPath = path.join(
    discardedDir,
    `${label.replace(/[^a-z0-9.-]+/gi, "-")}-${transaction.discardSequence++}`,
  );
  fs.renameSync(filePath, discardedPath);
};

const restorePdfOutputTransaction = (transaction) => {
  if (!transaction || transaction.committed || transaction.restored) return;
  // latexmk may delete or corrupt the staging subdirectory on failure. The
  // independent backup lives beside it, so rollback must not depend on the
  // staging directory still existing.
  assertTransactionDirectories(transaction, { requireStaging: false });
  const failures = [];
  // SyncTeX is restored first and the PDF last. Restoring the PDF is the
  // visible rollback commit point, matching the ordering used for promotion.
  for (const output of transaction.trackedOutputs) {
    try {
      if (path.dirname(output.finalPath) !== transaction.outputDir) {
        throw new Error("The recorded output path escaped its document directory.");
      }
      if (output.backupPath) {
        const backupStats = lstatOrNull(output.backupPath);
        const backupRealPath = resolveRealPath(output.backupPath);
        if (
          !backupStats?.isFile() ||
          backupStats.isSymbolicLink() ||
          !backupRealPath ||
          !isPathWithinRoot(transaction.transactionDirRealPath, backupRealPath)
        ) {
          throw new Error(`The ${output.label} backup is unavailable.`);
        }
        const currentStats = lstatOrNull(output.finalPath);
        if (currentStats?.isDirectory()) {
          throw new Error(`The current ${output.label} output is not replaceable.`);
        }
        // backupPath and finalPath share outputDir's filesystem. rename is the
        // atomic rollback operation and replaces a partial file or symlink
        // without following it.
        fs.renameSync(output.backupPath, output.finalPath);
      } else {
        moveCurrentOutputAside(transaction, output.finalPath, output.label);
      }
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new Error(
      `Could not restore the last-good PDF output: ${
        failures[0]?.message ?? "unknown rollback error"
      }`,
    );
  }
  transaction.restored = true;
};

const recreateRecordedOutputDirectories = ({ expectedPdfPath, outputDir, rootPath, stagingDir }) => {
  const flsPath = expectedPdfPath.replace(/\.pdf$/i, ".fls");
  let content = "";
  try {
    content = fs.readFileSync(flsPath, "utf8");
  } catch {
    return;
  }
  let recordedWorkingDirectory = rootPath;
  for (const line of content.split(/\r?\n/)) {
    if (line.startsWith("PWD ")) {
      const value = line.slice(4).trim();
      if (value && path.isAbsolute(value)) recordedWorkingDirectory = value;
      continue;
    }
    if (!line.startsWith("OUTPUT ")) continue;
    const value = line.slice(7).trim();
    if (!value) continue;
    const absoluteOutputPath = path.isAbsolute(value)
      ? path.resolve(value)
      : path.resolve(recordedWorkingDirectory, value);
    const relativeOutputPath = path.relative(outputDir, absoluteOutputPath);
    if (
      !relativeOutputPath ||
      path.isAbsolute(relativeOutputPath) ||
      relativeOutputPath === ".." ||
      relativeOutputPath.startsWith(`..${path.sep}`)
    ) {
      continue;
    }
    const relativeParent = path.dirname(relativeOutputPath);
    if (relativeParent === ".") continue;
    fs.mkdirSync(path.join(stagingDir, relativeParent), { recursive: true });
  }
};

const recreateSourceDirectoryLayout = ({ sourceDir, stagingDir }) => {
  const pending = [{ absolutePath: sourceDir, relativePath: "" }];
  let createdCount = 0;
  while (pending.length > 0) {
    const current = pending.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(current.absolutePath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (
        !entry.isDirectory() ||
        IGNORED_SOURCE_DIRECTORIES.has(entry.name) ||
        entry.name.startsWith(".tex64-build-")
      ) {
        continue;
      }
      const relativePath = current.relativePath
        ? path.join(current.relativePath, entry.name)
        : entry.name;
      fs.mkdirSync(path.join(stagingDir, relativePath), { recursive: true });
      createdCount += 1;
      if (createdCount > MAX_STAGED_SOURCE_DIRECTORIES) {
        throw new Error("The document contains too many source directories to stage safely.");
      }
      pending.push({
        absolutePath: path.join(current.absolutePath, entry.name),
        relativePath,
      });
    }
  }
};

module.exports = (BuildService) => {
  BuildService.prototype.pdfOutputPaths = function (pdfPath) {
    return [...SYNC_OUTPUT_SUFFIXES.map((suffix) => pdfPath.replace(/\.pdf$/i, suffix)), pdfPath];
  };

  /**
   * Compile every Build into a sibling staging directory. Besides preserving
   * a last-good PDF, this keeps the successful PDF, SyncTeX and recorder files
   * together long enough to copy one immutable cache generation before the
   * transaction is discarded. The first Build uses the same path even when
   * there is no output to back up.
   */
  BuildService.prototype.beginPdfOutputTransaction = function (
    rootPath,
    expectedPdfPath,
    extraArgs = [],
    mainFileName = "main.tex",
    options = {},
  ) {
    const rootRealPath = resolveRealPath(rootPath);
    const outputDir = path.dirname(expectedPdfPath);
    if (!rootRealPath || !isPathWithinRoot(path.resolve(rootPath), outputDir)) {
      throw new Error("The PDF output directory is outside the current workspace.");
    }
    // A valid custom outDir may not exist before its first Build. Its nearest
    // existing ancestor was checked by profile normalization; create it, then
    // prove the resulting real directory still belongs to this workspace.
    fs.mkdirSync(outputDir, { recursive: true });
    const outputDirRealPath = resolveRealPath(outputDir);
    if (!outputDirRealPath || !isPathWithinRoot(rootRealPath, outputDirRealPath)) {
      throw new Error("The PDF output directory is outside the current workspace.");
    }
    const existingPdf = assertRegularWorkspaceFile({
      filePath: expectedPdfPath,
      rootRealPath,
      label: "PDF",
    });

    settleAbandonedTransactions(path.resolve(outputDir));
    const transactionDir = fs.mkdtempSync(path.join(outputDir, ".tex64-build-"));
    activeTransactionDirs.add(path.resolve(transactionDir));
    const stagingDir = path.join(transactionDir, "output");
    const backupDir = path.join(transactionDir, "backup");
    fs.mkdirSync(stagingDir);
    fs.mkdirSync(backupDir);
    const outDir = path.relative(path.resolve(rootPath), stagingDir);
    if (!outDir || path.isAbsolute(outDir) || outDir.startsWith(`..${path.sep}`) || outDir === "..") {
      removeDirectory(transactionDir);
      throw new Error("Could not create a safe staged PDF output directory.");
    }
    const trackedOutputs = [];
    try {
      const expectedPdfResolved = path.resolve(expectedPdfPath);
      const candidateOutputs = [
        ...SYNC_OUTPUT_SUFFIXES.map((suffix) => ({
          finalPath: expectedPdfResolved.replace(/\.pdf$/i, suffix),
          label: suffix === ".synctex.gz" ? "SyncTeX-gzip" : "SyncTeX",
        })),
        { finalPath: expectedPdfResolved, label: "PDF" },
      ];
      for (let index = 0; index < candidateOutputs.length; index += 1) {
        const output = candidateOutputs[index];
        const existing = assertRegularWorkspaceFile({
          filePath: output.finalPath,
          rootRealPath,
          label: output.label,
        });
        let backupPath = null;
        if (existing) {
          backupPath = path.join(backupDir, `${index}.backup`);
          fs.copyFileSync(output.finalPath, backupPath, fs.constants.COPYFILE_EXCL);
          const backupStats = fs.lstatSync(backupPath);
          if (
            !backupStats.isFile() ||
            backupStats.isSymbolicLink() ||
            sameFileIdentity(existing.stats, backupStats)
          ) {
            throw new Error(`Could not create an independent ${output.label} backup.`);
          }
        }
        trackedOutputs.push({ ...output, backupPath });
      }
      const sourceDir = path.dirname(path.resolve(rootPath, mainFileName));
      const sourceDirRealPath = resolveRealPath(sourceDir);
      if (!sourceDirRealPath || !isPathWithinRoot(rootRealPath, sourceDirRealPath)) {
        throw new Error("The document source directory is outside the current workspace.");
      }
      recreateSourceDirectoryLayout({ sourceDir: sourceDirRealPath, stagingDir });
      recreateRecordedOutputDirectories({
        expectedPdfPath,
        outputDir: outputDirRealPath,
        rootPath: rootRealPath,
        stagingDir,
      });
      seedStagedAuxiliaries({
        outputDir: outputDirRealPath,
        stagingDir,
        stem: path.basename(expectedPdfPath).replace(/\.pdf$/i, ""),
      });
      seedLatexmkHistory({
        rootPath: path.resolve(rootPath),
        rootRealPath,
        stagingDir,
        stem: path.basename(expectedPdfPath).replace(/\.pdf$/i, ""),
        seed: options?.latexmkHistorySeed,
      });
    } catch (error) {
      removeDirectory(transactionDir);
      activeTransactionDirs.delete(path.resolve(transactionDir));
      throw error;
    }
    const transaction = {
      rootPath: path.resolve(rootPath),
      rootRealPath,
      outputDir: path.resolve(outputDir),
      outputDirRealPath,
      outputDirIdentity: fs.statSync(outputDir),
      transactionDir,
      transactionDirRealPath: fs.realpathSync(transactionDir),
      transactionDirIdentity: fs.statSync(transactionDir),
      stagingDir,
      stagingDirRealPath: fs.realpathSync(stagingDir),
      stagingDirIdentity: fs.statSync(stagingDir),
      outDir,
      extraArgs: stripOutDirFromLatexmkArgs(extraArgs),
      finalPdfPath: path.resolve(expectedPdfPath),
      trackedOutputs,
      discardSequence: 0,
      committed: false,
      restored: false,
    };
    try {
      writeTransactionRecord(transaction, "building");
    } catch (error) {
      removeDirectory(transactionDir);
      activeTransactionDirs.delete(path.resolve(transactionDir));
      throw error;
    }
    return transaction;
  };

  BuildService.prototype.promotePdfOutput = function (transaction, stagedPdfPath) {
    if (!transaction) {
      return stagedPdfPath;
    }
    const stagingDir = path.resolve(transaction.stagingDir);
    const resolvedPdfPath = path.resolve(stagedPdfPath);
    assertTransactionDirectories(transaction);
    if (!isPathWithinRoot(stagingDir, resolvedPdfPath)) {
      throw new Error("The staged PDF output escaped its build directory.");
    }
    const relativePdfPath = path.relative(stagingDir, resolvedPdfPath);
    if (
      !relativePdfPath ||
      path.isAbsolute(relativePdfPath) ||
      relativePdfPath.startsWith("..") ||
      path.dirname(relativePdfPath) !== "."
    ) {
      throw new Error("The staged PDF output path is invalid.");
    }
    const finalPdfPath = path.resolve(transaction.outputDir, relativePdfPath);
    if (
      !isPathWithinRoot(transaction.outputDir, finalPdfPath) ||
      finalPdfPath !== transaction.finalPdfPath
    ) {
      throw new Error("The final PDF output escaped its document directory.");
    }
    const stagedStats = fs.lstatSync(resolvedPdfPath);
    if (!stagedStats.isFile() || stagedStats.isSymbolicLink() || stagedStats.size === 0) {
      throw new Error("The staged PDF output is not a non-empty regular file.");
    }

    const finalStats = lstatOrNull(finalPdfPath);
    if (finalStats) {
      if (!finalStats.isFile() || finalStats.isSymbolicLink()) {
        throw new Error("The final PDF output changed during the build.");
      }
    }

    // SyncTeX is committed first and the PDF last. The final rename is the
    // visible commit point: until it succeeds, Code and AI keep reading the
    // previous PDF at the exact same path. If latexmk already removed that
    // path, discardPdfOutputTransaction restores the independent backup on
    // every non-committed exit (and the next Build, for a killed one).
    try {
      writeTransactionRecord(transaction, "promoting");
    } catch {
      // (left "building": a killed promotion then keeps the backups it differs from)
    }
    for (const suffix of SYNC_OUTPUT_SUFFIXES) {
      const stagedSyncPath = resolvedPdfPath.replace(/\.pdf$/i, suffix);
      const finalSyncPath = finalPdfPath.replace(/\.pdf$/i, suffix);
      const stagedSyncStats = lstatOrNull(stagedSyncPath);
      if (!stagedSyncStats) {
        // Do not leave an old SyncTeX map paired with the new paper.
        moveCurrentOutputAside(transaction, finalSyncPath, "stale-synctex");
        continue;
      }
      if (!stagedSyncStats.isFile() || stagedSyncStats.isSymbolicLink()) {
        throw new Error("The staged SyncTeX output is not a regular file.");
      }
      const currentSyncStats = lstatOrNull(finalSyncPath);
      if (currentSyncStats && (!currentSyncStats.isFile() || currentSyncStats.isSymbolicLink())) {
        throw new Error("The final SyncTeX output changed during the build.");
      }
      fs.renameSync(stagedSyncPath, finalSyncPath);
    }
    fs.renameSync(resolvedPdfPath, finalPdfPath);
    transaction.committed = true;
    try {
      writeTransactionRecord(transaction, "committed");
    } catch {
      // (the next Build finds the PDF moved in and takes it as committed)
    }
    carryBackStagedAuxiliaries({
      outputDir: path.dirname(finalPdfPath),
      stagingDir,
      stem: path.basename(finalPdfPath).replace(/\.pdf$/i, ""),
    });
    return finalPdfPath;
  };

  BuildService.prototype.discardPdfOutputTransaction = function (transaction) {
    if (!transaction) return;
    try {
      restorePdfOutputTransaction(transaction);
    } catch (error) {
      // Preserve the transaction directory and its independent backups for
      // manual recovery if the output directory itself was replaced or became
      // unwritable. Silent cleanup here would destroy the last known-good copy.
      console.error("[build] Failed to restore last-good PDF output:", error?.message ?? error);
      throw error;
    } finally {
      // (a folder kept for its backups is this process's own until it ends)
      if (transaction.transactionDir) activeTransactionDirs.delete(path.resolve(transaction.transactionDir));
    }
    removeDirectory(transaction.transactionDir ?? transaction.stagingDir);
  };
};
