"use strict";

// What a local deploy lines up before it packages, so the app it installs is
// the one a release of this commit would carry:
//
//   - node_modules as the lockfiles name them;
//   - Resources/tdom-engine at the commit .github/workflows/release.yml pins.
//
// `npm run electron:pack` takes both as it finds them. A lockfile that had
// moved on stopped every deploy at the AI server's build, and the vendored
// engine stayed at whatever `npm run tdom:sync` had last copied.
//
// Also here: the two questions the commit hook asks of the repository.

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { syncTdomEngine, gitEnvironment } = require("./sync-tdom-engine.cjs");

const RELEASE_WORKFLOW = ".github/workflows/release.yml";
const ENGINE_CACHE = path.join(os.homedir(), "Library", "Caches", "TeX64", "tdom-engine-src");

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function builtForAnotherPlatform(entry) {
  const excludes = (list, value) => Array.isArray(list) && list.length > 0 &&
    (list.includes(`!${value}`) || (list.some((item) => !item.startsWith("!")) && !list.includes(value)));
  return excludes(entry.os, process.platform) || excludes(entry.cpu, process.arch);
}

// Why node_modules in `dir` is not what its package-lock.json names, or null
// when it is. npm records what it installed in node_modules/.package-lock.json.
function staleDependencies(dir) {
  const lock = readJson(path.join(dir, "package-lock.json"));
  if (!lock || !lock.packages) return null;
  const installed = readJson(path.join(dir, "node_modules", ".package-lock.json"));
  if (!installed || !installed.packages) return "nothing is installed";
  for (const [location, wanted] of Object.entries(lock.packages)) {
    if (!location || wanted.link) continue;
    const name = location.replace(/^node_modules\//, "");
    // npm leaves these out on purpose: packages for another platform,
    // optional ones that did not build, peers nothing asked for.
    const mayBeAbsent = Boolean(wanted.optional || wanted.peer || builtForAnotherPlatform(wanted));
    const have = installed.packages[location];
    if (!have) {
      if (mayBeAbsent) continue;
      return `${name} is missing`;
    }
    if (have.version !== wanted.version) return `${name} is ${have.version}, not ${wanted.version}`;
    // The record is what npm installed, not what is still there.
    if (!mayBeAbsent && !fs.existsSync(path.join(dir, location, "package.json"))) return `${name} is gone from node_modules`;
  }
  return null;
}

// Runs `npm ci` in `dir` when its node_modules fell behind the lockfile.
// Returns whether it installed.
function installDependencies(dir, {
  args = ["ci", "--no-audit", "--no-fund"],
  run = (command, commandArgs, extra) => execFileSync(command, commandArgs, { stdio: "inherit", ...extra }),
  log = () => {},
} = {}) {
  const reason = staleDependencies(dir);
  if (!reason) return false;
  const modules = path.join(dir, "node_modules");
  if (fs.lstatSync(modules, { throwIfNoEntry: false })?.isSymbolicLink()) {
    // `npm ci` would empty the checkout the link points into.
    throw new Error(`${modules} is a link into another checkout and is behind package-lock.json (${reason}). Run \`npm ci\` in that checkout.`);
  }
  log(`node_modules in ${dir} is behind package-lock.json (${reason}) — npm ci…`);
  run("npm", args, { cwd: dir });
  const still = staleDependencies(dir);
  if (still) log(`WARN: after npm ci, ${dir} still differs from its lockfile (${still}).`);
  return true;
}

// The engine a release of this tree bundles, from the workflow's `env`.
function pinnedEngine(workflow) {
  const value = (name) => new RegExp(`^[ \\t]*${name}:[ \\t]*["']?([^\\s"'#]+)["']?[ \\t]*(?:#.*)?$`, "m").exec(workflow || "")?.[1] ?? null;
  const commit = value("TDOM_ENGINE_COMMIT");
  if (!commit || !/^[0-9a-f]{40}$/.test(commit)) return null;
  return { commit, repository: value("TDOM_ENGINE_REPOSITORY") };
}

function enginePinChanged(before, after) {
  return pinnedEngine(before)?.commit !== pinnedEngine(after)?.commit;
}

// git, asked about the repository `cwd` is in. (A hook's own GIT_DIR names the
// working tree the commit was made in, which is the one meant.)
function ask(cwd, args) {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

// Whether `cwd` is a working tree added with `git worktree add`, not the main one.
function inLinkedWorktree(cwd) {
  const answer = ask(cwd, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"]);
  if (!answer) return false;
  const [gitDir, commonDir] = answer.split("\n").map((line) => line.trim()).filter(Boolean);
  return Boolean(gitDir && commonDir && gitDir !== commonDir);
}

// Whether the last commit moved the engine pin: the workflow is not packaged,
// but the engine it names is.
function lastCommitMovedEnginePin(cwd) {
  const at = (rev) => ask(cwd, ["show", `${rev}:${RELEASE_WORKFLOW}`]) ?? "";
  return enginePinChanged(at("HEAD~1"), at("HEAD"));
}

// Checkouts of the engine on this computer come first: they answer without a
// network, and usually already hold the commit that was just pinned.
function engineSources(repoRoot, repository) {
  const local = [process.env.TDOM_ENGINE_DIR, process.env.TEX64_TDOM_ENGINE_DIR, path.join(repoRoot, "..", "tdom-engine")]
    .map((dir) => (dir || "").trim())
    .filter((dir) => dir && fs.existsSync(path.join(dir, ".git")));
  return [...new Set([...local, repository].filter(Boolean))];
}

// Puts the pinned engine commit, and nothing a working tree adds to it, into
// `destinationDir`. Returns false when that copy is already there.
async function syncPinnedEngine({
  repoRoot,
  destinationDir = path.join(repoRoot, "Resources", "tdom-engine"),
  cacheDir = ENGINE_CACHE,
  sources,
  arch,
  log = () => {},
} = {}) {
  const pin = pinnedEngine(fs.readFileSync(path.join(repoRoot, RELEASE_WORKFLOW), "utf8"));
  if (!pin) throw new Error(`${RELEASE_WORKFLOW} names no TDOM_ENGINE_COMMIT.`);

  // Only a copy made here is known to be the commit alone: `npm run tdom:sync`
  // stamps the same commit on a checkout with uncommitted changes.
  const stamp = path.join(destinationDir, "VENDOR.json");
  const vendor = readJson(stamp);
  if (vendor && vendor.commit === pin.commit && vendor.source === cacheDir &&
      fs.existsSync(path.join(destinationDir, "server.js"))) {
    return false;
  }
  // sync-tdom-engine.cjs replaces only a copy it made; say so before fetching.
  const existing = fs.lstatSync(destinationDir, { throwIfNoEntry: false });
  if (existing && (!existing.isDirectory() || (fs.readdirSync(destinationDir).length > 0 && !fs.existsSync(stamp)))) {
    throw new Error(`${destinationDir} is not a copy made by tdom:sync (a link to a checkout, or made by hand), so it is not replaced. --keep-engine packages it as it is.`);
  }

  // Started from a git command (an alias, `rebase -x`, another hook), this
  // process carries GIT_DIR and its companions, and with them `git -C` would
  // act on that repository instead of the cache.
  const git = (...args) => execFileSync("git", ["-C", cacheDir, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: gitEnvironment(),
  });
  fs.mkdirSync(cacheDir, { recursive: true });
  if (!fs.existsSync(path.join(cacheDir, ".git"))) {
    if (fs.readdirSync(cacheDir).length > 0) throw new Error(`${cacheDir} is not empty and is not the engine cache.`);
    git("init", "--quiet");
    git("config", "tex64.enginecache", "true");
  }
  // The checkout below discards whatever the working tree holds, so it is only
  // ever done in a repository this function made.
  let ours = "";
  try {
    ours = git("config", "--local", "--get", "tex64.enginecache").trim();
  } catch {
    /* not set */
  }
  if (ours !== "true") throw new Error(`${cacheDir} is a git checkout this script did not make.`);

  const held = () => {
    try {
      git("cat-file", "-e", `${pin.commit}^{commit}`);
      return true;
    } catch {
      return false;
    }
  };
  const failures = [];
  for (const source of sources ?? engineSources(repoRoot, pin.repository)) {
    if (held()) break;
    // Asked for by name: the pin need not be the tip of a branch, or on one.
    // (Protocol 2 whatever the user's git is set to: the older ones refuse a
    // commit that no ref points at.)
    try {
      git("-c", "protocol.version=2", "fetch", "--quiet", "--no-tags", source, pin.commit);
    } catch (error) {
      failures.push(`${source}: ${String(error.stderr || error.message).trim().split("\n")[0]}`);
    }
  }
  if (!held()) {
    throw new Error([`TDOM engine commit ${pin.commit} (pinned in ${RELEASE_WORKFLOW}) was not found.`, ...failures].join("\n  "));
  }
  git("checkout", "--quiet", "--detach", "--force", pin.commit);
  git("clean", "-fdxq");

  log(`vendoring the pinned TDOM engine ${pin.commit.slice(0, 10)}…`);
  await syncTdomEngine({ sourceDir: cacheDir, destinationDir, arch });
  return true;
}

module.exports = {
  RELEASE_WORKFLOW,
  staleDependencies,
  installDependencies,
  pinnedEngine,
  enginePinChanged,
  inLinkedWorktree,
  lastCommitMovedEnginePin,
  syncPinnedEngine,
};
