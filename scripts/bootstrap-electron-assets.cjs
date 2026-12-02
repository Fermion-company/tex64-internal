#!/usr/bin/env node
const { execFileSync } = require("node:child_process");
const fsp = require("node:fs/promises");
const path = require("node:path");
const plist = require("plist");

const projectRoot = process.cwd();

const execInherit = (command, args, options = {}) => {
  execFileSync(command, args, { stdio: "inherit", ...options });
};

const fileExists = async (filePath) => {
  try {
    const stats = await fsp.stat(filePath);
    return stats.isFile();
  } catch {
    return false;
  }
};

const ensureDir = async (dirPath) => {
  await fsp.mkdir(dirPath, { recursive: true });
};

const dirExists = async (dirPath) => {
  try {
    const stats = await fsp.stat(dirPath);
    return stats.isDirectory();
  } catch {
    return false;
  }
};

const copyDirectory = async (sourceDir, destinationDir) => {
  if (!(await dirExists(sourceDir))) {
    console.error(`ERROR: source directory not found: ${sourceDir}`);
    process.exit(1);
  }
  await ensureDir(path.dirname(destinationDir));
  await fsp.rm(destinationDir, { recursive: true, force: true });
  await fsp.cp(sourceDir, destinationDir, { recursive: true });
};

const writeFileIfMissing = async (filePath, content, encoding = "utf8") => {
  if (await fileExists(filePath)) {
    return false;
  }
  await ensureDir(path.dirname(filePath));
  await fsp.writeFile(filePath, content, encoding);
  return true;
};

const resolvePath = (...parts) => path.resolve(projectRoot, ...parts);

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ICO_MAGIC = Buffer.from([0x00, 0x00, 0x01, 0x00]);

