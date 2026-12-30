#!/usr/bin/env node
"use strict";

// Builds the production app bundle (the very same bundle electron-builder puts
// inside the dmg) and installs it into /Applications on this Mac.
//
//   node scripts/install-local-app.cjs               # build + install + relaunch if it was running
//   node scripts/install-local-app.cjs --skip-build  # install whatever is already in dist/
//   node scripts/install-local-app.cjs --launch      # always start the app afterwards
//   node scripts/install-local-app.cjs --from-hook   # git hook mode (lock, change filter, quiet)
//   node scripts/install-local-app.cjs --keep-engine # package Resources/tdom-engine as it is
//
// Before packaging, node_modules are brought to what the lockfiles name and
// Resources/tdom-engine to the commit release.yml pins (local-deploy-inputs.cjs),
// so the installed app is this commit's and not what the checkout last held.
//
// Without a Developer ID identity on this machine, electron-builder is told not
// to sign and leaves a broken seal behind. We sign the bundle ad-hoc with the
// production entitlements so the installed app behaves like the shipped one.

const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  RELEASE_WORKFLOW,
  inLinkedWorktree,
  installDependencies,
  lastCommitMovedEnginePin,
  syncPinnedEngine,
} = require("./local-deploy-inputs.cjs");

const repoRoot = path.resolve(__dirname, "..");
const APP_BASENAME = "TeX64.app";
const BUNDLE_ID = "com.wedd.tex64";
const DEFAULT_TARGET = path.join("/Applications", APP_BASENAME);
const LOCK_DIR = path.join(os.homedir(), "Library", "Caches", "TeX64", "local-deploy.lock");
const RERUN_FLAG = path.join(os.homedir(), "Library", "Caches", "TeX64", "local-deploy.rerun");
const LOCAL_SIGNING_NAME = "TeX64 Local Signing";
const LOCAL_SIGNING_KEYCHAIN = path.join(os.homedir(), "Library", "Keychains", "tex64-local-signing.keychain-db");

// Commits that only touch these never change the packaged app.
const IRRELEVANT_PREFIXES = [
  "docs/",
  "tests/",
  "marketing/",
  "marketing-video/",
  "prototypes/",
  "store/",
  "api/",
  "test-workspace/",
  "test-sample-hover/",
  "testing/",
  ".github/",
];
const IRRELEVANT_FILES = ["TODO.md", "CLAUDE.md", "AGENTS.md", "README.md", "LICENSE", "vercel.json"];

// Every folder whose node_modules goes into the bundle, with npm's arguments.
const DEPENDENCIES = [
  ["", ["ci", "--no-audit", "--no-fund"]],
  ["services/tex64-ai", ["ci", "--no-audit", "--no-fund"]],
  // As build-mathlive-fork.cjs installs them when they are absent.
  ["web-src/math/fork", ["ci", "--silent", "--ignore-scripts"]],
];

const options = parseArgs(process.argv.slice(2));

function parseArgs(argv) {
  const parsed = {
    skipBuild: false,
    launch: null, // null = relaunch only when it was running
    fromHook: false,
    force: false,
    keepEngine: false,
    target: DEFAULT_TARGET,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--skip-build") parsed.skipBuild = true;
    else if (arg === "--launch") parsed.launch = true;
    else if (arg === "--no-launch") parsed.launch = false;
    else if (arg === "--from-hook") parsed.fromHook = true;
    else if (arg === "--force") parsed.force = true;
    else if (arg === "--keep-engine") parsed.keepEngine = true;
    else if (arg === "--target" || arg.startsWith("--target=")) {
      const value = arg === "--target" ? argv[++i] : arg.slice("--target=".length);
      if (!value || value.startsWith("--")) throw new Error("--target requires an application bundle path");
      parsed.target = path.resolve(value);
    }
    else {
      console.error(`ERROR: unknown argument: ${arg}`);
      process.exit(1);
    }
  }
  return parsed;
}

