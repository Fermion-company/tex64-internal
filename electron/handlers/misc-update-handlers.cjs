const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { Readable } = require("stream");
const { pipeline } = require("stream/promises");
const { toErrorPayload } = require("./misc-platform-utils.cjs");
const {
  createMicrosoftStoreUpdateState,
} = require("../services/distribution-runtime.cjs");

const fetch = async (...args) => {
  if (typeof globalThis.fetch !== "function") {
    throw new Error("Global fetch is unavailable. Node.js 18+ is required.");
  }
  return globalThis.fetch(...args);
};

// Updates arrive quietly, as in the Claude desktop app: a check that finds a
// new version downloads and verifies it in the background with no UI, and the
// renderer shows one small chip only once the installer is ready. Opening the
// installer stays the user's click (the renderer saves first).
const INSTALLER_OPENS_MS = 1_500;

const createUpdateHandlers = ({
  platformService,
  shell,
  sendToRenderer,
  appPlatform,
  appArch,
  appVersion,
  defaultUpdateChannel,
  updateDownloadDir,
  storeManagedUpdates = false,
  backgroundChecks = true,
  quitApp = null,
  fetchImpl = fetch,
}) => {
  const isStoreManagedUpdates = storeManagedUpdates === true;
  const initialStoreUpdateState = isStoreManagedUpdates
    ? createMicrosoftStoreUpdateState({ appVersion, appPlatform, appArch })
    : null;
  let latestUpdateSnapshot = initialStoreUpdateState?.update ?? null;
  let downloadedInstallerPath = null;
  // The version the verified installer on disk belongs to, so a later check
  // for the same version keeps it instead of fetching it again.
  let downloadedVersion = null;
  let downloadedDigest = null;
  let downloadInFlight = null;
  let updateStatus =
    initialStoreUpdateState?.status ??
    {
      phase: "idle",
      mode: "artifact",
      message: "Waiting for update check.",
      progressPercent: null,
      transferredBytes: null,
      totalBytes: null,
      downloadedPath: null,
      currentVersion: appVersion,
      latestVersion: null,
      checkedAt: null,
      updatedAt: Date.now(),
      error: null,
    };
  const toUpdateErrorPayload = (error, fallbackCode = "UPDATE_ERROR") => ({
    code: typeof error?.code === "string" && error.code ? error.code : fallbackCode,
    message:
      typeof error?.message === "string" && error.message
        ? error.message
        : "Update processing failed.",
  });

  const emitUpdateStatus = (source = "update") => {
    sendToRenderer("platform:updateStatus", {
      source,
      status: {
        ...updateStatus,
        downloadedPath: downloadedInstallerPath,
      },
    });
  };
  const setUpdateStatus = (patch, source = "update") => {
    updateStatus = {
      ...updateStatus,
      ...(patch && typeof patch === "object" ? patch : {}),
      downloadedPath: downloadedInstallerPath,
      updatedAt: Date.now(),
    };
    emitUpdateStatus(source);
  };
  const emitMicrosoftStoreUpdateState = (source = "store") => {
    const storeState = createMicrosoftStoreUpdateState({
      appVersion,
      appPlatform,
      appArch,
    });
    latestUpdateSnapshot = storeState.update;
    downloadedInstallerPath = null;
    updateStatus = storeState.status;
    sendToRenderer("platform:update", {
      source,
      update: latestUpdateSnapshot,
    });
    emitUpdateStatus(source);
    return latestUpdateSnapshot;
  };
  const resolveUpdateArtifactUrl = (update = latestUpdateSnapshot) => {
    if (
      update &&
      typeof update.artifactUrl === "string" &&
      update.artifactUrl.trim()
    ) {
      return update.artifactUrl.trim();
    }
    return null;
  };
  const resolveUpdateFallbackUrl = () => {
    if (
      latestUpdateSnapshot &&
      typeof latestUpdateSnapshot.notesUrl === "string" &&
      latestUpdateSnapshot.notesUrl.trim()
    ) {
      return latestUpdateSnapshot.notesUrl.trim();
    }
    return resolveUpdateArtifactUrl() || "https://tex64.com/download";
  };
  const emitPlatformUpdate = async (payload = {}, source = "update") => {
    if (!platformService || typeof platformService.fetchUpdateManifest !== "function") {
      return null;
    }
    const update = await platformService.fetchUpdateManifest({
      platform: payload.platform ?? appPlatform,
      arch: payload.arch ?? appArch,
      channel:
        typeof payload.channel === "string" && payload.channel.trim()
          ? payload.channel.trim()
          : defaultUpdateChannel,
      currentVersion: appVersion,
    });
    latestUpdateSnapshot = update;
    sendToRenderer("platform:update", { source, update });
    return update;
  };
  // The feed's artifact URL can be a redirect endpoint (…/redirect), so a name only
  // counts when it ends like an installer; the response then supplies the real one.
  const INSTALLER_NAME = /\.(dmg|zip|pkg|exe|msi|msix|appx|appimage)$/i;
  const installerNameFromUrl = (value) => {
    try {
      const name = path.basename(new URL(value).pathname);
      return INSTALLER_NAME.test(name) ? name : null;
    } catch {
      return null;
    }
  };
  const installerNameFromResponse = (response) => {
    const disposition = response.headers?.get?.("content-disposition") || "";
    const match = /filename\*=UTF-8''([^;]+)|filename="?([^";]+)"?/i.exec(disposition);
    const fromHeader = match ? path.basename(decodeURIComponent(match[1] || match[2] || "")) : "";
    if (INSTALLER_NAME.test(fromHeader)) return fromHeader;
    return installerNameFromUrl(response.url);
  };
  const resolveUpdateFileName = (artifactUrl, latestVersion) => {
    if (typeof artifactUrl === "string" && artifactUrl.trim()) {
      const name = installerNameFromUrl(artifactUrl);
      if (name) return name;
    }
    const version =
      typeof latestVersion === "string" && latestVersion.trim()
        ? latestVersion.trim()
        : "latest";
    if (appPlatform === "darwin") return `tex64-${version}.zip`;
    if (appPlatform === "win32") return `tex64-${version}.exe`;
    return `tex64-${version}.AppImage`;
  };
  const normalizeBase64Digest = (value) => {
    if (typeof value !== "string") {
      return null;
    }
    const raw = value.trim().replace(/\s+/g, "");
    if (!raw) {
      return null;
    }
    if (/[^A-Za-z0-9+/=_-]/.test(raw)) {
      return null;
    }
    const normalized = raw.replace(/-/g, "+").replace(/_/g, "/");
    const mod = normalized.length % 4;
    if (mod === 1) {
      return null;
    }
    if (mod === 0) {
      return normalized;
    }
    return `${normalized}${"=".repeat(4 - mod)}`;
  };
  const parseSha256Digest = (value) => {
    if (typeof value !== "string") {
      return null;
    }
    let text = value.trim();
    if (!text) {
      return null;
    }
    const prefixed = text.match(/^sha[-_]?256(?:[:=\s-]+)(.+)$/i);
    if (prefixed && prefixed[1]) {
      text = prefixed[1].trim();
    }
    if (/^[a-f0-9]{64}$/i.test(text)) {
      return { algorithm: "sha256", hex: text.toLowerCase() };
    }
    const normalizedBase64 = normalizeBase64Digest(text);
    if (!normalizedBase64) {
      return null;
    }
    let decoded = null;
    try {
      decoded = Buffer.from(normalizedBase64, "base64");
    } catch {
      decoded = null;
    }
    if (!decoded || decoded.length !== 32) {
      return null;
    }
    if (decoded.toString("base64") !== normalizedBase64) {
      return null;
    }
    return { algorithm: "sha256", hex: decoded.toString("hex") };
  };
  const resolveExpectedArtifactDigest = (update) => {
    if (!update || typeof update !== "object") {
      return null;
    }
    const candidates = [
      update.artifactSha256,
      update.sha256,
      update.checksum,
      update.signature,
    ];
    for (const candidate of candidates) {
      const parsed = parseSha256Digest(candidate);
      if (parsed) {
        return parsed;
      }
    }
    return null;
  };
  const handleUpdateCheck = async (payload) => {
    const source = payload?.source === "background" ? "background" : "manual";
    if (isStoreManagedUpdates) {
      return emitMicrosoftStoreUpdateState(source);
    }
    if (source === "background" && !backgroundChecks) return null;
    if (!platformService || typeof platformService.fetchUpdateManifest !== "function") {
      return null;
    }
    // A download already running answers this check; its own check is the
    // one exception.
    if (downloadInFlight && payload?.fromDownload !== true) {
      return latestUpdateSnapshot;
    }
    // While the installer waits, a periodic check runs without "checking",
    // so the chip does not blink every few hours.
    const keepDownloaded = updateStatus.phase === "downloaded" && Boolean(downloadedInstallerPath);
    if (!keepDownloaded) {
      setUpdateStatus(
        {
          phase: "checking",
          message: "Checking for updates.",
          progressPercent: null,
          transferredBytes: null,
          totalBytes: null,
          checkedAt: null,
          error: null,
        },
        source
      );
    }
    try {
      const update = await emitPlatformUpdate(payload, source);
      if (!update?.hasUpdate) {
        downloadedInstallerPath = null;
        downloadedVersion = null;
        if (update) await removeOldInstallers();
        setUpdateStatus(
          {
            phase: "up-to-date",
            latestVersion: update?.latestVersion ?? null,
            currentVersion: update?.currentVersion ?? appVersion,
            checkedAt: update?.checkedAt ?? Date.now(),
            message: "Already using latest version.",
            error: null,
          },
          source
        );
        return update ?? null;
      }
      if (
        downloadedInstallerPath &&
        downloadedVersion &&
        downloadedVersion === (update.latestVersion ?? null) &&
        downloadedDigest === resolveExpectedArtifactDigest(update)?.hex &&
        await fsp.access(downloadedInstallerPath).then(() => true, () => false)
      ) {
        setUpdateStatus(
          {
            phase: "downloaded",
            latestVersion: update.latestVersion ?? null,
            currentVersion: update.currentVersion ?? appVersion,
            checkedAt: update.checkedAt ?? Date.now(),
            message: "Update file download and verification complete.",
            error: null,
          },
          source
        );
        return update;
      }
      downloadedInstallerPath = null;
      downloadedVersion = null;
      setUpdateStatus(
        {
          phase: "available",
          latestVersion: update.latestVersion ?? null,
          currentVersion: update.currentVersion ?? appVersion,
          checkedAt: update.checkedAt ?? Date.now(),
          message:
            typeof update.latestVersion === "string" && update.latestVersion
              ? `A new version ${update.latestVersion} is available.`
              : "A new version is available.",
          error: null,
        },
        source
      );
      if (payload?.autoDownload !== false) {
        void handleUpdateDownload({}).catch(() => {});
      }
      return update ?? null;
    } catch (error) {
      sendToRenderer("platform:update", {
        source,
        update: null,
        error: toErrorPayload(error, "UPDATE_CHECK_FAILED"),
      });
      setUpdateStatus(
        {
          phase: "error",
          message: "Update check failed.",
          error: toUpdateErrorPayload(error, "UPDATE_CHECK_FAILED"),
        },
        source
      );
      return null;
    }
  };
  // An installer is 650 MB, and every update used to leave its own behind.
  // Keeps the one in use and what another TeX64 process is still writing.
  const removeOldInstallers = async (keepName = null) => {
    const names = await fsp.readdir(updateDownloadDir).catch(() => []);
    for (const name of names) {
      const partial = /\.part-\d+$/.test(name);
      if (name === keepName || (!partial && !INSTALLER_NAME.test(name))) continue;
      const file = path.join(updateDownloadDir, name);
      const stat = await fsp.lstat(file).catch(() => null);
      if (!stat?.isFile() || (partial && Date.now() - stat.mtimeMs < 24 * 60 * 60 * 1000)) continue;
      await fsp.rm(file, { force: true }).catch(() => {});
    }
  };
  const downloadUpdateArtifact = async (artifactUrl, latestVersion, expectedDigest) => {
    const fileName = resolveUpdateFileName(artifactUrl, latestVersion);
    await fsp.mkdir(updateDownloadDir, { recursive: true });
    let finalPath = path.join(updateDownloadDir, fileName);
    // Per process: another TeX64 process may download the same file.
    const tempPath = `${finalPath}.part-${process.pid}`;
    if (!expectedDigest || expectedDigest.algorithm !== "sha256") {
      throw {
        code: "UPDATE_VERIFY_METADATA_MISSING",
        message: "Update file verification info is missing.",
      };
    }
    // Redirect endpoints can supply a different installer name in the response.
    // The receipt locates it across restarts. The manifest digest verifies the bytes.
    const receiptPath = path.join(updateDownloadDir, "ready.json");
    let candidate = finalPath;
    try {
      const receipt = JSON.parse(await fsp.readFile(receiptPath, "utf8"));
      if (receipt.digest === expectedDigest.hex && typeof receipt.name === "string" &&
          path.basename(receipt.name) === receipt.name && INSTALLER_NAME.test(receipt.name)) {
        candidate = path.join(updateDownloadDir, receipt.name);
      }
    } catch { /* First download or an interrupted receipt write. */ }
    try {
      const stat = await fsp.lstat(candidate);
      if (stat.isFile()) {
        const hash = crypto.createHash("sha256");
        for await (const chunk of fs.createReadStream(candidate)) hash.update(chunk);
        if (hash.digest("hex") === expectedDigest.hex) {
          downloadedInstallerPath = candidate;
          return { path: candidate, totalBytes: stat.size };
        }
      }
    } catch { /* A missing or unreadable installer must be downloaded again. */ }
    let completed = false;
    try {
      const response = await fetchImpl(artifactUrl);
      if (!response.ok || !response.body) {
        throw {
          code: "UPDATE_DOWNLOAD_FAILED",
          message: `Failed to fetch update file: HTTP ${response.status}.`,
        };
      }
      const servedName = installerNameFromResponse(response);
      if (servedName) finalPath = path.join(updateDownloadDir, servedName);
      const responseStream = Readable.fromWeb(response.body);
      const totalBytesRaw = Number.parseInt(response.headers.get("content-length") || "", 10);
      const totalBytes = Number.isFinite(totalBytesRaw) && totalBytesRaw > 0 ? totalBytesRaw : null;
      let transferredBytes = 0;
      let lastProgressAt = 0;
      const hash = crypto.createHash("sha256");
      responseStream.on("data", (chunk) => {
        transferredBytes += chunk?.length ?? 0;
        if (chunk) {
          hash.update(chunk);
        }
        const now = Date.now();
        if (now - lastProgressAt < 200) return;
        lastProgressAt = now;
        const progressPercent =
          totalBytes && totalBytes > 0
            ? Math.max(0, Math.min(100, (transferredBytes / totalBytes) * 100))
            : null;
        setUpdateStatus(
          {
            phase: "downloading",
            message: "Downloading update files.",
            progressPercent,
            transferredBytes,
            totalBytes,
            error: null,
          },
          "download"
        );
      });
      await pipeline(responseStream, fs.createWriteStream(tempPath));
      const downloadedDigest = hash.digest("hex");
      if (downloadedDigest !== expectedDigest.hex) {
        throw {
          code: "UPDATE_VERIFY_MISMATCH",
          message: "Update file verification failed. Please try again.",
        };
      }
      await fsp.rm(finalPath, { force: true }).catch(() => {});
      await fsp.rename(tempPath, finalPath);
      downloadedInstallerPath = finalPath;
      completed = true;
      await fsp.writeFile(receiptPath, JSON.stringify({
        name: path.basename(finalPath),
        digest: expectedDigest.hex,
      })).catch(() => {});
      await removeOldInstallers(path.basename(finalPath));
      return {
        path: finalPath,
        totalBytes,
      };
    } finally {
      if (!completed) {
        await fsp.rm(tempPath, { force: true }).catch(() => {});
      }
    }
  };
  // One download at a time; a second request joins the running one.
  const handleUpdateDownload = async (payload) => {
    if (isStoreManagedUpdates) {
      return emitMicrosoftStoreUpdateState("download");
    }
    if (downloadInFlight) {
      return downloadInFlight;
    }
    downloadInFlight = runUpdateDownload(payload).finally(() => {
      downloadInFlight = null;
    });
    return downloadInFlight;
  };
  const runUpdateDownload = async (payload) => {
    let update = latestUpdateSnapshot;
    const shouldForceCheck = payload?.forceCheck === true;
    if (!update || shouldForceCheck) {
      update = await handleUpdateCheck({ force: true, autoDownload: false, fromDownload: true });
    }
    if (!update) {
      if (updateStatus.phase === "error") {
        return;
      }
      setUpdateStatus(
        {
          phase: "up-to-date",
          message: "No applicable update available.",
          error: null,
        },
        "download"
      );
      return;
    }
    if (!update.hasUpdate) {
      setUpdateStatus(
        {
          phase: "up-to-date",
          message: "No applicable update available.",
          error: null,
        },
        "download"
      );
      return;
    }
    const artifactUrl = resolveUpdateArtifactUrl(update);
    if (!artifactUrl) {
      downloadedInstallerPath = null;
      setUpdateStatus(
        {
          phase: "error",
          message: "Download URL not found. Please use manual download.",
          error: {
            code: "UPDATE_ARTIFACT_URL_MISSING",
            message: "artifactUrl is not set.",
          },
        },
        "download"
      );
      return;
    }
    const expectedDigest = resolveExpectedArtifactDigest(update);
    if (!expectedDigest) {
      downloadedInstallerPath = null;
      setUpdateStatus(
        {
          phase: "error",
          message: "Update file verification info missing. Please use manual download.",
          error: {
            code: "UPDATE_VERIFY_METADATA_MISSING",
            message: "manifest is missing sha256/checksum/signature.",
          },
        },
        "download"
      );
      return;
    }
    downloadedInstallerPath = null;
    setUpdateStatus(
      {
        phase: "downloading",
        latestVersion: update.latestVersion ?? null,
        currentVersion: update.currentVersion ?? appVersion,
        checkedAt: update.checkedAt ?? Date.now(),
        message: "Downloading update files.",
        progressPercent: 0,
        transferredBytes: 0,
        totalBytes: null,
        error: null,
      },
      "download"
    );
    try {
      const downloaded = await downloadUpdateArtifact(
        artifactUrl,
        update.latestVersion ?? null,
        expectedDigest
      );
      downloadedVersion = update.latestVersion ?? null;
      downloadedDigest = expectedDigest.hex;
      setUpdateStatus(
        {
          phase: "downloaded",
          latestVersion: update.latestVersion ?? null,
          currentVersion: update.currentVersion ?? appVersion,
          checkedAt: update.checkedAt ?? Date.now(),
          message: "Update file download and verification complete.",
          progressPercent: 100,
          transferredBytes: downloaded.totalBytes ?? null,
          totalBytes: downloaded.totalBytes ?? null,
          error: null,
        },
        "download"
      );
      if (payload?.autoInstall === true) {
        await handleUpdateInstall({ openFallbackOnError: true });
      }
    } catch (error) {
      setUpdateStatus(
        {
          phase: "error",
          message: "Download failed.",
          error: toUpdateErrorPayload(error, "UPDATE_DOWNLOAD_FAILED"),
        },
        "download"
      );
      if (payload?.openFallbackOnError && shell?.openExternal) {
        const fallbackUrl = resolveUpdateFallbackUrl();
        if (fallbackUrl) {
          await shell.openExternal(fallbackUrl).catch(() => {});
        }
      }
    }
  };
  const handleUpdateInstall = async (payload = {}) => {
    if (isStoreManagedUpdates) {
      return emitMicrosoftStoreUpdateState("install");
    }
    if (!downloadedInstallerPath) {
      setUpdateStatus(
        {
          phase: "error",
          message: "Please download the update file first.",
          error: {
            code: "UPDATE_INSTALL_MISSING_FILE",
            message: "No installation target file.",
          },
        },
        "install"
      );
      return;
    }
    try {
      await fsp.access(downloadedInstallerPath, fs.constants.F_OK);
    } catch {
      setUpdateStatus(
        {
          phase: "error",
          message: "Update file not found. Please re-download.",
          error: {
            code: "UPDATE_INSTALL_FILE_NOT_FOUND",
            message: "Update file does not exist.",
          },
        },
        "install"
      );
      return;
    }
    setUpdateStatus(
      {
        phase: "installing",
        message: "Starting installer.",
        error: null,
      },
      "install"
    );
    try {
      const result = shell?.openPath
        ? await shell.openPath(downloadedInstallerPath)
        : "openPath is unavailable";
      if (typeof result === "string" && result.trim()) {
        throw {
          code: "UPDATE_INSTALL_OPEN_FAILED",
          message: result,
        };
      }
      setUpdateStatus(
        {
          phase: "installing",
          message: "Installer started. Follow the on-screen instructions to update.",
          error: null,
        },
        "install"
      );
      // macOS does not replace an app that is open: with TeX64 still running,
      // dragging the new one into Applications was refused. The files were
      // saved before this (installUpdate in the renderer), and the quit asks
      // the editor once more. Give the disk image a moment to come up first.
      if (appPlatform === "darwin" && typeof quitApp === "function") {
        setTimeout(quitApp, INSTALLER_OPENS_MS).unref?.();
      }
    } catch (error) {
      setUpdateStatus(
        {
          phase: "error",
          message: "Failed to start installer.",
          error: toUpdateErrorPayload(error, "UPDATE_INSTALL_FAILED"),
        },
        "install"
      );
      if (payload?.openFallbackOnError && shell?.openExternal) {
        const fallbackUrl = resolveUpdateFallbackUrl();
        if (fallbackUrl) {
          await shell.openExternal(fallbackUrl).catch(() => {});
        }
      }
    }
  };
  const handleUpdateStatusGet = async () => {
    if (isStoreManagedUpdates) {
      return emitMicrosoftStoreUpdateState("status");
    }
    if (latestUpdateSnapshot) {
      sendToRenderer("platform:update", { source: "status", update: latestUpdateSnapshot });
    }
    emitUpdateStatus("status");
  };
  return {
    handleUpdateCheck,
    handleUpdateDownload,
    handleUpdateInstall,
    handleUpdateStatusGet,
  };
};
module.exports = {
  createUpdateHandlers,
};
