"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  RELEASE_WORKFLOW,
  staleDependencies,
  installDependencies,
  pinnedEngine,
  enginePinChanged,
  inLinkedWorktree,
  lastCommitMovedEnginePin,
  syncPinnedEngine,
} = require("../scripts/local-deploy-inputs.cjs");
const { syncTdomEngine, gitEnvironment } = require("../scripts/sync-tdom-engine.cjs");

const temp = t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tex64-deploy-inputs-")));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  return root;
};
const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
};
const read = file => fs.readFileSync(file, "utf8");
// git in a fixture repository: no hooks, no identity from this computer, and
// none of the variables a surrounding git command would have exported.
const gitIn = dir => (...args) => execFileSync("git", ["-C", dir, "-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
  { encoding: "utf8", env: gitEnvironment() }).trim();
const elsewhere = process.platform === "darwin" ? "win32" : "darwin";
const otherCpu = process.arch === "arm64" ? "x64" : "arm64";

const lockfile = extra => ({
  lockfileVersion: 3,
  packages: {
    "": { name: "fixture" },
    "node_modules/a": { version: "1.0.0" },
    "node_modules/a/node_modules/nested": { version: "3.1.0" },
    "node_modules/optional": { version: "2.0.0", optional: true },
    "node_modules/other-platform": { version: "1.0.0", os: [elsewhere] },
    "node_modules/not-here": { version: "1.0.0", os: [`!${process.platform}`] },
    "node_modules/other-cpu": { version: "1.0.0", cpu: [otherCpu] },
    "node_modules/peer": { version: "1.0.0", peer: true },
    "node_modules/linked": { resolved: "packages/linked", link: true },
    ...extra,
  },
});
// What `npm ci` leaves: its record, and each package's folder.
const install = (dir, packages = {}) => {
  const all = { "node_modules/a": { version: "1.0.0" }, "node_modules/a/node_modules/nested": { version: "3.1.0" }, ...packages };
  fs.rmSync(path.join(dir, "node_modules"), { force: true, recursive: true });
  for (const [location, entry] of Object.entries(all)) write(path.join(dir, location, "package.json"), { version: entry.version });
  write(path.join(dir, "node_modules/.package-lock.json"), { packages: all });
};

test("node_modules are compared with the lockfile, leaving out what npm leaves out", t => {
  const dir = temp(t);
  assert.equal(staleDependencies(dir), null, "no lockfile: nothing to hold node_modules to");
  write(path.join(dir, "package-lock.json"), lockfile());
  assert.equal(staleDependencies(dir), "nothing is installed");

  install(dir);
  assert.equal(staleDependencies(dir), null);

  install(dir, { "node_modules/a": { version: "0.9.0" } });
  assert.equal(staleDependencies(dir), "a is 0.9.0, not 1.0.0");

  install(dir);
  const record = path.join(dir, "node_modules/.package-lock.json");
  write(record, { packages: { "node_modules/a": { version: "1.0.0" } } });
  assert.equal(staleDependencies(dir), "a/node_modules/nested is missing");

  // The case that stopped every deploy: a dependency added to the lockfile
  // after the last install.
  install(dir);
  write(path.join(dir, "package-lock.json"), lockfile({ "node_modules/@scope/added": { version: "5.2.8" } }));
  assert.equal(staleDependencies(dir), "@scope/added is missing");

  // Restricted to this platform is not a reason to be absent.
  write(path.join(dir, "package-lock.json"), lockfile({ "node_modules/for-here": { version: "1.0.0", os: [process.platform], cpu: [process.arch] } }));
  assert.equal(staleDependencies(dir), "for-here is missing");
  install(dir, { "node_modules/for-here": { version: "1.0.0" } });
  assert.equal(staleDependencies(dir), null);

  // npm's record outlives a folder somebody removed. A peer that is recorded
  // but not on disk is as absent as one that was never installed.
  write(path.join(dir, "package-lock.json"), lockfile());
  install(dir, { "node_modules/peer": { version: "1.0.0" } });
  fs.rmSync(path.join(dir, "node_modules/peer"), { recursive: true });
  assert.equal(staleDependencies(dir), null);
  fs.rmSync(path.join(dir, "node_modules/a/node_modules/nested"), { recursive: true });
  assert.equal(staleDependencies(dir), "a/node_modules/nested is gone from node_modules");
});

test("npm ci runs only when node_modules fell behind, and never through a link", t => {
  const dir = temp(t);
  write(path.join(dir, "package-lock.json"), lockfile());
  install(dir);
  const calls = [];
  const run = (...args) => {
    calls.push(args);
    install(dir);
  };
  assert.equal(installDependencies(dir, { run }), false);
  assert.deepEqual(calls, []);

  install(dir, { "node_modules/a": { version: "0.9.0" } });
  const said = [];
  assert.equal(installDependencies(dir, { run, log: line => said.push(line) }), true);
  assert.deepEqual(calls, [["npm", ["ci", "--no-audit", "--no-fund"], { cwd: dir }]]);
  assert.match(said.join("\n"), /a is 0\.9\.0, not 1\.0\.0/);
  assert.equal(said.some(line => line.startsWith("WARN")), false);

  install(dir, { "node_modules/a": { version: "0.9.0" } });
  calls.length = 0;
  installDependencies(dir, { run, args: ["ci", "--ignore-scripts"] });
  assert.deepEqual(calls, [["npm", ["ci", "--ignore-scripts"], { cwd: dir }]]);

  // A scratch checkout whose node_modules is the main checkout's: `npm ci`
  // there would empty the main one.
  const scratch = temp(t);
  write(path.join(scratch, "package-lock.json"), lockfile({ "node_modules/new": { version: "1.0.0" } }));
  fs.symlinkSync(path.join(dir, "node_modules"), path.join(scratch, "node_modules"));
  calls.length = 0;
  assert.throws(() => installDependencies(scratch, { run }), /link into another checkout.*new is missing/);
  assert.deepEqual(calls, []);
  assert.equal(staleDependencies(dir), null, "the linked checkout keeps what it had");
});

const workflow = (commit, repository = "https://example.invalid/engine.git") => `name: Release
env:
  NODE_OPTIONS: --max-old-space-size=4096
  TDOM_ENGINE_REPOSITORY: ${repository}
  TDOM_ENGINE_COMMIT: ${commit}
jobs:
  mac:
    steps:
      - run: |
          git -C "\${engine_dir}" checkout --detach "\${TDOM_ENGINE_COMMIT}"
`;

test("the engine pin is the workflow's env value, and only its commit counts as a change", () => {
  const a = "a".repeat(40), b = "b".repeat(40);
  assert.deepEqual(pinnedEngine(workflow(a)), { commit: a, repository: "https://example.invalid/engine.git" });
  assert.deepEqual(pinnedEngine(workflow(`"${a}"  # bumped`, `'file:///engine'`)), { commit: a, repository: "file:///engine" });
  assert.equal(pinnedEngine(workflow("main")), null, "a branch name is not a pin");
  assert.equal(pinnedEngine('run: git checkout "${TDOM_ENGINE_COMMIT}"'), null);
  assert.equal(pinnedEngine(""), null);

  assert.equal(enginePinChanged(workflow(a), workflow(b)), true);
  assert.equal(enginePinChanged(workflow(a), workflow(a).replace("4096", "8192")), false);
  assert.equal(enginePinChanged("", workflow(a)), true);
  assert.equal(enginePinChanged("", ""), false);
});

test("the hook's questions: which working tree, and whether the commit moved the pin", t => {
  const root = temp(t);
  const main = path.join(root, "main");
  fs.mkdirSync(main);
  assert.equal(inLinkedWorktree(main), false, "not a repository at all");
  execFileSync("git", ["init", "--quiet", main], { env: gitEnvironment() });
  const git = gitIn(main);
  const commit = files => {
    for (const [file, contents] of Object.entries(files)) write(path.join(main, file), contents);
    git("add", "-A");
    git("commit", "--quiet", "-m", "c");
  };
  commit({ [RELEASE_WORKFLOW]: workflow("a".repeat(40)), "electron/main.cjs": "1" });
  assert.equal(lastCommitMovedEnginePin(main), true, "the commit that first names a pin");
  commit({ [RELEASE_WORKFLOW]: workflow("b".repeat(40)) });
  assert.equal(lastCommitMovedEnginePin(main), true);
  commit({ [RELEASE_WORKFLOW]: workflow("b".repeat(40)).replace("4096", "8192") });
  assert.equal(lastCommitMovedEnginePin(main), false, "the workflow changed, the pin did not");
  commit({ "electron/main.cjs": "2" });
  assert.equal(lastCommitMovedEnginePin(main), false);

  assert.equal(inLinkedWorktree(main), false);
  const linked = path.join(root, "linked");
  git("worktree", "add", "--quiet", "--detach", linked);
  assert.equal(inLinkedWorktree(linked), true);
  assert.equal(inLinkedWorktree(path.join(linked, "electron")), true);
  assert.equal(inLinkedWorktree(main), false, "the main working tree stays the main one");
});

// An engine repository with two commits on its branch, a third that only a
// tag reaches, and a working tree that has moved on from all of them. The
// native build is a stand-in, as in tdom-packaging.test.cjs.
const engineRepository = root => {
  const dir = path.join(root, "engine-checkout");
  write(path.join(dir, "package.json"), '{"type":"module"}');
  write(path.join(dir, "engine/checkpoint/forkshim.js"), `
    import fs from 'node:fs'; import path from 'node:path';
    export async function buildPrebuiltShim({ sourceDir, arch, platform }) {
      const out = path.join(sourceDir, 'prebuilt', 'tdomfork-' + platform + '-' + arch + '.so');
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, 'shim');
      return out;
    }
  `);
  write(path.join(dir, "engine/checkpoint/synctex-batch.js"), `
    export function buildPrebuiltSyncTeXHelper({ arch }) { return 'helper-' + arch; }
  `);
  execFileSync("git", ["init", "--quiet", dir], { env: gitEnvironment() });
  const git = gitIn(dir);
  const commit = contents => {
    write(path.join(dir, "server.js"), contents);
    git("add", "-A");
    git("commit", "--quiet", "-m", contents);
    return git("rev-parse", "HEAD");
  };
  const first = commit("first");
  const second = commit("second");
  const branch = git("rev-parse", "--abbrev-ref", "HEAD");
  git("checkout", "--quiet", "--detach");
  const tagged = commit("tagged");
  git("tag", "release-candidate");
  git("checkout", "--quiet", branch);
  write(path.join(dir, "server.js"), "uncommitted");
  write(path.join(dir, "engine/stray.js"), "untracked");
  return { dir, git, first, second, tagged };
};

test("the vendored engine is the pinned commit alone, fetched from a checkout that has it", { skip: process.platform !== "darwin" }, async t => {
  const root = temp(t);
  const engine = engineRepository(root);
  const repoRoot = path.join(root, "host");
  const destinationDir = path.join(repoRoot, "Resources/tdom-engine");
  const cacheDir = path.join(root, "cache");
  const pin = commit => write(path.join(repoRoot, RELEASE_WORKFLOW), workflow(commit));
  const sync = (extra = {}) => syncPinnedEngine({ repoRoot, cacheDir, sources: [engine.dir], ...extra });
  const vendor = () => JSON.parse(read(path.join(destinationDir, "VENDOR.json")));

  pin(engine.first);
  assert.equal(await sync(), true);
  assert.equal(read(path.join(destinationDir, "server.js")), "first");
  assert.equal(vendor().commit, engine.first);
  assert.equal(fs.existsSync(path.join(destinationDir, "engine/stray.js")), false);
  assert.equal(fs.existsSync(path.join(destinationDir, `engine/checkpoint/prebuilt/tdomfork-darwin-${process.arch}.so`)), true);
  assert.equal(read(path.join(engine.dir, "server.js")), "uncommitted", "the checkout it fetched from is left as it was");

  const stamped = vendor().syncedAt;
  assert.equal(await sync({ sources: [] }), false, "the same pin needs no source");
  assert.equal(vendor().syncedAt, stamped);

  // Whatever ends up in the cache's working tree is not part of the commit.
  write(path.join(cacheDir, "engine/left-behind.js"), "stray");
  pin(engine.second);
  assert.equal(await sync(), true);
  assert.equal(read(path.join(destinationDir, "server.js")), "second");
  assert.equal(fs.existsSync(path.join(destinationDir, "engine/left-behind.js")), false);

  // `npm run tdom:sync` from a checkout with uncommitted changes stamps the
  // commit it sits on: the stamp alone does not say the copy is that commit.
  write(path.join(destinationDir, "server.js"), "uncommitted");
  write(path.join(destinationDir, "VENDOR.json"), { source: engine.dir, commit: engine.second });
  assert.equal(await sync(), true);
  assert.equal(read(path.join(destinationDir, "server.js")), "second");

  // A copy whose sync was interrupted carries no commit.
  write(path.join(destinationDir, "VENDOR.json"), { source: cacheDir, commit: null, syncedAt: null });
  fs.rmSync(path.join(destinationDir, "engine"), { recursive: true });
  assert.equal(await sync(), true);
  assert.equal(fs.existsSync(path.join(destinationDir, "engine/checkpoint/forkshim.js")), true);

  // No branch holds this one; a release's clone would still have it.
  pin(engine.tagged);
  assert.equal(await sync(), true);
  assert.equal(read(path.join(destinationDir, "server.js")), "tagged");

  pin("c".repeat(40));
  await assert.rejects(sync(), /was not found[^]*engine-checkout/);
  assert.equal(read(path.join(destinationDir, "server.js")), "tagged", "a pin nobody has leaves the copy alone");

  write(path.join(repoRoot, RELEASE_WORKFLOW), "name: Release\n");
  await assert.rejects(sync(), /names no TDOM_ENGINE_COMMIT/);
});

test("without being told where, the engine comes from a checkout beside the repository, then from the pinned repository", { skip: process.platform !== "darwin" }, async t => {
  const root = temp(t);
  const engine = engineRepository(root);
  const repoRoot = path.join(root, "host");
  const destinationDir = path.join(repoRoot, "Resources/tdom-engine");
  const cacheDir = path.join(root, "cache");
  // The checkout beside the host: its own branch is behind, and what it has
  // fetched (refs/remotes) is where the newer commit is.
  const beside = path.join(root, "tdom-engine");
  execFileSync("git", ["clone", "--quiet", engine.dir, beside], { env: gitEnvironment() });
  gitIn(beside)("reset", "--quiet", "--hard", engine.first);
  const saved = { TDOM_ENGINE_DIR: process.env.TDOM_ENGINE_DIR, TEX64_TDOM_ENGINE_DIR: process.env.TEX64_TDOM_ENGINE_DIR };
  delete process.env.TDOM_ENGINE_DIR;
  delete process.env.TEX64_TDOM_ENGINE_DIR;
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  });

  write(path.join(repoRoot, RELEASE_WORKFLOW), workflow(engine.second, path.join(root, "nowhere")));
  assert.equal(await syncPinnedEngine({ repoRoot, cacheDir }), true);
  assert.equal(read(path.join(destinationDir, "server.js")), "second");

  // A commit made after that checkout last fetched: only the repository has it.
  engine.git("stash", "--quiet", "--include-untracked");
  write(path.join(engine.dir, "server.js"), "third");
  engine.git("commit", "--quiet", "-am", "third");
  const third = engine.git("rev-parse", "HEAD");
  write(path.join(repoRoot, RELEASE_WORKFLOW), workflow(third, engine.dir));
  assert.equal(await syncPinnedEngine({ repoRoot, cacheDir }), true);
  assert.equal(read(path.join(destinationDir, "server.js")), "third");
});