function log(message) {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  const stamp =
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
    `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  console.log(`[local-deploy ${stamp}] ${message}`);
}

function run(command, args, extra = {}) {
  return execFileSync(command, args, {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: "pipe",
    ...extra,
  });
}

function runInherit(command, args, extra = {}) {
  execFileSync(command, args, { cwd: repoRoot, stdio: "inherit", ...extra });
}

function tryRun(command, args, extra = {}) {
  const result = spawnSync(command, args, {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: "pipe",
    ...extra,
  });
  return { ok: result.status === 0, stdout: result.stdout || "", stderr: result.stderr || "" };
}

function requireMacOs() {
  if (process.platform !== "darwin") {
    console.error("ERROR: this installer only works on macOS.");
    process.exit(1);
  }
}

// ---------------------------------------------------------------- lock

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error && error.code === "EPERM";
  }
}

function acquireLock() {
  fs.mkdirSync(path.dirname(LOCK_DIR), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.mkdirSync(LOCK_DIR);
      fs.writeFileSync(path.join(LOCK_DIR, "pid"), String(process.pid), "utf8");
      return true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const holder = Number.parseInt(readIfExists(path.join(LOCK_DIR, "pid")) || "", 10);
      if (Number.isInteger(holder) && pidAlive(holder)) return false;
      // Stale lock (crashed run, or the Mac slept through one) — take it over.
      fs.rmSync(LOCK_DIR, { recursive: true, force: true });
    }
  }
  return false;
}

function releaseLock() {
  fs.rmSync(LOCK_DIR, { recursive: true, force: true });
}

function readIfExists(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8").trim();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- hook filter

function commitTouchesApp() {
  if (options.force) return true;
  const revs = tryRun("git", ["rev-list", "--max-count=2", "HEAD"]);
  if (!revs.ok) return true;
  const list = revs.stdout.split("\n").filter(Boolean);
  if (list.length < 2) return true; // root commit: build it
  const diff = tryRun("git", ["diff", "--name-only", "HEAD~1", "HEAD"]);
  if (!diff.ok) return true;
  const files = diff.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  if (files.length === 0) return false;
  return files.some((file) => {
    if (file === RELEASE_WORKFLOW) return lastCommitMovedEnginePin(repoRoot);
    if (IRRELEVANT_FILES.includes(file)) return false;
    if (file.endsWith(".md") && !file.includes("/")) return false;
    return !IRRELEVANT_PREFIXES.some((prefix) => file.startsWith(prefix));
  });
}

// ---------------------------------------------------------------- build

function packagedAppPath() {
  const dirName = process.arch === "arm64" ? "mac-arm64" : "mac";
  return path.join(repoRoot, "dist", dirName, APP_BASENAME);
}

async function build() {
  for (const [dir, args] of DEPENDENCIES) {
    installDependencies(path.join(repoRoot, dir), { args, run: runInherit, log });
  }
  if (options.keepEngine) {
    log("keeping Resources/tdom-engine as it is (--keep-engine).");
  } else if (!(await syncPinnedEngine({ repoRoot, log }))) {
    log("Resources/tdom-engine already holds the pinned TDOM engine.");
  }
  log("packaging production bundle (npm run electron:pack)…");
  // Left to itself, electron-builder signs with any certificate it finds, such
  // as the Apple Development one of Xcode: file by file, each with a timestamp
  // from Apple's server (11 minutes), and signBundle then replaces all of it.
  runInherit("npm", ["run", "-s", "electron:pack"], {
    env: hasDeveloperIdIdentity() ? process.env : { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: "false" },
  });
}

// ---------------------------------------------------------------- signing

const MACHO_MAGICS = new Set([0xfeedfacf, 0xcffaedfe, 0xfeedface, 0xcefaedfe, 0xcafebabe, 0xbebafeca]);

function isMachO(filePath) {
  let handle;
  try {
    handle = fs.openSync(filePath, "r");
    const buffer = Buffer.alloc(4);
    if (fs.readSync(handle, buffer, 0, 4, 0) < 4) return false;
    return MACHO_MAGICS.has(buffer.readUInt32BE(0)) || MACHO_MAGICS.has(buffer.readUInt32LE(0));
  } catch {
    return false;
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
}

function collectMachOFiles(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) collectMachOFiles(full, out);
    else if (entry.isFile() && isMachO(full)) out.push(full);
  }
  return out;
}

function hasDeveloperIdIdentity() {
  const result = tryRun("security", ["find-identity", "-v", "-p", "codesigning"]);
  return result.ok && result.stdout.includes("Developer ID Application");
}

function findLocalSigningIdentity() {
  if (!fs.existsSync(LOCAL_SIGNING_KEYCHAIN)) return null;
  const result = tryRun("security", ["find-identity", "-v", "-p", "codesigning", LOCAL_SIGNING_KEYCHAIN]);
  return result.ok && result.stdout.includes(LOCAL_SIGNING_NAME)
    ? { name: LOCAL_SIGNING_NAME, keychain: LOCAL_SIGNING_KEYCHAIN }
    : null;
}

function signingArgs(identity) {
  return identity
    ? ["--sign", identity.name, "--keychain", identity.keychain]
    : ["--sign", "-"];
}

function codesign(target, identity, { entitlements, deep } = {}) {
  const args = ["--force", ...signingArgs(identity), "--timestamp=none", "--options", "runtime"];
  if (deep) args.push("--deep");
  if (entitlements) args.push("--entitlements", entitlements);
  args.push(target);
  const result = tryRun("codesign", args);
  if (!result.ok) {
    throw new Error(`codesign failed for ${target}\n${result.stderr.trim()}`);
  }
}

function signBundle(appPath, identity) {
  const entitlements = path.join(repoRoot, "build", "entitlements.mac.plist");
  const inherit = path.join(repoRoot, "build", "entitlements.mac.inherit.plist");
  if (!fs.existsSync(entitlements) || !fs.existsSync(inherit)) {
    throw new Error("entitlements plists are missing — run `npm run dist:prep` first.");
  }

  log(identity
    ? `signing the bundle with ${identity.name}…`
    : "ad-hoc signing the bundle (no Developer ID on this Mac)…");

  // Deepest first: loose binaries, then frameworks, then helpers, then the app.
  const resources = path.join(appPath, "Contents", "Resources");
  for (const file of collectMachOFiles(resources)) {
    const result = tryRun("codesign", ["--force", ...signingArgs(identity), "--timestamp=none", file]);
    if (!result.ok) log(`WARN: could not sign ${path.relative(appPath, file)}: ${result.stderr.trim()}`);
  }

  const frameworksDir = path.join(appPath, "Contents", "Frameworks");
  const frameworkEntries = fs.existsSync(frameworksDir) ? fs.readdirSync(frameworksDir) : [];
  for (const name of frameworkEntries.filter((entry) => entry.endsWith(".framework"))) {
    codesign(path.join(frameworksDir, name), identity, { deep: true });
  }
  for (const name of frameworkEntries.filter((entry) => entry.endsWith(".app"))) {
    codesign(path.join(frameworksDir, name), identity, { deep: true, entitlements: inherit });
  }
  codesign(appPath, identity, { entitlements });

  const verify = tryRun("codesign", ["--verify", "--strict", "--verbose=2", appPath]);
  if (!verify.ok) {
    throw new Error(`signature verification failed:\n${verify.stderr.trim()}`);
  }
  const requirement = tryRun("codesign", ["-d", "-r-", appPath]);
  const requirementText = `${requirement.stdout}${requirement.stderr}`.trim();
  if (identity && !requirementText.includes("certificate leaf")) {
    throw new Error(`stable designated requirement was not created:\n${requirementText}`);
  }
  if (requirementText) log(`designated requirement: ${requirementText.replace(/\s+/g, " ")}`);
  log("signature verified.");
}

// ---------------------------------------------------------------- install

function checkInstallTarget(target) {
  if (path.extname(target).toLowerCase() !== ".app") {
    throw new Error(`Expected a .app bundle as the installation target: ${target}`);
  }
  const existing = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!existing) return false;
  const id = existing.isDirectory() && tryRun("/usr/bin/plutil", [
    "-extract", "CFBundleIdentifier", "raw", "-o", "-", path.join(target, "Contents", "Info.plist"),
  ]);
  if (!id || !id.ok || id.stdout.trim() !== BUNDLE_ID) {
    throw new Error(`Existing target is not a TeX64 application bundle: ${target}`);
  }
  return true;
}

function runningAppPids(appPath) {
  const executable = path.join(fs.realpathSync(appPath), "Contents", "MacOS", "TeX64");
  const output = run("ps", ["-axww", "-o", "pid=,comm="]);
  return output.split("\n").flatMap(line => {
    const match = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (!match || !match[2].endsWith("/Contents/MacOS/TeX64")) return [];
    try {
      return fs.realpathSync(match[2]) === executable ? [Number(match[1])] : [];
    } catch {
      return [];
    }
  });
}

function sleepMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.round(ms));
}

function quitRunningApp(appPath) {
  const pids = runningAppPids(appPath);
  if (!pids.length) return false;
  log("asking the running TeX64 to quit…");
  run("osascript", ["-l", "JavaScript", "-e", `
    ObjC.import("AppKit");
    function run(pids) {
      for (const pid of pids) {
        const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(pid));
        if (app) app.terminate;
      }
    }`, "--", ...pids.map(String)]);
  for (let waited = 0; waited < 15000; waited += 500) {
    if (runningAppPids(appPath).length === 0) return true;
    sleepMs(500);
  }
  throw new Error("TeX64 is still running. Finish saving and close it before updating.");
}

function assertWritableParent(target) {
  const parent = path.dirname(target);
  try {
    fs.accessSync(parent, fs.constants.W_OK);
  } catch {
    console.error(
      `ERROR: ${parent} is not writable by this user. Move the target with --target, or fix the permissions.`,
    );
    process.exit(1);
  }
}

function install(sourceApp, target) {
  assertWritableParent(target);
  const parent = path.dirname(target);
  checkInstallTarget(target);
  const temporary = fs.mkdtempSync(path.join(parent, ".tex64-install-"));
  const staging = path.join(temporary, "new.app");
  const backup = path.join(temporary, "previous.app");
  let backupNeedsRestore = false;
  try {
    log(`copying bundle into ${parent}…`);
    runInherit("ditto", [sourceApp, staging]);
    if (!checkInstallTarget(staging)) throw new Error("Missing staged application");
    if (checkInstallTarget(target)) {
      fs.renameSync(target, backup);
      backupNeedsRestore = true;
    }
    try {
      // Recheck the actual item we moved before disposing of it.
      if (backupNeedsRestore) checkInstallTarget(backup);
      fs.renameSync(staging, target);
    } catch (error) {
      if (backupNeedsRestore) {
        fs.renameSync(backup, target);
        backupNeedsRestore = false;
      }
      throw error;
    }
    backupNeedsRestore = false;
  } finally {
    if (backupNeedsRestore) log(`Previous application preserved at ${backup}`);
    else fs.rmSync(temporary, { recursive: true, force: true });
  }

  tryRun("xattr", ["-dr", "com.apple.quarantine", target]);
  tryRun("/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister", [
    "-f",
    target,
  ]);
  log(`installed: ${target}`);
}

// ---------------------------------------------------------------- main

async function deployOnce() {
  const target = options.target;
  checkInstallTarget(target);
  const sourceApp = packagedAppPath();
  if (!options.skipBuild) {
    await build();
  }
  if (!fs.existsSync(sourceApp)) {
    console.error(`ERROR: packaged app not found at ${sourceApp}. Run without --skip-build.`);
    process.exit(1);
  }
  if (hasDeveloperIdIdentity()) {
    log("Developer ID identity found — keeping electron-builder's signature.");
  } else {
    const localIdentity = findLocalSigningIdentity();
    signBundle(sourceApp, localIdentity);
    if (!localIdentity) {
      log("ad-hoc 署名のため、再ビルドのたびに macOS のファイルアクセス許可がリセットされます。`npm run sign:local-identity` で安定署名にできます。");
    }
  }

  const wasRunning = checkInstallTarget(target) && quitRunningApp(target);
  install(sourceApp, target);

  const shouldLaunch = options.launch === null ? wasRunning : options.launch;
  if (shouldLaunch) {
    log("relaunching…");
    tryRun("open", ["-a", target]);
  }
}

async function main() {
  requireMacOs();

  // Sessions commit work in progress in linked worktrees (scratch checkouts of
  // this repository). Only a commit in the main working tree stands for what
  // the installed app should be; a worktree's build is installed by asking.
  if (options.fromHook && !options.force && inLinkedWorktree(repoRoot)) {
    log("commit in a linked worktree — skipping the local deploy (run `npm run deploy:local` there to install it).");
    return;
  }

  if (options.fromHook && !commitTouchesApp()) {
    log("commit touches no packaged files — skipping the local deploy.");
    return;
  }

  if (!acquireLock()) {
    if (options.fromHook) {
      fs.mkdirSync(path.dirname(RERUN_FLAG), { recursive: true });
      fs.writeFileSync(RERUN_FLAG, new Date().toISOString(), "utf8");
      log("another local deploy is running — queued a re-run after it finishes.");
      return;
    }
    console.error("ERROR: another local deploy is already running.");
    process.exit(1);
  }

  try {
    await deployOnce();
    // A commit that landed while we were building queued a re-run.
    if (fs.existsSync(RERUN_FLAG)) {
      fs.rmSync(RERUN_FLAG, { force: true });
      log("a newer commit arrived during the build — deploying again.");
      options.skipBuild = false;
      await deployOnce();
    }
    log("done.");
  } finally {
    releaseLock();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