const hasMagic = async (filePath, magic) => {
  try {
    const handle = await fsp.open(filePath, "r");
    try {
      const buffer = Buffer.alloc(magic.length);
      await handle.read(buffer, 0, buffer.length, 0);
      return buffer.equals(magic);
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
};

const isPngFile = (filePath) => hasMagic(filePath, PNG_MAGIC);

const DEFAULT_ENTITLEMENTS = {
  "com.apple.security.cs.allow-jit": true,
  "com.apple.security.cs.allow-unsigned-executable-memory": true,
  "com.apple.security.cs.disable-library-validation": true,
};

const DEFAULT_LICENSE_TEXT = `Copyright (c) 2026 TeX64 contributors.
All rights reserved.

This repository and its contents are proprietary unless a separate written
license grants additional rights.

No permission is granted to use, copy, modify, merge, publish, distribute,
sublicense, or sell this software except as expressly authorized in writing.
`;

const ensureEntitlements = async () => {
  const audioInput = "com.apple.security.device.audio-input";
  for (const filename of ["entitlements.mac.plist", "entitlements.mac.inherit.plist"]) {
    const target = resolvePath("build", filename);
    const existing = await fsp.readFile(target, "utf8").catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    const settings = existing === null ? { ...DEFAULT_ENTITLEMENTS } : plist.parse(existing);
    if (settings[audioInput] === true) continue;
    settings[audioInput] = true;
    await ensureDir(path.dirname(target));
    await fsp.writeFile(target, plist.build(settings), "utf8");
  }
};

const ensureLicense = async () => {
  const created = await writeFileIfMissing(
    resolvePath("LICENSE"),
    DEFAULT_LICENSE_TEXT
  );
  if (created) {
    console.log("Created LICENSE.");
  }
};

const ensurePdfjsAssets = async () => {
  const sourceBase = resolvePath("node_modules", "pdfjs-dist");
  const destinationBase = resolvePath("Resources", "web", "pdfjs");
  for (const directory of ["cmaps", "standard_fonts", "wasm"]) {
    await copyDirectory(
      path.join(sourceBase, directory),
      path.join(destinationBase, directory)
    );
  }
  console.log("Synced PDF.js font and decoder assets.");
};

const ensureMacIcons = async () => {
  if (process.platform !== "darwin") {
    return;
  }

  const sourceJpg = resolvePath("Resources", "web", "assets", "icon.jpg");
  if (!(await fileExists(sourceJpg))) {
    console.error(`ERROR: icon source not found: ${sourceJpg}`);
    process.exit(1);
  }

  const iconDir = resolvePath("Resources", "icons");
  await ensureDir(iconDir);

  const pngPath = resolvePath("Resources", "icons", "tex64.png");
  if (!(await fileExists(pngPath)) || !(await isPngFile(pngPath))) {
    execInherit("sips", ["-s", "format", "png", "-Z", "1024", sourceJpg, "--out", pngPath]);
  }

  const iconsetDir = resolvePath("Resources", "icons", "tex64.iconset");
  const icnsPath = resolvePath("Resources", "icons", "tex64.icns");
  if (await fileExists(icnsPath)) {
    return;
  }

  await ensureDir(iconsetDir);

  const sizes = [
    { name: "icon_16x16.png", size: 16 },
    { name: "icon_16x16@2x.png", size: 32 },
    { name: "icon_32x32.png", size: 32 },
    { name: "icon_32x32@2x.png", size: 64 },
    { name: "icon_128x128.png", size: 128 },
    { name: "icon_128x128@2x.png", size: 256 },
    { name: "icon_256x256.png", size: 256 },
    { name: "icon_256x256@2x.png", size: 512 },
    { name: "icon_512x512.png", size: 512 },
    { name: "icon_512x512@2x.png", size: 1024 },
  ];

  for (const { name, size } of sizes) {
    const outPath = path.join(iconsetDir, name);
    if ((await fileExists(outPath)) && (await isPngFile(outPath))) {
      continue;
    }
    execInherit("sips", [
      "-s",
      "format",
      "png",
      "-z",
      String(size),
      String(size),
      sourceJpg,
      "--out",
      outPath,
    ]);
  }

  execInherit("iconutil", ["--convert", "icns", "--output", icnsPath, iconsetDir]);
};

const ensureAppxAssets = async () => {
  const sourceDir = resolvePath("Resources", "icons", "appx");
  const required = [
    "StoreLogo.png",
    "Square150x150Logo.png",
    "Square44x44Logo.png",
    "Wide310x150Logo.png",
  ];
  for (const name of required) {
    const assetPath = path.join(sourceDir, name);
    if (!(await isPngFile(assetPath))) {
      throw new Error(`Missing or invalid tracked AppX icon: ${assetPath}`);
    }
  }
  await copyDirectory(sourceDir, resolvePath("build", "appx"));
};

const ensureWindowsIcons = async () => {
  if (process.platform !== "win32") {
    return;
  }
  const icoPath = resolvePath("Resources", "icons", "tex64.ico");
  if (!(await hasMagic(icoPath, ICO_MAGIC))) {
    throw new Error(`Missing or invalid tracked Windows icon: ${icoPath}`);
  }
};

const ensureTexlab = async () => {
  // texlab is bundled into the distributable (see NOTICE.md for GPL-3.0
  // attribution). Fetch both macOS arches, or the active Windows x64 binary.
  const fetchScript = resolvePath("scripts", "fetch-texlab.cjs");
  const args = process.platform === "darwin" ? ["--mac"] : [];
  execInherit(process.execPath, [fetchScript, ...args]);
};

const main = async () => {
  await ensureEntitlements();
  await ensureLicense();
  await ensurePdfjsAssets();
  await ensureMacIcons();
  await ensureAppxAssets();
  await ensureWindowsIcons();
  await ensureTexlab();
  if (process.platform === "darwin") {
    execInherit(process.execPath, [resolvePath("scripts", "fetch-git-runtime.cjs"), "--mac"]);
  }
  // Poppler for the TDOM preview. Release jobs set TEX64_TARGET_ARCH, so
  // each macOS package carries only its own architecture's tools; Windows
  // packages are x64.
  const arch = process.env.TEX64_TARGET_ARCH;
  if (process.platform === "darwin") {
    execInherit(process.execPath, [resolvePath("scripts", "fetch-poppler-runtime.cjs"), ...(arch ? ["--arch", arch] : ["--mac"])]);
  } else if (process.platform === "win32") {
    execInherit(process.execPath, [resolvePath("scripts", "fetch-poppler-runtime.cjs"), "--arch", arch || "x64"]);
  }
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