test("nothing but its own cache and a generated copy is ever overwritten", { skip: process.platform !== "darwin" }, async t => {
  const root = temp(t);
  const engine = engineRepository(root);
  const repoRoot = path.join(root, "host");
  const destinationDir = path.join(repoRoot, "Resources/tdom-engine");
  write(path.join(repoRoot, RELEASE_WORKFLOW), workflow(engine.first));

  // A developer's engine checkout given as the cache: its working tree stays.
  await assert.rejects(syncPinnedEngine({ repoRoot, cacheDir: engine.dir, sources: [engine.dir] }), /did not make/);
  assert.equal(read(path.join(engine.dir, "server.js")), "uncommitted");
  assert.equal(read(path.join(engine.dir, "engine/stray.js")), "untracked");

  const files = path.join(root, "files");
  write(path.join(files, "notes.txt"), "kept");
  await assert.rejects(syncPinnedEngine({ repoRoot, cacheDir: files, sources: [engine.dir] }), /not the engine cache/);
  assert.equal(read(path.join(files, "notes.txt")), "kept");

  // Started by a git command, with that repository in the environment: the
  // cache is still the one acted on. The other repository keeps its HEAD, its
  // files, its index and its configuration.
  const other = path.join(root, "other");
  write(path.join(other, "work.txt"), "work in progress");
  execFileSync("git", ["init", "--quiet", other], { env: gitEnvironment() });
  const otherGit = gitIn(other);
  otherGit("add", "-A");
  otherGit("commit", "--quiet", "-m", "work");
  write(path.join(other, "untracked.txt"), "untracked");
  const before = [otherGit("rev-parse", "HEAD"), otherGit("status", "--porcelain"), read(path.join(other, ".git/config"))];
  const exported = { GIT_DIR: path.join(other, ".git"), GIT_WORK_TREE: other, GIT_INDEX_FILE: path.join(other, ".git/index") };
  Object.assign(process.env, exported);
  try {
    assert.equal(await syncPinnedEngine({ repoRoot, cacheDir: path.join(root, "cache-under-git"), sources: [engine.dir] }), true);
  } finally {
    for (const name of Object.keys(exported)) delete process.env[name];
  }
  assert.deepEqual([otherGit("rev-parse", "HEAD"), otherGit("status", "--porcelain"), read(path.join(other, ".git/config"))], before);
  assert.equal(read(path.join(other, "work.txt")), "work in progress");
  assert.equal(read(path.join(other, "untracked.txt")), "untracked");
  assert.equal(read(path.join(destinationDir, "server.js")), "first");
  assert.equal(JSON.parse(read(path.join(destinationDir, "VENDOR.json"))).commit, engine.first, "the stamp is the engine's commit, not the other repository's");

  // An empty cache folder inside another repository becomes its own.
  const nested = path.join(other, "cache");
  fs.rmSync(destinationDir, { recursive: true });
  assert.equal(await syncPinnedEngine({ repoRoot, cacheDir: nested, sources: [engine.dir] }), true);
  assert.equal(otherGit("rev-parse", "HEAD"), before[0]);
  assert.equal(read(path.join(other, ".git/config")), before[2]);
  assert.equal(read(path.join(other, "work.txt")), "work in progress");

  // Resources/tdom-engine made by hand, or a link to a live checkout: refused
  // before anything is fetched.
  const unused = path.join(root, "cache-never-made");
  fs.rmSync(destinationDir, { recursive: true });
  write(path.join(destinationDir, "server.js"), "by hand");
  await assert.rejects(syncPinnedEngine({ repoRoot, cacheDir: unused, sources: [engine.dir] }), /not a copy made by tdom:sync[^]*--keep-engine/);
  assert.equal(read(path.join(destinationDir, "server.js")), "by hand");
  fs.rmSync(destinationDir, { recursive: true });
  fs.symlinkSync(engine.dir, destinationDir);
  await assert.rejects(syncPinnedEngine({ repoRoot, cacheDir: unused, sources: [engine.dir] }), /not a copy made by tdom:sync/);
  assert.equal(read(path.join(engine.dir, "server.js")), "uncommitted");
  assert.equal(fs.existsSync(unused), false);
});

