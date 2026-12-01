"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { readPe, PE_MACHINE_X64 } = require("./pe-imports.cjs");

// Windows: the clone library is packaged (users have no compiler). It must
// match the packaged source, be x64, and need nothing Windows does not ship.
function verifyWindowsShim({ appOutDir, arch }) {
  if (arch !== 1) throw new Error(`Unsupported TDOM package architecture: ${arch}`);
  const dir = path.join(appOutDir, "resources/app.asar.unpacked/Resources/tdom-engine/engine/checkpoint");
  const so = path.join(dir, "prebuilt/tdomfork-win32-x64.so");
  const hash = createHash("sha256").update(fs.readFileSync(path.join(dir, "tdomfork-win.c"))).digest("hex");
  if (fs.readFileSync(`${so}.sha256`, "utf8").trim() !== hash) throw new Error(`Stale packaged TDOM shim: ${so}`);
  const { machine, imports } = readPe(so);
  if (machine !== PE_MACHINE_X64) throw new Error(`Wrong architecture or invalid TDOM native binary: ${so}`);
  const foreign = imports.filter(name => !/^(kernel32|msvcrt|ucrtbase|ntdll)\.dll$|^api-ms-win-/i.test(name));
  if (foreign.length) throw new Error(`Packaged TDOM shim needs libraries Windows does not ship: ${foreign.join(", ")}`);
  fs.accessSync(path.join(dir, "forkshim-probe.lua"));
}

function verifyPackagedShim({ appOutDir, electronPlatformName, arch, packager }) {
  if (electronPlatformName === "win32") {
    verifyWindowsShim({ appOutDir, arch });
    // The engine's Poppler travels with it (scripts/fetch-poppler-runtime-win.cjs).
    require("./fetch-poppler-runtime-win.cjs").verifyRuntime(
      path.join(appOutDir, "resources/app.asar.unpacked/Resources/poppler/win32-x64"));
    return;
  }
  if (electronPlatformName !== "darwin") return;
  // electron-builder uses builder-util's numeric Arch enum (x64=1, arm64=3).
  const target = ({ 1: "x64", 3: "arm64" })[arch];
  if (!target) throw new Error(`Unsupported TDOM package architecture: ${arch}`);
  // The bundle is named after productName, which a local beta build overrides.
  const appName = `${packager?.appInfo?.productFilename || "TeX64"}.app`;
  const dir = path.join(appOutDir, appName, "Contents/Resources/app.asar.unpacked/Resources/tdom-engine/engine/checkpoint");
  const so = path.join(dir, `prebuilt/tdomfork-darwin-${target}.so`);
  const hash = createHash("sha256").update(fs.readFileSync(path.join(dir, "tdomfork.c"))).digest("hex");
  if (fs.readFileSync(`${so}.sha256`, "utf8").trim() !== hash) {
    throw new Error(`Stale packaged TDOM shim: ${so}`);
  }
  const helper = path.join(dir, `prebuilt/tdom-synctex-batch-darwin-${target}`);
  const { syncTeXBatchSourceHash } = require(path.join(dir, "synctex-batch.js"));
  if (fs.readFileSync(helper + ".sha256", "utf8").trim() !== syncTeXBatchSourceHash()) {
    throw new Error(`Stale packaged SyncTeX helper: ${helper}`);
  }
  fs.accessSync(helper, fs.constants.X_OK);
  const cpu = target === "arm64" ? 0x0100000c : 0x01000007;
  for (const executable of [so, helper]) {
    const bytes = fs.readFileSync(executable);
    if (bytes.length < 8 || bytes.readUInt32LE(0) !== 0xfeedfacf || bytes.readUInt32LE(4) !== cpu) {
      throw new Error(`Wrong architecture or invalid TDOM native binary: ${executable}`);
    }
  }
  fs.accessSync(path.join(dir, "forkshim-probe.lua"));
}

module.exports = verifyPackagedShim;
module.exports.verifyWindowsShim = verifyWindowsShim;
