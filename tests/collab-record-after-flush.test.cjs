"use strict";
// tex64-internal #136: a collaboration History version records the files on
// disk, so it waits until the shared edits have reached them. While a write
// fails, nothing is recorded; once a flush succeeds the version is recorded
// with those edits, and a session that ends records what waited first.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { CollabHub } = require("../electron/services/collab/hub.cjs");

const waitFor = async (predicate, timeoutMs = 8000, label = "condition") => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${label}`);
};

const makeHub = (rootRef, { collabRoot, name, recorded }) => new CollabHub({
  workspace: {
    getRootPath: () => rootRef.path,
    rootInfo: async () => ({ path: "main.tex" }),
    withFileMutation: (_relative, operation) => operation(),
  },
  state: {},
  sendCollab: () => {},
  withWorkspaceMutation: (operation) => operation(),
  trackSaved: () => {},
  openWorkspacePath: async (root) => { rootRef.path = root; },
  refreshTree: () => {},
  // what a History version would hold: the files as they are on disk now
  recordVersion: async (label) => {
    recorded.push({ label, notes: fs.readFileSync(path.join(rootRef.path, "notes.tex"), "utf8") });
  },
  recordRetryMs: 50,
  locale: () => "en",
  userName: () => name,
  collabRoot: () => collabRoot,
});

// Host and guest over a real socket. The guest types in notes.tex; before the
// host writes it, an outside editor changes the same spot, so the host's write
// first keeps the outside version beside it, which a read-only folder refuses.
const session = async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "tex64-record-flush-"));
  const hostRoot = path.join(base, "paper");
  fs.mkdirSync(hostRoot);
  fs.writeFileSync(path.join(hostRoot, "main.tex"), "Hello\n");
  fs.writeFileSync(path.join(hostRoot, "notes.tex"), "Line one.\nValue: 10.\n");
  const recorded = [];
  const host = makeHub({ path: hostRoot }, { collabRoot: path.join(base, "host-collab"), name: "Host", recorded });
  const guestRecorded = [];
  const guest = makeHub({ path: null }, { collabRoot: path.join(base, "guest-collab"), name: "Guest", recorded: guestRecorded });
  t.after(async () => {
    try { fs.chmodSync(hostRoot, 0o755); } catch {}
    await Promise.allSettled([host.leave(), guest.leave()]);
    fs.rmSync(base, { recursive: true, force: true });
  });
  const started = await host.start({ name: "Host" });
  await guest.join({ link: started.inviteLink, name: "Guest" });
  await waitFor(() => recorded.some(({ label }) => /joined/.test(label)), 4000, "the join's version");
  const hostText = () => host.session.docs.get("notes.tex").ytext.toString();
  host.session.diskSync.paused = true;
  guest.session.docs.get("notes.tex").ytext.insert("Line one.".length, " typed");
  await waitFor(() => hostText() === "Line one. typed\nValue: 10.\n", 4000, "the guest's typing at the host");
  fs.writeFileSync(path.join(hostRoot, "notes.tex"), "Line one. outside\nValue: 20.\n");
  return { host, guest, hostRoot, recorded };
};

test("no version is recorded from a disk behind the session; it is recorded once the edits are written", async (t) => {
  const { host, hostRoot, recorded } = await session(t);
  const before = recorded.length;
  fs.chmodSync(hostRoot, 0o555);
  await host.autoRecord(host.session, "join");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(recorded.length, before, "nothing recorded while the write fails");
  fs.chmodSync(hostRoot, 0o755);
  await waitFor(() => recorded.length > before, 4000, "the version after a successful flush");
  const version = recorded.at(-1);
  assert.match(version.label, /joined/);
  assert.equal(version.notes, "Line one. typed\nValue: 20.\n", "the shared edit is in the version");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(recorded.length, before + 1, "recorded once");
});

test("a session that ends records the versions that waited, then its last one", async (t) => {
  const { host, hostRoot, recorded } = await session(t);
  const before = recorded.length;
  fs.chmodSync(hostRoot, 0o555);
  await host.autoRecord(host.session, "join");
  await assert.rejects(host.leave(), { code: "COLLAB_FLUSH_FAILED" });
  assert.equal(recorded.length, before);
  fs.chmodSync(hostRoot, 0o755);
  // (the retry may record it first; either way, before the session's own last version)
  await host.leave();
  await waitFor(() => recorded.some(({ label }) => /ended/.test(label)), 4000, "the end's version");
  const labels = recorded.slice(before).map(({ label }) => label.replace(/:.*/, ""));
  assert.deepEqual(labels, ["Collaboration joined", "Collaboration ended"]);
  for (const version of recorded.slice(before)) assert.equal(version.notes, "Line one. typed\nValue: 20.\n");
});

test("a quit that drained the shared files records the versions that waited; a failing write is logged once", async (t) => {
  const { host, hostRoot, recorded } = await session(t);
  const before = recorded.length;
  const warnings = [];
  t.mock.method(console, "warn", (...args) => warnings.push(args.join(" ")));
  fs.chmodSync(hostRoot, 0o555);
  await host.autoRecord(host.session, "join");
  await new Promise((resolve) => setTimeout(resolve, 400)); // several retries
  assert.equal(warnings.filter((line) => line.includes("write failed")).length, 1, "said once");
  fs.chmodSync(hostRoot, 0o755);
  // Quit: main drains, then tears the session down (no leave())
  host.session.recordTimer && clearTimeout(host.session.recordTimer);
  host.session.recordTimer = null;
  assert.equal(await host.drain(), true);
  host.teardown(host.session);
  await waitFor(() => recorded.length > before, 4000, "the waiting version");
  assert.match(recorded.at(-1).label, /joined/);
  assert.equal(recorded.at(-1).notes, "Line one. typed\nValue: 20.\n");
});