test("a sync that stops halfway leaves a copy the next one replaces, stamped with no commit", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async t => {
  const root = temp(t);
  const sourceDir = path.join(root, "source");
  const destinationDir = path.join(root, "copy");
  write(path.join(sourceDir, "package.json"), '{"type":"module"}');
  write(path.join(sourceDir, "server.js"), "server");
  write(path.join(sourceDir, "engine/checkpoint/forkshim.js"), "export async function buildPrebuiltShim() { return 'shim'; }");
  write(path.join(sourceDir, "engine/checkpoint/synctex-batch.js"), "export function buildPrebuiltSyncTeXHelper() { return 'helper'; }");
  const unreadable = path.join(sourceDir, "web/unreadable");
  fs.mkdirSync(unreadable, { recursive: true });
  fs.chmodSync(unreadable, 0o000);
  try {
    await assert.rejects(syncTdomEngine({ sourceDir, destinationDir }), /EACCES/);
  } finally {
    fs.chmodSync(unreadable, 0o755);
  }
  assert.equal(read(path.join(destinationDir, "server.js")), "server", "it had begun");
  assert.equal(JSON.parse(read(path.join(destinationDir, "VENDOR.json"))).commit, null);

  await syncTdomEngine({ sourceDir, destinationDir });
  assert.equal(typeof JSON.parse(read(path.join(destinationDir, "VENDOR.json"))).syncedAt, "string");
});
