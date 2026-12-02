"use strict";

// afterPack (before signing): a macOS package must carry the bundled Poppler
// for its own architecture, unpacked from the asar, byte-identical to what
// scripts/fetch-poppler-runtime.cjs verified, with its legal files. When the
// build host can execute that architecture (natively or via Rosetta) the
// tools are also run in an environment without Homebrew.
const fs = require("node:fs");
const path = require("node:path");
const { inventory } = require("./fetch-git-runtime.cjs");
const { checkLayout, canExecute, checkExecution } = require("./poppler-runtime-check.cjs");
const manifest = require("./poppler-runtime-manifest.json");

async function verifyPackagedPoppler({ appOutDir, electronPlatformName, arch, packager }) {
  if (electronPlatformName !== "darwin") return;
  // electron-builder uses builder-util's numeric Arch enum (x64=1, arm64=3).
  const target = ({ 1: "x64", 3: "arm64" })[arch];
  if (!target) throw new Error(`Unsupported Poppler package architecture: ${arch}`);
  const key = `darwin-${target}`;
  const appName = `${packager?.appInfo?.productFilename || "TeX64"}.app`;
  const base = path.join(appOutDir, appName, "Contents/Resources/app.asar.unpacked/Resources/poppler");
  const root = path.join(base, key);
  let marker;
  try {
    marker = JSON.parse(fs.readFileSync(path.join(root, "tex64-runtime.json"), "utf8"));
  } catch (error) {
    throw new Error(`Packaged app has no bundled Poppler for ${key} (${error.message}). Run npm run poppler:fetch.`);
  }
  if (marker.schema !== 1 || marker.target !== key || marker.popplerVersion !== manifest.popplerVersion) {
    throw new Error(`Packaged Poppler marker does not match ${key} / ${manifest.popplerVersion}: ${root}`);
  }
  // Paths and contents must match; permission bits are left to the packager
  // (checkLayout still requires the three tools to be executable).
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
