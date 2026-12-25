"use strict";
// tex64-internal #135: a Build killed with the app leaves its ".tex64-build-*"
// folder beside the PDF. The next Build into that folder settles it by who
// owned it and how far it got, and never removes a backup that may be the
// only copy of a version.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fork } = require("node:child_process");
const { once } = require("node:events");
const { BuildService } = require("../electron/services/build/service.cjs");
const { processStartTime } = require("../electron/services/workspace-window-lock.cjs");

if (process.argv[2] === "killed-build") {
  // Begins a Build's transaction (and, if asked, moves the new SyncTeX in),
  // then is killed: no cleanup runs.
  const { root, promote } = JSON.parse(process.argv[3]);
  const build = new BuildService();
  const tx = build.beginPdfOutputTransaction(root, path.join(root, "main.pdf"), [], "main.tex");
  fs.writeFileSync(path.join(tx.stagingDir, "main.pdf"), "%PDF new\n");
  fs.writeFileSync(path.join(tx.stagingDir, "main.synctex.gz"), "new synctex");
  if (promote === "synctex") {
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (to.endsWith("main.synctex.gz")) process.kill(process.pid, "SIGKILL");
    };
    build.promotePdfOutput(tx, path.join(tx.stagingDir, "main.pdf"));
  } else if (promote === "pdf") {
    build.promotePdfOutput(tx, path.join(tx.stagingDir, "main.pdf"));
  }
  process.kill(process.pid, "SIGKILL");
} else if (process.argv[2] === "live-build") {
  // A Build that is still running (in another process).
  const { root } = JSON.parse(process.argv[3]);
  const build = new BuildService();
  const tx = build.beginPdfOutputTransaction(root, path.join(root, "main.pdf"), [], "main.tex");
  fs.writeFileSync(path.join(tx.stagingDir, "main.pdf"), "%PDF being written\n");
  process.send({ dir: tx.transactionDir });
  setInterval(() => {}, 1000);
} else {
  const project = (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tex64-build-residue-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.writeFileSync(path.join(root, "main.tex"), "\\documentclass{article}\\begin{document}x\\end{document}\n");
    fs.writeFileSync(path.join(root, "main.pdf"), "%PDF old\n");
    fs.writeFileSync(path.join(root, "main.synctex.gz"), "old synctex");
    return root;
  };
  const killedBuild = async (root, promote = null) => {
    const child = fork(__filename, ["killed-build", JSON.stringify({ root, promote })], { stdio: "ignore" });
    await once(child, "exit");
  };
  const residue = (root) => fs.readdirSync(root).filter((name) => name.startsWith(".tex64-build-"));
  const nextBuild = (root) => {
    const build = new BuildService();
    const tx = build.beginPdfOutputTransaction(root, path.join(root, "main.pdf"), [], "main.tex");
    build.discardPdfOutputTransaction(tx);
  };
  const read = (root, name) => fs.readFileSync(path.join(root, name), "utf8");
  // Everything in a folder last changed at `when`.
  const age = (dir, when) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) age(full, when);
      else fs.utimesSync(full, when, when);
    }
    fs.utimesSync(dir, when, when);
  };

  test("a Build killed while TeX ran: the next Build removes its folder (nothing was replaced)", async (t) => {
    const root = project(t);
    await killedBuild(root);
    assert.equal(residue(root).length, 1, "the killed Build left its folder");
    nextBuild(root);
    assert.deepEqual(residue(root), []);
    assert.equal(read(root, "main.pdf"), "%PDF old\n");
    assert.equal(read(root, "main.synctex.gz"), "old synctex");
  });

  test("a Build killed after its PDF moved in: the next Build removes its folder and keeps the new paper", async (t) => {
    const root = project(t);
    await killedBuild(root, "pdf");
    assert.equal(residue(root).length, 1);
    nextBuild(root);
    assert.deepEqual(residue(root), []);
    assert.equal(read(root, "main.pdf"), "%PDF new\n");
    assert.equal(read(root, "main.synctex.gz"), "new synctex");
  });

  test("a Build killed between its SyncTeX and its PDF: the old pair is put back", async (t) => {
    const root = project(t);
    await killedBuild(root, "synctex");
    assert.equal(read(root, "main.synctex.gz"), "new synctex", "the new SyncTeX beside the old PDF");
    nextBuild(root);
    assert.deepEqual(residue(root), []);
    assert.equal(read(root, "main.pdf"), "%PDF old\n");
    assert.equal(read(root, "main.synctex.gz"), "old synctex");
  });

  test("a backup that may be the only copy of a version is kept, alone in its folder", async (t) => {
    const root = project(t);
    await killedBuild(root);
    // the PDF was replaced by someone else since: the backup is the old one's only copy
    fs.writeFileSync(path.join(root, "main.pdf"), "%PDF from elsewhere\n");
    nextBuild(root);
    const [left] = residue(root);
    assert.ok(left, "the folder stays");
    const kept = fs.readdirSync(path.join(root, left, "backup"));
    assert.equal(kept.length, 1);
    assert.equal(read(path.join(root, left, "backup"), kept[0]), "%PDF old\n");
    assert.equal(fs.existsSync(path.join(root, left, "output")), false, "the staged output is gone");
    // once the file holds those bytes again, the copy is not unique any more
    fs.writeFileSync(path.join(root, "main.pdf"), "%PDF old\n");
    nextBuild(root);
    assert.deepEqual(residue(root), []);
  });

  test("a folder whose owner still runs, or of this process's own Build, is left alone", async (t) => {
    const root = project(t);
    const build = new BuildService();
    const running = build.beginPdfOutputTransaction(root, path.join(root, "main.pdf"), [], "main.tex");
    nextBuild(root);
    assert.ok(fs.existsSync(running.transactionDir));
    build.discardPdfOutputTransaction(running);
    // another process that is alive (this test's parent stands in for it)
    await killedBuild(root);
    const [dir] = residue(root);
    const record = JSON.parse(fs.readFileSync(path.join(root, dir, "transaction.json"), "utf8"));
    record.owner.pid = process.ppid;
    record.owner.startedAt = processStartTime(process.ppid);
    fs.writeFileSync(path.join(root, dir, "transaction.json"), JSON.stringify(record));
    nextBuild(root);
    assert.deepEqual(residue(root), [dir]);
  });

  test("a folder from before the record (v0.1.33) is settled only once it is old, and only by comparing bytes", async (t) => {
    const root = project(t);
    const legacy = path.join(root, ".tex64-build-AbC123");
    fs.mkdirSync(path.join(legacy, "output"), { recursive: true });
    fs.mkdirSync(path.join(legacy, "backup"));
    fs.copyFileSync(path.join(root, "main.synctex.gz"), path.join(legacy, "backup", "0.backup"));
    fs.copyFileSync(path.join(root, "main.pdf"), path.join(legacy, "backup", "2.backup"));
    nextBuild(root);
    assert.ok(fs.existsSync(legacy), "a recent one may belong to a Build still running");
    const old = new Date(Date.now() - 60 * 60_000);
    age(legacy, old);
    nextBuild(root);
    assert.equal(fs.existsSync(legacy), false);
    // one with a copy no file holds stays, with only that copy
    const unique = path.join(root, ".tex64-build-XyZ789");
    fs.mkdirSync(path.join(unique, "backup"), { recursive: true });
    fs.writeFileSync(path.join(unique, "backup", "2.backup"), "%PDF only here\n");
    age(unique, old);
    nextBuild(root);
    assert.deepEqual(fs.readdirSync(path.join(unique, "backup")), ["2.backup"]);
  });

  test("a Build killed between its SyncTeX and its PDF: what was rebuilt outside TeX64 since is never rolled back (#135 audit)", async (t) => {
    const root = project(t);
    fs.writeFileSync(path.join(root, "other.tex"), "\\documentclass{article}\\begin{document}y\\end{document}\n");
    await killedBuild(root, "synctex");
    // rebuilt in Terminal afterwards
    fs.writeFileSync(path.join(root, "main.pdf"), "%PDF rebuilt outside\n");
    fs.writeFileSync(path.join(root, "main.synctex.gz"), "synctex rebuilt outside");
    const build = new BuildService();
    const tx = build.beginPdfOutputTransaction(root, path.join(root, "other.pdf"), [], "other.tex");
    build.discardPdfOutputTransaction(tx);
    assert.equal(read(root, "main.pdf"), "%PDF rebuilt outside\n");
    assert.equal(read(root, "main.synctex.gz"), "synctex rebuilt outside");
    const [left] = residue(root);
    assert.ok(left, "the old versions stay in their backups");
    assert.deepEqual(fs.readdirSync(path.join(root, left, "backup")).sort(), ["0.backup", "2.backup"]);
    assert.equal(fs.readdirSync(path.join(root, left)).some((name) => name.includes(".tmp-")), false, "the record was written whole");
  });

  test("a live Build of another process, or one on another computer, is not touched (#135 audit)", async (t) => {
    const root = project(t);
    const child = fork(__filename, ["live-build", JSON.stringify({ root })], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
    t.after(() => { try { child.kill("SIGKILL"); } catch {} });
    const [{ dir }] = await once(child, "message");
    const old = new Date(Date.now() - 60 * 60_000);
    age(dir, old);
    nextBuild(root);
    assert.ok(fs.existsSync(path.join(dir, "output", "main.pdf")), "its owner runs: left alone, however old");
    // the same folder as another computer sees it: its pid means nothing here
    const recordPath = path.join(dir, "transaction.json");
    const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    fs.writeFileSync(recordPath, JSON.stringify({ ...record, owner: { ...record.owner, pid: 2 ** 22 - 3, host: "another-mac" } }));
    nextBuild(root);
    assert.ok(fs.existsSync(path.join(dir, "output", "main.pdf")), "changed a moment ago: left alone");
    // quiet for 15 minutes: only what the folder holds twice goes
    age(dir, old);
    nextBuild(root);
    assert.equal(fs.existsSync(path.join(dir, "output")), false);
    child.kill("SIGKILL");
    await once(child, "exit");
  });
}
