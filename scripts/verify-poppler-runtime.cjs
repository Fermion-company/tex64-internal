"use strict";

// afterPack (before signing): a macOS or Windows package must carry the
// bundled Poppler for its own platform and architecture, unpacked from the
// asar, byte-identical to what scripts/fetch-poppler-runtime.cjs verified,
// built from the pinned packages, with its legal files. When the build host
// can execute that runtime (natively, or x64 via Rosetta) the tools are also
// run with nothing but the runtime and the system folders on PATH.
const fs = require("node:fs");
const path = require("node:path");
const { inventory } = require("./fetch-git-runtime.cjs");
const { checkLayout, canExecute, checkExecution } = require("./poppler-runtime-check.cjs");
const manifest = require("./poppler-runtime-manifest.json");

// The packaged app's resources folder: inside the .app bundle on macOS, beside
// the executable on Windows.
function packagedResources({ appOutDir, electronPlatformName, packager }) {
  return electronPlatformName === "darwin"
    ? path.join(appOutDir, `${packager?.appInfo?.productFilename || "TeX64"}.app`, "Contents/Resources")
    : path.join(appOutDir, "resources");
}

async function verifyPackagedPoppler(context) {
  const { electronPlatformName, arch } = context;
  if (electronPlatformName !== "darwin" && electronPlatformName !== "win32") return;
  // electron-builder uses builder-util's numeric Arch enum (x64=1, arm64=3).
  const key = `${electronPlatformName}-${({ 1: "x64", 3: "arm64" })[arch]}`;
  if (!manifest.targets[key]) throw new Error(`Unsupported Poppler package target: ${electronPlatformName} arch ${arch}`);
  const base = path.join(packagedResources(context), "app.asar.unpacked/Resources/poppler");
  const root = path.join(base, key);
  let marker;
  try {
    marker = JSON.parse(fs.readFileSync(path.join(root, "tex64-runtime.json"), "utf8"));
  } catch (error) {
    throw new Error(`Packaged app has no bundled Poppler for ${key} (${error.message}). Run npm run poppler:fetch.`);
  }
  const pins = manifest.targets[key].packages.map(({ name, version, build, sha256 }) => ({ name, version, build, sha256 }));
  if (marker.schema !== 1 || marker.target !== key || marker.popplerVersion !== manifest.popplerVersion ||
      JSON.stringify(marker.packages) !== JSON.stringify(pins)) {
    throw new Error(`Packaged Poppler marker does not match the pinned ${key} packages of Poppler ${manifest.popplerVersion}: ${root}`);
  }
  // Paths and contents must match; permission bits are left to the packager
  // (checkLayout still requires the macOS tools to be executable).
  const contents = (rows) => JSON.stringify(rows.map(([file, , hash]) => [file, hash]));
  if (contents(marker.files) !== contents(await inventory(root))) {
    throw new Error(`Packaged Poppler differs from the verified runtime: ${root}`);
  }
  checkLayout(root, key);
  for (const item of manifest.legal.filter((entry) => entry.targets.includes(key))) {
    fs.accessSync(path.join(base, "legal", item.name));
  }
  if (canExecute(key)) checkExecution(root, key);
  else console.warn(`[poppler] cannot execute ${key} on this host; verified structure only`);
}

module.exports = verifyPackagedPoppler;
