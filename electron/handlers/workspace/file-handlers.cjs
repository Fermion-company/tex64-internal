const { writeProjectFile } = require("../../services/project-file-writes.cjs");
const { mainText } = require("../../services/main-text.cjs");
const {
  looksBinary,
  MAX_EXTENDED_TEXT_FILE_BYTES,
  readUnknownTextFile,
} = require("../../services/text-file-types.cjs");
const crypto = require("crypto");
const { isUtf8 } = require("node:buffer");
const { readFileUpTo } = require("../../services/bounded-file-read.cjs");
const path = require("path");
const { canonicalPath, fileIdentity, relativeIdentity } = require("../../services/file-identity.cjs");

// How long "Show in Finder" for a recovery file waits for another process's
// save of the same file (handleRevealKeptCopy).
const REVEAL_KEPT_COPY_WAIT_MS = 15_000;

const createWorkspaceFileHandlers = (ctx) => {
  const {
    fs,
    dialog,
    workspace,
    formatterService,
    sendToRenderer,
    sendIssues,
    WorkspaceError,
    state,
    userSettings,

    IMAGE_MIME_TYPES,
    getFileExtension,
    isTextFilePath,
    isExtendedTextFilePath,
    isImageFilePath,
    isPdfFilePath,

    sendWorkspace,
    updateWorkspaceIfNeeded,
    requestIndex,
    ensureWorkspace,
    resolveWorkspacePath,
    openInTerminal,
    revealInFinder,
    withWorkspaceMutation = async (operation) => operation(),
    beforeUserSave = () => {},
  } = ctx;

  const hashText = (content) =>
    crypto.createHash("sha256").update(content, "utf8").digest("hex");
  const localFileMutationTails = new Map();

  const requestIdentity = (options = {}) => {
    const requestedGeneration = Number.isSafeInteger(options.workspaceGeneration)
      ? options.workspaceGeneration
      : null;
    const activeGeneration = Number.isSafeInteger(state?.workspaceGeneration)
      ? state.workspaceGeneration
      : null;
    return {
      workspaceGeneration: requestedGeneration ?? activeGeneration,
      workspaceId:
        typeof options.workspaceId === "string" && options.workspaceId.trim()
          ? options.workspaceId.trim()
          : typeof state?.workspaceId === "string" && state.workspaceId.trim()
            ? state.workspaceId.trim()
            : null,
    };
  };

  const identityPayload = (identity) => ({
    ...(Number.isSafeInteger(identity?.workspaceGeneration)
      ? { workspaceGeneration: identity.workspaceGeneration }
      : {}),
    ...(identity?.workspaceId ? { workspaceId: identity.workspaceId } : {}),
  });

  const workspaceRequestIsCurrent = (rootPath, identity) => {
    if (ensureWorkspace() !== rootPath) return false;
    if (
      Number.isSafeInteger(identity?.workspaceGeneration) &&
      Number.isSafeInteger(state?.workspaceGeneration) &&
      identity.workspaceGeneration !== state.workspaceGeneration
    ) {
      return false;
    }
    if (
      identity?.workspaceId &&
      typeof state?.workspaceId === "string" &&
      state.workspaceId &&
      identity.workspaceId !== state.workspaceId
    ) {
      return false;
    }
    return true;
  };

  // Keep each read/check/write sequence indivisible. Atomic rename
  // prevents truncation, but without this queue two valid CAS reads can still
  // both pass and the later write can erase the earlier one.
  const withFileMutation = async (rootPath, relativePath, operation, options) => {
    const workspaceRoot =
      typeof workspace.getRootPath === "function" ? workspace.getRootPath() : ensureWorkspace();
    if (workspaceRoot !== rootPath) {
      const error = new Error("The workspace changed before the file operation started.");
      error.code = "STALE_WORKSPACE";
      throw error;
    }
    if (typeof workspace.withFileMutation === "function") {
      return workspace.withFileMutation(relativePath, operation, options);
    }
    const key = canonicalPath(resolveWorkspacePath?.(relativePath) ?? path.resolve(rootPath, relativePath));
    const previous = localFileMutationTails.get(key) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(operation);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    localFileMutationTails.set(key, tail);
    try {
      return await run;
    } finally {
      if (localFileMutationTails.get(key) === tail) localFileMutationTails.delete(key);
    }
  };

  const mutateCapturedWorkspace = (rootPath, identity, operation, mutation = undefined) =>
    withWorkspaceMutation(async () => {
      if (!workspaceRequestIsCurrent(rootPath, identity)) {
        const error = new Error("The workspace changed before the operation finished.");
        error.code = "STALE_WORKSPACE";
        throw error;
      }
      return operation();
    }, mutation);

  const handleOpenFile = async (relativePath, {
    buildPreview, isCurrent = () => true, openRequestId, previewRequestId,
  } = {}) => {
    const request = {
      ...(Number.isSafeInteger(previewRequestId) && { previewRequestId }),
      ...(Number.isSafeInteger(openRequestId) && { openRequestId }),
    };
    const reply = (payload) => sendToRenderer("openFileResult", { ...payload, ...request });
    const rootPath = ensureWorkspace();
    if (!rootPath) {
      reply({
        path: relativePath,
        error: "No workspace is selected.",
      });
      return;
    }
    const identity = requestIdentity();
    await updateWorkspaceIfNeeded(rootPath);
    if (!workspaceRequestIsCurrent(rootPath, identity)) return;
    // Recovery files an interrupted save left that could not be settled
    // (the editor says the last save did not finish).
    const keptCopies = [];
    const sendOpenResult = (payload) => {
      if (!workspaceRequestIsCurrent(rootPath, identity) || !isCurrent()) return false;
      if (keptCopies.length && !payload.error) payload.keptCopies = [...new Set(keptCopies)];
      // Keep the requested spelling for matching the pending IPC request.
      // Text buffers and the queues that protect them use the underlying file.
      if (payload.kind === "text" && typeof workspace.resolvePath === "function") {
        payload.fileIdentity = relativeIdentity(rootPath, fileIdentity(workspace, relativePath));
      }
      reply(payload);
      return true;
    };
    try {
      if (isPdfFilePath(relativePath)) {
        const data = await workspace.readBinaryFile(relativePath, { keptCopies });
        sendOpenResult({
          path: relativePath,
          kind: "pdf",
          mimeType: "application/pdf",
          data: data.toString("base64"),
          ...(buildPreview ? { buildPreview } : {}),
        });
        return;
      }
      if (isImageFilePath(relativePath)) {
        const data = await workspace.readBinaryFile(relativePath, { keptCopies });
        const ext = getFileExtension(relativePath);
        sendOpenResult({
          path: relativePath,
          kind: "image",
          mimeType: IMAGE_MIME_TYPES.get(ext) || "image/*",
          data: data.toString("base64"),
        });
        return;
      }
      if (!isTextFilePath(relativePath) && !isExtendedTextFilePath(relativePath)) {
        const content = await readUnknownTextFile(workspace.resolvePath(relativePath));
        sendOpenResult(content === null
          ? { path: relativePath, kind: "unsupported" }
          : { path: relativePath, kind: "text", content, languageId: "plaintext" });
        return;
      }
      if (isExtendedTextFilePath(relativePath) && !isTextFilePath(relativePath)) {
        await workspace.recoverFile?.(relativePath, { keptCopies });
        const data = await readFileUpTo(workspace.resolvePath(relativePath), MAX_EXTENDED_TEXT_FILE_BYTES);
        if (data === null) {
          sendOpenResult({
            path: relativePath,
            error: "File is too large to open in the editor (max 10MB).",
          });
          return;
        }
        if (looksBinary(data)) {
          sendOpenResult({ path: relativePath, kind: "unsupported" });
          return;
        }
        if (!isUtf8(data)) throw new Error(WorkspaceError.invalidEncoding);
        sendOpenResult({
          path: relativePath,
          content: data.toString("utf8"),
          kind: "text",
        });
        return;
      }
      const content = await workspace.readFile(relativePath, { requireUtf8: true, keptCopies });
      sendOpenResult({ path: relativePath, content, kind: "text" });
    } catch (error) {
      sendOpenResult({ path: relativePath, error: error.message });
    }
  };

  const handleFilePreview = async (requestId, relativePath) => {
    const rootPath = ensureWorkspace();
    if (!requestId || typeof requestId !== "string") {
      return;
    }
    if (!rootPath) {
      sendToRenderer("file:previewResult", {
        requestId,
        ok: false,
        error: "No workspace is selected.",
      });
      return;
    }
    const identity = requestIdentity();
    const reply = (payload) =>
      sendToRenderer("file:previewResult", { requestId, ...payload });
    const replyStale = () =>
      reply({
        ok: false,
        stale: true,
        path: relativePath,
        error: "The workspace changed.",
      });
    await updateWorkspaceIfNeeded(rootPath);
    if (!workspaceRequestIsCurrent(rootPath, identity)) {
      replyStale();
      return;
    }
    // PDFs are allowed through so the renderer can rasterize the first page
    // into a hover thumbnail (LaTeX figures are very often PDF).
    const isPdfPreview = isPdfFilePath(relativePath);
    if (!isImageFilePath(relativePath) && !isPdfPreview) {
      reply({
        ok: false,
        path: relativePath,
        error: "Cannot preview this format.",
      });
      return;
    }
    try {
      const maxBytes = isPdfPreview ? 5 * 1024 * 1024 : 2 * 1024 * 1024;
      await workspace.recoverFile?.(relativePath);
      const data = await readFileUpTo(workspace.resolvePath(relativePath), maxBytes);
      if (!workspaceRequestIsCurrent(rootPath, identity)) {
        replyStale();
        return;
      }
      if (data === null) {
        reply({
          ok: false,
          path: relativePath,
          error: isPdfPreview ? "PDF is too large (max 5MB)." : "Image is too large (max 2MB).",
        });
        return;
      }
      const ext = getFileExtension(relativePath);
      reply({
        ok: true,
        path: relativePath,
        mimeType: isPdfPreview ? "application/pdf" : IMAGE_MIME_TYPES.get(ext) || "image/*",
        data: data.toString("base64"),
      });
    } catch (error) {
      if (!workspaceRequestIsCurrent(rootPath, identity)) replyStale();
      else reply({ ok: false, path: relativePath, error: error.message });
    }
  };

  /**
   * Hands a workspace file to a caller that cannot read the disk itself — the
   * AI mode webview, which shows the built PDF. Bounded, and only for formats
   * a viewer displays; source files go through the text paths.
   */
  const MAX_FILE_BYTES_RESULT = 32 * 1024 * 1024;
  const VIEWABLE_BYTE_FORMATS = new Set(["pdf", "png", "jpg", "jpeg"]);

  // Files the reader drops into the AI conversation land here, next to the
  // document, so the agent can \\includegraphics or read them in later turns.
  const ATTACHMENT_DIRECTORY = "assets";
  const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
  const ATTACHMENT_EXTENSIONS = new Set([
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "pdf",
    "csv", "tsv", "txt", "md", "json", "xlsx", "xls", "tex", "bib", "dat",
  ]);

  const safeAttachmentName = (value) => {
    const base = path.basename(String(value ?? "").replace(/\\/g, "/")).trim();
    const cleaned = base
      .replace(/[\u0000-\u001f<>:"|?*]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.startsWith(".")) return null;
    return cleaned.length > 120 ? cleaned.slice(-120) : cleaned;
  };

  const handleImportAttachment = async (requestId, options = {}) => {
    if (!requestId || typeof requestId !== "string") return;
    const identity = requestIdentity(options);
    const documentMainFile =
      typeof options.documentMainFile === "string" && options.documentMainFile.trim()
        ? options.documentMainFile.trim().replace(/\\/g, "/").replace(/^\.\/+/, "")
        : "";
    const reply = (payload) =>
      sendToRenderer("file:importAttachmentResult", {
        requestId,
        ...identityPayload(identity),
        ...(documentMainFile ? { documentMainFile } : {}),
        ...payload,
      });
    const fail = (error, extra = {}) => reply({ ok: false, error, ...extra });
    const rootPath = ensureWorkspace();
    if (!rootPath) {
      fail("No workspace is selected.");
      return;
    }
    if (!workspaceRequestIsCurrent(rootPath, identity)) {
      fail("The workspace changed.", { stale: true });
      return;
    }
    const name = safeAttachmentName(options.name);
    if (!name) {
      fail("The file name is not usable.");
      return;
    }
    if (!ATTACHMENT_EXTENSIONS.has(getFileExtension(name))) {
      fail("This format cannot be attached.");
      return;
    }
    const data = typeof options.data === "string" ? options.data.replace(/\s+/g, "") : "";
    if (!data || !/^[A-Za-z0-9+/]+=*$/.test(data)) {
      fail("The file data is not usable.");
      return;
    }
    if (Buffer.byteLength(data, "base64") > MAX_ATTACHMENT_BYTES) {
      fail("The file is too large to attach (20 MB limit).");
      return;
    }
    const buffer = Buffer.from(data, "base64");
    if (buffer.length === 0) {
      fail("The file is empty.");
      return;
    }
    const digest = crypto.createHash("sha256").update(buffer).digest("hex");
    try {
      await updateWorkspaceIfNeeded(rootPath);
      const saved = await mutateCapturedWorkspace(rootPath, identity, async () => {
        const dot = name.lastIndexOf(".");
        const stem = dot > 0 ? name.slice(0, dot) : name;
        const extension = dot > 0 ? name.slice(dot) : "";
        let candidate = `${ATTACHMENT_DIRECTORY}/${name}`;
        for (let ordinal = 2; ordinal <= 1000; ordinal += 1) {
          const saved = await withFileMutation(rootPath, candidate, async () => {
            try {
              const existing = await workspace.readBinaryFile(candidate);
              return existing.length === buffer.length && crypto.createHash("sha256").update(existing).digest("hex") === digest
                ? { path: candidate, reused: true } : null;
            } catch (error) {
              if (error.code === "EISDIR") return null;
              if (error.code !== "ENOENT") throw error;
            }
            await writeProjectFile(resolveWorkspacePath(candidate), buffer, { exclusive: true });
            return { path: candidate, reused: false };
          });
          if (saved) {
            if (!saved.reused) await sendWorkspace(rootPath);
            return saved;
          }
          candidate = `${ATTACHMENT_DIRECTORY}/${stem}-${ordinal}${extension}`;
        }
        throw new Error(WorkspaceError.alreadyExists);
      });
      if (!workspaceRequestIsCurrent(rootPath, identity)) {
        fail("The workspace changed.", { stale: true });
        return;
      }
      reply({ ok: true, path: saved.path, reused: saved.reused, byteSize: buffer.length });
    } catch (error) {
      fail(error?.message || "Could not save the file.", !workspaceRequestIsCurrent(rootPath, identity) ? { stale: true } : {});
    }
  };

  const handleExportPdf = async (requestId, relativePath, options = {}) => {
    if (typeof requestId !== "string" || !requestId) return;
    const identity = requestIdentity(options);
    const reply = (payload) => sendToRenderer("file:exportPdfResult", {
      requestId, ...identityPayload(identity), documentMainFile: options.documentMainFile, ...payload,
    });
    const root = ensureWorkspace();
    try {
      if (!root || !workspaceRequestIsCurrent(root, identity)) throw new Error(mainText("The project has changed.", "プロジェクトが変更されています。"));
      if (typeof relativePath !== "string" || !relativePath.toLowerCase().endsWith(".pdf")) throw new Error(mainText("Choose a PDF.", "PDFを選んでください。"));
      const rootReal = fs.realpathSync(root);
      const source = fs.realpathSync(resolveWorkspacePath(relativePath));
      const relative = path.relative(rootReal, source);
      if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error(mainText("A PDF outside the project cannot be saved.", "プロジェクト外のPDFは保存できません。"));
      const bytes = await fs.promises.readFile(source);
      if (!bytes.subarray(0, 1024).includes(Buffer.from("%PDF-"))) throw new Error(mainText("The PDF could not be read.", "PDFを読み込めませんでした。"));
      const result = await dialog.showSaveDialog(state.mainWindow, {
        title: mainText("Save PDF", "PDFを保存"), defaultPath: path.basename(relativePath), filters: [{ name: "PDF", extensions: ["pdf"] }],
      });
      if (result.canceled || !result.filePath) { reply({ ok: false, cancelled: true }); return; }
      if (!workspaceRequestIsCurrent(root, identity)) throw new Error(mainText("The project has changed.", "プロジェクトが変更されています。"));
      await writeProjectFile(result.filePath, bytes, { projectRoot: rootReal });
      reply({ ok: true });
    } catch (error) { reply({ ok: false, error: error?.message || mainText("The PDF could not be saved.", "PDFを保存できませんでした。") }); }
  };

  const handleFileBytes = async (requestId, relativePath, options = {}) => {
    if (!requestId || typeof requestId !== "string") return;
    const identity = requestIdentity(options);
    const documentMainFile =
      typeof options.documentMainFile === "string" && options.documentMainFile.trim()
        ? options.documentMainFile.trim().replace(/\\/g, "/").replace(/^\.\/+/, "")
        : "";
    const reply = (payload) =>
      sendToRenderer("file:bytesResult", {
        requestId,
        path: relativePath,
        ...identityPayload(identity),
        ...(documentMainFile ? { documentMainFile } : {}),
        ...payload,
      });
    const fail = (error, extra = {}) => reply({ ok: false, error, ...extra });
    const rootPath = ensureWorkspace();
    if (!rootPath) {
      fail("No workspace is selected.");
      return;
    }
    if (!workspaceRequestIsCurrent(rootPath, identity)) {
      fail("The workspace changed.", { stale: true });
      return;
    }
    if (typeof relativePath !== "string" || !relativePath.trim()) {
      fail("No file was requested.");
      return;
    }
    const extension = getFileExtension(relativePath);
    if (!VIEWABLE_BYTE_FORMATS.has(extension)) {
      fail("Cannot read this format.");
      return;
    }
    try {
      // Resolve symlinks before exposing bytes to the webview. WorkspaceManager
      // deliberately permits ordinary project symlinks, but a viewer request
      // must not use one to escape the selected workspace. Stat before read so
      // the 32 MiB cap is also a memory bound, not merely a reply-size check.
      let safeAbsolutePath = null;
      if (
        typeof resolveWorkspacePath === "function" &&
        typeof fs?.realpathSync === "function" &&
        typeof fs?.statSync === "function"
      ) {
        const rootRealPath = fs.realpathSync(rootPath);
        const requestedRealPath = fs.realpathSync(resolveWorkspacePath(relativePath));
        const relativeRealPath = path.relative(rootRealPath, requestedRealPath);
        if (
          !relativeRealPath ||
          relativeRealPath.startsWith(`..${path.sep}`) ||
          relativeRealPath === ".." ||
          path.isAbsolute(relativeRealPath)
        ) {
          fail("The requested file is outside the workspace.");
          return;
        }
        const stats = fs.statSync(requestedRealPath);
        if (!stats.isFile()) {
          fail("The requested path is not a file.");
          return;
        }
        if (stats.size > MAX_FILE_BYTES_RESULT) {
          fail("File is too large to display.");
          return;
        }
        safeAbsolutePath = requestedRealPath;
      }
      const bytes =
        safeAbsolutePath && typeof fs?.promises?.readFile === "function"
          ? await fs.promises.readFile(safeAbsolutePath)
          : await workspace.readBinaryFile(relativePath);
      if (!workspaceRequestIsCurrent(rootPath, identity)) {
        fail("The workspace changed.", { stale: true });
        return;
      }
      if (bytes.byteLength > MAX_FILE_BYTES_RESULT) {
        fail("File is too large to display.");
        return;
      }
      reply({
        ok: true,
        byteSize: bytes.byteLength,
        mimeType:
          extension === "pdf"
            ? "application/pdf"
            : IMAGE_MIME_TYPES.get(extension) || "application/octet-stream",
        base64: bytes.toString("base64"),
      });
    } catch (error) {
      if (!workspaceRequestIsCurrent(rootPath, identity)) {
        fail("The workspace changed.", { stale: true });
      } else {
        fail(error instanceof Error ? error.message : "Could not read the file.");
      }
    }
  };

  const handleFileExcerpt = async (requestId, relativePath, options = {}) => {
    const rootPath = ensureWorkspace();
    const identity = requestIdentity(options);
    const reply = (payload) =>
      sendToRenderer("file:excerptResult", {
        requestId,
        path: relativePath,
        ...identityPayload(identity),
        ...payload,
      });
    if (!requestId || typeof requestId !== "string") {
      return;
    }
    if (!rootPath) {
      reply({ ok: false, error: "No workspace is selected." });
      return;
    }
    if (!workspaceRequestIsCurrent(rootPath, identity)) {
      reply({ ok: false, stale: true, error: "The workspace changed." });
      return;
    }
    await updateWorkspaceIfNeeded(rootPath);
    if (!isTextFilePath(relativePath) && !isExtendedTextFilePath(relativePath)) {
      reply({ ok: false, error: "Cannot excerpt this format." });
      return;
    }

    const lineNumber = Number.parseInt(options.line ?? "1", 10);
    const radius = Number.isFinite(options.radius)
      ? Math.min(180, Math.max(0, Math.floor(options.radius)))
      : 6;
    const maxLines = Number.isFinite(options.maxLines)
      ? Math.min(360, Math.max(1, Math.floor(options.maxLines)))
      : Math.min(2 * radius + 1, 25);
    const center = Number.isFinite(lineNumber) && lineNumber > 0 ? lineNumber : 1;

    try {
      const content = await workspace.readFile(relativePath, { requireUtf8: true });
      if (!workspaceRequestIsCurrent(rootPath, identity)) {
        reply({ ok: false, stale: true, error: "The workspace changed." });
        return;
      }
      const allLines = content.split(/\r?\n/);
      const total = allLines.length;
      const startLine = Math.max(1, center - radius);
      const endLine = Math.min(total, center + radius);
      let excerptLines = allLines.slice(startLine - 1, endLine);
      let truncated = false;
      if (excerptLines.length > maxLines) {
        excerptLines = excerptLines.slice(0, maxLines);
        truncated = true;
      }

      const maxBytes = 12_000;
      let joined = excerptLines.join("\n");
      if (Buffer.byteLength(joined, "utf8") > maxBytes) {
        const clipped = [];
        let currentBytes = 0;
        for (const line of excerptLines) {
          const nextBytes = Buffer.byteLength(`${line}\n`, "utf8");
          if (currentBytes + nextBytes > maxBytes) {
            truncated = true;
            break;
          }
          clipped.push(line);
          currentBytes += nextBytes;
        }
        excerptLines = clipped;
        joined = excerptLines.join("\n");
      }

      reply({
        ok: true,
        startLine,
        lines: excerptLines,
        contentHash: hashText(content),
        ...(truncated ? { truncated: true } : {}),
      });
    } catch (error) {
      reply({ ok: false, error: error.message });
    }
  };

  const handleSaveFile = async (relativePath, content, options = {}) => {
    const identity = requestIdentity(options);
    const rootPath = ensureWorkspace();
    if (!rootPath) {
      sendToRenderer("saveResult", {
        path: relativePath,
        ok: false,
        error: "No workspace is selected.",
      });
      return;
    }
    const checkedSave = typeof options.expectedContent === "string";
    try {
      // A missing file and a file that is no longer UTF-8 both differ from
      // any editor buffer.
      const readDisk = () => workspace.readFile(relativePath, { requireUtf8: true }).catch((error) => {
        if (error.code !== "ENOENT" && error.message !== WorkspaceError?.invalidEncoding) throw error;
        return null;
      });
      const expectedContent = checkedSave ? options.expectedContent : await readDisk();
      await updateWorkspaceIfNeeded(rootPath);
      const shouldFormat =
        options.format === true &&
        typeof relativePath === "string" &&
        relativePath.toLowerCase().endsWith(".tex");
      let finalContent = content ?? "";
      let formatError = null;
      if (shouldFormat) {
        const formatResult = await formatterService
          .formatContent(
            rootPath,
            relativePath,
            finalContent,
            options.formatSettings
          )
          .catch((error) => ({ ok: false, error: error?.message ?? String(error) }));
        if (formatResult.warning && !state.formatWarningShown) {
          state.formatWarningShown = true;
          const lower = formatResult.warning.toLowerCase();
          const isEnvMissing =
            (formatResult.warning.includes("not found") || lower.includes("not found")) &&
            lower.includes("latexindent");
          const issue = {
            severity: "warning",
            message: formatResult.warning,
            line: null,
            ...(isEnvMissing ? { action: "open-runtime" } : {}),
          };
          sendIssues(1, formatResult.warning, "info", [
            issue,
          ]);
        }
        if (formatResult.ok && typeof formatResult.content === "string") {
          finalContent = formatResult.content;
        } else {
          formatError = formatResult.error ?? "Formatting failed.";
          if (!state.formatWarningShown) {
            state.formatWarningShown = true;
            sendIssues(1, formatError, "info", [
              { severity: "warning", message: formatError, line: null },
            ]);
          }
        }
      }
      const checkDisk = async () => {
        const currentContent = await readDisk();
        if (currentContent !== expectedContent) {
          const error = new Error("The file changed on disk before this save completed. Your editor buffer was kept.");
          error.code = "FILE_SAVE_CONFLICT";
          error.currentContent = currentContent;
          throw error;
        }
        return currentContent;
      };
      await mutateCapturedWorkspace(rootPath, identity, () => withFileMutation(rootPath, relativePath, async () => {
        // WorkspaceManager resolves the absolute target synchronously when
        // writeFile is called. Re-check inside the per-file queue immediately
        // before that call so formatting/queue waits cannot retarget this save
        // into a newly selected workspace.
        if (!workspaceRequestIsCurrent(rootPath, identity)) {
          const error = new Error("The workspace changed before the file was saved.");
          error.code = "STALE_WORKSPACE";
          throw error;
        }
        const currentContent = await checkDisk();
        if (checkedSave) {
          try {
            beforeUserSave(rootPath, relativePath, currentContent);
          } catch {
            // Bookkeeping for Axiom only; the save goes ahead.
          }
        }
        await workspace.writeFile(relativePath, finalContent);
      // Only a save that checks the disk first may run during an in-process
      // Axiom turn: Axiom may have written this file since the editor last
      // saved it.
      }), checkedSave ? { kind: "save" } : undefined);
      sendToRenderer("saveResult", {
        path: relativePath,
        ok: true,
        content: shouldFormat ? finalContent : undefined,
        savedContent: finalContent,
        formatError: formatError ?? undefined,
      });
      if (workspace.isIndexTarget(relativePath)) {
        requestIndex(rootPath);
      }
    } catch (caught) {
      // The file changed while the write was being staged (its times or
      // attributes alone, a sync client): the editor's buffer is kept and its
      // next save checks the text on disk again (project-file-writes.cjs).
      const error = caught?.code === "FILE_WRITE_BUSY" && caught.changedOnDisk === true
        ? Object.assign(new Error("The file changed on disk before this save completed. Your editor buffer was kept."), { code: "FILE_SAVE_CONFLICT" })
        // The folder itself is gone (renamed or moved by another program, a
        // drive taken out): no path in it is valid, and that is not what the
        // reader can act on.
        : (caught?.code === "ENOENT" || caught?.message === WorkspaceError.invalidPath) &&
            await fs.promises.stat(rootPath).then(() => false, (missing) => missing.code === "ENOENT")
          ? new Error("The project folder is missing. Your editor buffer was kept.")
          : caught;
      sendToRenderer("saveResult", {
        path: relativePath,
        ok: false,
        ...(error?.code === "STALE_WORKSPACE" || !workspaceRequestIsCurrent(rootPath, identity) ? { stale: true } : {}),
        ...(["AGENT_WORKSPACE_BUSY", "FILE_WRITE_BUSY"].includes(error?.code) ? { busy: true } : {}),
        ...(error?.code === "FILE_SAVE_CONFLICT" ? { currentContent: error.currentContent } : {}),
        error: error.message,
      });
    }
  };

  // AI mode's direct paragraph edit: replace exactly the lines the guest
  // read, and only while they are still what it read. The whole file never
  // crosses the bridge (large messages are dropped there), and a stale card
  // cannot overwrite an edit that happened in between.
  const handleReplaceLines = async (requestId, relativePath, options = {}) => {
    if (!requestId || typeof requestId !== "string") {
      return { ok: false };
    }
    const identity = requestIdentity(options);
    const documentMainFile =
      typeof options.documentMainFile === "string"
        ? options.documentMainFile.trim().replace(/\\/g, "/").replace(/^\.\/+/, "")
        : "";
    const conversationId =
      typeof options.conversationId === "string" && options.conversationId.trim()
        ? options.conversationId.trim()
        : "";
    // Returns the outcome as well as replying, so the caller can chain what
    // must follow a successful write (the rebuild) without a second message
    // from the guest.
    const reply = (payload) => {
      sendToRenderer("file:replaceLinesResult", {
        requestId,
        path: relativePath,
        ...identityPayload(identity),
        ...(documentMainFile ? { documentMainFile } : {}),
        ...payload,
      });
      return payload;
    };
    const rootPath = ensureWorkspace();
    if (!rootPath) {
      return reply({ ok: false, error: "No workspace is selected." });
    }
    if (!workspaceRequestIsCurrent(rootPath, identity)) {
      return reply({ ok: false, stale: true, error: "The workspace changed." });
    }
    await updateWorkspaceIfNeeded(rootPath);
    if (!isTextFilePath(relativePath) && !isExtendedTextFilePath(relativePath)) {
      return reply({ ok: false, error: "Cannot edit this format." });
    }
    const startLine = Number.parseInt(options.startLine, 10);
    const endLine = Number.parseInt(options.endLine, 10);
    const expectedText =
      typeof options.expectedText === "string" ? options.expectedText : null;
    const replacementText =
      typeof options.replacementText === "string" ? options.replacementText : null;
    const expectedContentHash =
      typeof options.expectedContentHash === "string" && options.expectedContentHash.trim()
        ? options.expectedContentHash.trim().toLowerCase()
        : null;
    if (
      !Number.isFinite(startLine) ||
      !Number.isFinite(endLine) ||
      startLine < 1 ||
      endLine < startLine ||
      expectedText === null ||
      replacementText === null
    ) {
      return reply({ ok: false, error: "Invalid replacement request." });
    }
    if (documentMainFile) {
      if (!documentMainFile.toLowerCase().endsWith(".tex")) {
        return reply({ ok: false, error: "Invalid document build target." });
      }
      try {
        if (typeof resolveWorkspacePath === "function") {
          resolveWorkspacePath(documentMainFile);
        }
      } catch {
        return reply({ ok: false, error: "Invalid document build target." });
      }
    }
    try {
      return await mutateCapturedWorkspace(rootPath, identity, () =>
        withFileMutation(rootPath, relativePath, async () => {
        const content = await workspace.readFile(relativePath, { requireUtf8: true });
        if (!workspaceRequestIsCurrent(rootPath, identity)) {
          return reply({ ok: false, stale: true, error: "The workspace changed." });
        }
        const beforeHash = hashText(content);
        if (expectedContentHash && beforeHash !== expectedContentHash) {
          return reply({ ok: false, stale: true, error: "The file changed since it was read." });
        }
        const newline = content.includes("\r\n") ? "\r\n" : "\n";
        const allLines = content.split(/\r?\n/);
        if (endLine > allLines.length) {
          return reply({ ok: false, stale: true, error: "The file changed since it was read." });
        }
        const current = allLines.slice(startLine - 1, endLine).join("\n");
        if (current !== expectedText) {
          return reply({ ok: false, stale: true, error: "The file changed since it was read." });
        }
        const replaced = [
          ...allLines.slice(0, startLine - 1),
          ...replacementText.split(/\r?\n/),
          ...allLines.slice(endLine),
        ].join(newline);
        if (!workspaceRequestIsCurrent(rootPath, identity)) {
          return reply({ ok: false, stale: true, error: "The workspace changed." });
        }
        await workspace.writeFile(relativePath, replaced);
        const contentHash = hashText(replaced);
        const publicOutcome = {
          ok: true,
          beforeContentHash: beforeHash,
          contentHash,
          ...(documentMainFile ? { documentMainFile } : {}),
          ...(conversationId ? { conversationId } : {}),
        };
        reply(publicOutcome);
        // Code's Monaco model otherwise keeps the pre-edit disk snapshot and a
        // later save can put that stale content back. Reuse its existing agent
        // content event, with additive CAS/session metadata for guarded clients.
        if (workspaceRequestIsCurrent(rootPath, identity)) {
          sendToRenderer("agent:applyContent", {
            path: relativePath,
            ...(typeof workspace.resolvePath === "function"
              ? { fileIdentity: relativeIdentity(rootPath, fileIdentity(workspace, relativePath)) }
              : {}),
            content: replaced,
            expectedContent: content,
            updateSaved: true,
            source: "ai-direct-edit",
            ...(conversationId ? { conversationId } : {}),
            baseContentHash: beforeHash,
            contentHash,
            ...identityPayload(identity),
            ...(documentMainFile ? { documentMainFile } : {}),
          });
        }
        if (workspace.isIndexTarget(relativePath)) {
          requestIndex(rootPath);
        }
        // Full buffers stay inside main; the guest receives only publicOutcome.
        // main can register this write with AgentService.pushUndoEntry.
        return {
          ...publicOutcome,
          previousContent: content,
          content: replaced,
          workspaceRootPath: rootPath,
        };
        }),
      );
    } catch (error) {
      return reply({
        ok: false,
        ...(error?.code === "STALE_WORKSPACE" || !workspaceRequestIsCurrent(rootPath, identity) ? { stale: true } : {}),
        error: error.message,
      });
    }
  };

  const handleFormatFile = async (relativePath, content, source, formatSettings, requestId) => {
    const reply = (payload) => sendToRenderer("formatResult", { path: relativePath, source, requestId, ...payload });
    const rootPath = ensureWorkspace();
    if (!rootPath) {
      reply({
        ok: false,
        error: "No workspace is selected.",
      });
      return;
    }
    const identity = requestIdentity();
    const replyStale = () =>
      reply({
        ok: false,
        stale: true,
        error: "The workspace changed.",
      });
    try {
      await updateWorkspaceIfNeeded(rootPath);
      if (!workspaceRequestIsCurrent(rootPath, identity)) {
        replyStale();
        return;
      }
      const result = await formatterService
        .formatContent(rootPath, relativePath, content ?? "", formatSettings)
        .catch((error) => ({ ok: false, error: error?.message ?? String(error) }));
      if (!workspaceRequestIsCurrent(rootPath, identity)) {
        replyStale();
        return;
      }
      if (result.warning && !state.formatWarningShown) {
        state.formatWarningShown = true;
        const lower = result.warning.toLowerCase();
        const isEnvMissing =
          (result.warning.includes("not found") || lower.includes("not found")) &&
          lower.includes("latexindent");
        const issue = {
          severity: "warning",
          message: result.warning,
          line: null,
          ...(isEnvMissing ? { action: "open-runtime" } : {}),
        };
        sendIssues(1, result.warning, "info", [issue]);
      }
      if (!result.ok) {
        if (!state.formatWarningShown) {
          state.formatWarningShown = true;
          sendIssues(1, result.error ?? "Formatting failed.", "info", [
            {
              severity: "warning",
              message: result.error ?? "Formatting failed.",
              line: null,
            },
          ]);
        }
        reply({
          ok: false,
          error: result.error ?? "Formatting failed.",
        });
        return;
      }
      reply({
        ok: true,
        content: result.content ?? content ?? "",
      });
    } catch (error) {
      if (!workspaceRequestIsCurrent(rootPath, identity)) replyStale();
      else {
        reply({
          ok: false,
          error: error.message,
        });
      }
    }
  };

  const handleCreateFile = async (relativePath) => {
    const rootPath = ensureWorkspace();
    const identity = requestIdentity();
    if (!rootPath) {
      sendIssues(1, "No workspace is selected.", "error", [
        { severity: "error", message: "No workspace is selected.", line: null },
      ]);
      return;
    }
    await updateWorkspaceIfNeeded(rootPath);
    try {
      await mutateCapturedWorkspace(rootPath, identity, async () => {
        await workspace.createFile(relativePath);
        await sendWorkspace(rootPath);
        sendToRenderer("openFileResult", { path: relativePath, content: "" });
        sendIssues(0, "File created.", "success", []);
        if (workspace.isIndexTarget(relativePath)) {
          requestIndex(rootPath);
        }
      });
    } catch (error) {
      sendIssues(1, error.message, "error", [
        { severity: "error", message: error.message, line: null },
      ]);
    }
  };

  const handleCreateFolder = async (relativePath) => {
    const rootPath = ensureWorkspace();
    const identity = requestIdentity();
    if (!rootPath) {
      sendIssues(1, "No workspace is selected.", "error", [
        { severity: "error", message: "No workspace is selected.", line: null },
      ]);
      return;
    }
    await updateWorkspaceIfNeeded(rootPath);
    try {
      await mutateCapturedWorkspace(rootPath, identity, async () => {
        await workspace.createFolder(relativePath);
        await sendWorkspace(rootPath);
        sendIssues(0, "Folder created.", "success", []);
      });
    } catch (error) {
      sendIssues(1, error.message, "error", [
        { severity: "error", message: error.message, line: null },
      ]);
    }
  };

  const handleRevealInFinder = (relativePath) => {
    const rootPath = ensureWorkspace();
    if (!rootPath) {
      sendIssues(1, "No workspace is selected.", "error", [
        { severity: "error", message: "No workspace is selected.", line: null },
      ]);
      return;
    }
    if (process.env.TEX64_E2E === "1") {
      sendToRenderer("e2e:externalAction", {
        kind: "revealInFinder",
        path: relativePath,
      });
      return;
    }
    try {
      revealInFinder(relativePath);
    } catch (_error) {
      sendIssues(1, "Target not found.", "error", [
        { severity: "error", message: "Target not found.", line: null },
      ]);
    }
  };

  // "The last save did not finish" > Show in Finder: the text that save was
  // writing as a file of its own beside the original, or the recovery file
  // when that cannot be cut out exactly (project-file-writes.cjs
  // extractKeptCopy). Writing the text out removes the recovery file, so the
  // file is not told of again; a later press for the same one (another
  // window) shows the file written. Once a recovery file has settled some
  // other way, the original. The message names only the open file and a
  // recovery file name; what is shown is a path the host found itself.
  // Another TeX64 process saving the file at that moment keeps its lock: the
  // press waits for that save to end.
  const handleRevealKeptCopy = async (relativePath, copyName) => {
    const rootPath = ensureWorkspace();
    if (!rootPath || typeof relativePath !== "string" || typeof copyName !== "string") return;
    const identity = requestIdentity();
    try {
      const waitUntil = performance.now() + REVEAL_KEPT_COPY_WAIT_MS;
      let shown;
      for (;;) {
        try {
          shown = await workspace.extractKeptCopy(relativePath, copyName) ??
            await fs.promises.stat(workspace.resolvePath(relativePath)).then(() => workspace.resolvePath(relativePath), () => null);
          break;
        } catch (error) {
          if (error?.code !== "FILE_WRITE_BUSY" || performance.now() >= waitUntil || !workspaceRequestIsCurrent(rootPath, identity)) throw error;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      if (!shown || !workspaceRequestIsCurrent(rootPath, identity)) return;
      if (process.env.TEX64_E2E === "1") {
        sendToRenderer("e2e:externalAction", { kind: "revealInFinder", path: shown });
        return;
      }
      ctx.shell?.showItemInFolder?.(shown);
    } catch (error) {
      console.warn("[project write] Could not show what an interrupted save was writing:", error?.message ?? error);
    }
  };

  const handleOpenInTerminal = (relativePath) => {
    const rootPath = ensureWorkspace();
    if (!rootPath) {
      sendIssues(1, "No workspace is selected.", "error", [
        { severity: "error", message: "No workspace is selected.", line: null },
      ]);
      return;
    }
    if (process.env.TEX64_E2E === "1") {
      sendToRenderer("e2e:externalAction", {
        kind: "openInTerminal",
        path: relativePath,
      });
      return;
    }
    try {
      openInTerminal(relativePath);
    } catch (_error) {
      sendIssues(1, "Failed to open terminal.", "error", [
        { severity: "error", message: "Failed to open terminal.", line: null },
      ]);
    }
  };

  const handleRenameItem = async (relativePath, newName) => {
    const rootPath = ensureWorkspace();
    const identity = requestIdentity();
    if (!rootPath) {
      sendIssues(1, "No workspace is selected.", "error", [
        { severity: "error", message: "No workspace is selected.", line: null },
      ]);
      return;
    }
    await updateWorkspaceIfNeeded(rootPath);
    try {
      await mutateCapturedWorkspace(rootPath, identity, async () => {
        const resolved = resolveWorkspacePath(relativePath);
        const isDirectory = fs.existsSync(resolved) && fs.statSync(resolved).isDirectory();
        const newPath = await workspace.renameItem(relativePath, newName);
        sendToRenderer("renameResult", {
          oldPath: relativePath,
          newPath,
          isDirectory,
        });
        await sendWorkspace(rootPath);
        sendIssues(0, "Renamed.", "success", []);
        if (isDirectory || workspace.isIndexTarget(relativePath) || workspace.isIndexTarget(newPath)) {
          requestIndex(rootPath);
        }
      });
    } catch (error) {
      sendIssues(1, error.message, "error", [
        { severity: "error", message: error.message, line: null },
      ]);
    }
  };

  const handleDeleteItem = async (relativePath) => {
    const rootPath = ensureWorkspace();
    const identity = requestIdentity();
    if (!rootPath) {
      sendIssues(1, "No workspace is selected.", "error", [
        { severity: "error", message: "No workspace is selected.", line: null },
      ]);
      return;
    }
    await updateWorkspaceIfNeeded(rootPath);
    try {
      await mutateCapturedWorkspace(rootPath, identity, async () => {
        await workspace.deleteItem(relativePath);
        await sendWorkspace(rootPath);
        sendIssues(0, "Deleted.", "success", []);
        if (workspace.isIndexTarget(relativePath)) {
          requestIndex(rootPath);
        }
      });
    } catch (error) {
      sendIssues(1, error.message, "error", [
        { severity: "error", message: error.message, line: null },
      ]);
    }
  };

  const handleMoveItem = async (relativePath, destination) => {
    const rootPath = ensureWorkspace();
    const identity = requestIdentity();
    if (!rootPath) {
      sendIssues(1, "No workspace is selected.", "error", [
        { severity: "error", message: "No workspace is selected.", line: null },
      ]);
      return;
    }
    await updateWorkspaceIfNeeded(rootPath);
    try {
      await mutateCapturedWorkspace(rootPath, identity, async () => {
        const resolved = resolveWorkspacePath(relativePath);
        const isDirectory = fs.existsSync(resolved) && fs.statSync(resolved).isDirectory();
        const newPath = await workspace.moveItem(relativePath, destination);
        sendToRenderer("renameResult", {
          oldPath: relativePath,
          newPath,
          isDirectory,
        });
        await sendWorkspace(rootPath);
        sendIssues(0, "Moved.", "success", []);
        if (isDirectory || workspace.isIndexTarget(relativePath) || workspace.isIndexTarget(newPath)) {
          requestIndex(rootPath);
        }
      });
    } catch (error) {
      sendIssues(1, error.message, "error", [
        { severity: "error", message: error.message, line: null },
      ]);
    }
  };

  const handleCopyItem = async (relativePath, destination) => {
    const rootPath = ensureWorkspace();
    const identity = requestIdentity();
    if (!rootPath) {
      sendIssues(1, "No workspace is selected.", "error", [
        { severity: "error", message: "No workspace is selected.", line: null },
      ]);
      return;
    }
    await updateWorkspaceIfNeeded(rootPath);
    try {
      await mutateCapturedWorkspace(rootPath, identity, async () => {
        const newPath = await workspace.copyItem(relativePath, destination);
        await sendWorkspace(rootPath);
        sendIssues(0, "Copied.", "success", []);
        if (workspace.isIndexTarget(relativePath) || workspace.isIndexTarget(newPath)) {
          requestIndex(rootPath);
        }
      });
    } catch (error) {
      sendIssues(1, error.message, "error", [
        { severity: "error", message: error.message, line: null },
      ]);
    }
  };

  const handleUndoFileOperation = async () => {
    const rootPath = ensureWorkspace();
    const identity = requestIdentity();
    if (!rootPath) {
      sendIssues(1, "No workspace is selected.", "error", [
        { severity: "error", message: "No workspace is selected.", line: null },
      ]);
      return;
    }
    await updateWorkspaceIfNeeded(rootPath);
    try {
      await mutateCapturedWorkspace(rootPath, identity, async () => {
        const operation = await workspace.undoLastOperation();
        if (!operation) {
          sendIssues(0, "No operation to undo.", "info", []);
          return;
        }
        if (operation.kind === "move" && operation.toPath) {
          sendToRenderer("renameResult", {
            oldPath: operation.toPath,
            newPath: operation.fromPath,
            isDirectory: operation.isDirectory,
          });
        }
        await sendWorkspace(rootPath);
        sendIssues(0, "Operation undone.", "success", []);
        if (operation.affectsIndex) {
          requestIndex(rootPath);
        }
      });
    } catch (error) {
      sendIssues(1, error.message, "error", [
        { severity: "error", message: error.message, line: null },
      ]);
    }
  };

  return {
    handleOpenFile,
    handleFilePreview,
    handleFileExcerpt,
    handleFileBytes,
    handleExportPdf,
    handleImportAttachment,
    handleSaveFile,
    handleReplaceLines,
    handleFormatFile,
    handleCreateFile,
    handleCreateFolder,
    handleRevealInFinder,
    handleRevealKeptCopy,
    handleOpenInTerminal,
    handleRenameItem,
    handleDeleteItem,
    handleMoveItem,
    handleCopyItem,
    handleUndoFileOperation,
  };
};

module.exports = { createWorkspaceFileHandlers };
