"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { firstPaper, keptPaper, OpeningPaper } = require("../electron/services/tdom-opening-paper.cjs");
const { TdomEngineService } = require("../electron/services/tdom-engine.cjs");
const { LivePreviewPageLimit } = require("../electron/services/live-preview-page-limit.cjs");

const digest = bytes => crypto.createHash("sha256").update(bytes).digest("hex");

// What the engine leaves in its work directory for a root file
// (tdom-engine checkpoint/reopen-state.js keepState).
function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kept-paper-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const work = path.join(base, "work"), project = path.join(base, "project");
  fs.mkdirSync(work);
  fs.mkdirSync(project);
  const root = path.join(project, "main.tex");
  fs.writeFileSync(root, "\\documentclass{article}");
  const keep = (bytes, named = {}) => {
    const dir = path.join(work, "reopen-state", "v2", digest(root));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "paper.pdf"), bytes);
    fs.writeFileSync(path.join(dir, "paper.json"), JSON.stringify({ schema: 2, file: root, pdf: digest(bytes), ...named }));
    return dir;
  };
  return { work, project, root, keep };
}

test("the kept paper is the first paper, unless the PDF beside the root is that same paper", async t => {
  const f = fixture(t);
  assert.deepEqual(await firstPaper(f.work, f.root), { kept: null, shown: null }, "nothing kept, nothing built");
  fs.writeFileSync(path.join(f.project, "main.pdf"), "built");
  assert.deepEqual(await firstPaper(f.work, f.root), { kept: null, shown: digest("built") });
  f.keep("kept");
  const first = await firstPaper(f.work, f.root);
  assert.equal(first.shown, digest("kept"));
  assert.equal(first.kept.bytes.toString(), "kept");
  assert.equal(first.kept.sha256, digest("kept"));
  assert.deepEqual(await firstPaper(f.work, f.root, { preferSaved: true }), { kept: null, shown: digest("built") });
  // a Build nothing was typed after: the engine kept that very PDF
  f.keep("built");
  assert.deepEqual(await firstPaper(f.work, f.root), { kept: null, shown: digest("built") });
  // never built, but kept
  fs.rmSync(path.join(f.project, "main.pdf"));
  assert.equal((await firstPaper(f.work, f.root)).shown, digest("built"));
});

test("a document past the page limit starts on its Build, not on the chapter Live kept", async t => {
  const f = fixture(t);
  // (a book in chapters: a single file may be opened whole past 200 pages, by the memory that is free)
  fs.writeFileSync(f.root, "\\documentclass{book}\n\\begin{document}\n\\include{a}\n\\include{b}\n\\end{document}\n");
  const pdfPath = path.join(f.project, "main.pdf");
  fs.writeFileSync(pdfPath, "built");
  f.keep("chapter");
  let pages = 201;
  const service = new TdomEngineService({ pageLimit: new LivePreviewPageLimit({ limit: 200, countPages: async () => pages, available: async () => 16 * 2 ** 30 }) });
  service.workDir = f.work;
  const asked = { workspaceRoot: f.project, pdfPath: "main.pdf" };
  assert.deepEqual(await service.keptFirstPaper(asked), { ok: true });
  assert.equal((await service.firstPaper(f.root)).shown, digest("built"));
  assert.equal(await service.keptSourceMap(pdfPath), null);
  // a Build that brought it back under the limit
  pages = 200;
  fs.writeFileSync(pdfPath, "built again");
  assert.equal((await service.keptFirstPaper(asked)).sha256, digest("chapter"));
  // no Build paper: there is nothing to cut a chapter from
  fs.rmSync(pdfPath);
  assert.equal((await service.keptFirstPaper(asked)).sha256, digest("chapter"));
});

test("a paper that is not the one its name card describes is not shown", async t => {
  const f = fixture(t);
  const dir = f.keep("kept");
  fs.writeFileSync(path.join(dir, "paper.pdf"), "other bytes");
  assert.deepEqual(await firstPaper(f.work, f.root), { kept: null, shown: null });
  f.keep("kept", { schema: 1 });
  assert.equal(await keptPaper(f.work, f.root), null, "another format");
  f.keep("kept", { file: path.join(f.project, "other.tex") });
  assert.equal(await keptPaper(f.work, f.root), null, "another document's");
  f.keep("kept", { pdf: "../../x" });
  assert.equal(await keptPaper(f.work, f.root), null);
  assert.equal(await keptPaper(f.work, path.join(f.project, "missing.tex")), null);
  assert.equal(await keptPaper(null, f.root), null);
});

test("the mirror names the paper on screen once, and the text typed over it after", async () => {
  const snapshot = { source: "abc", projectRoot: "/p", filePath: path.resolve("/p/main.tex") };
  const paper = new OpeningPaper(snapshot, 7, () => {});
  const posts = [];
  paper.post = async body => { posts.push(body); return { ready: true }; };
  paper.prepare("not a hash");
  assert.equal(paper.proof, null);
  paper.prepare("a".repeat(64));
  // a caret the engine is not ready to hear of goes with the first text
  paper.caret(1);
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(posts.length, 0);
  paper.schedule();
  await new Promise(resolve => setTimeout(resolve, 5));
  paper.edit({ sync: 7, edits: [{ path: "main.tex", changes: [{ offset: 3, length: 0, text: "d" }] }] });
  await new Promise(resolve => setTimeout(resolve, 5));
  // the caret, while nothing newer was typed
  paper.caret(2);
  await new Promise(resolve => setTimeout(resolve, 5));
  paper.caret(3);
  paper.edit({ sync: 7, edits: [{ path: "main.tex", changes: [{ offset: 4, length: 0, text: "e" }] }] });
  await new Promise(resolve => setTimeout(resolve, 5));
  paper.stop();
  paper.caret(1);
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(posts.map(p => [p.seq, p.source, p.proof, p.caret]), [
    [0, "abc", { pdf: "a".repeat(64) }, 1],
    [1, "abcd", null, undefined],
    [undefined, undefined, undefined, 2],
    [2, "abcde", null, 3],
  ]);
});

test("a caret that moves while a text is on its way is told once that text has been heard", async () => {
  const snapshot = { source: "abc", projectRoot: "/p", filePath: path.resolve("/p/main.tex") };
  const paper = new OpeningPaper(snapshot, 7, () => {});
  const posts = [];
  let answer;
  paper.post = body => {
    posts.push(body);
    return body.seq === 0 ? new Promise(resolve => { answer = () => resolve({ ready: true }); }) : Promise.resolve({ ready: true });
  };
  paper.caret(0);
  paper.schedule();
  await new Promise(resolve => setTimeout(resolve, 5));
  // (the first text, with the caret as it stood, has not been answered)
  paper.caret(2);
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(posts.map(p => [p.seq, p.caret]), [[0, 0]]);
  answer();
  await new Promise(resolve => setTimeout(resolve, 5));
  paper.stop();
  assert.deepEqual(posts.map(p => [p.seq, p.caret]), [[0, 0], [undefined, 2]]);
});

test("a file other than the root goes with its text at the open, then with what is typed in it", async () => {
  const root = path.resolve("/p/main.tex"), chapter = path.resolve("/p/ch/one.tex"), held = path.resolve("/p/ch/two.tex");
  const snapshot = { source: "abc", projectRoot: "/p", filePath: root, overlays: new Map([[held, "held text"]]) };
  const disk = { [chapter]: "saved text" };
  const paper = new OpeningPaper(snapshot, 7, () => {}, file => disk[file] ?? "");
  const posts = [];
  paper.post = async body => { posts.push(JSON.parse(JSON.stringify(body))); return { ready: true }; };
  const turn = () => new Promise(resolve => setTimeout(resolve, 5));
  paper.schedule();
  await turn();
  // (a text the editor held at the open is the one the engine opened with)
  assert.deepEqual(posts[0].others, [{ path: held, open: "held text", text: "held text" }]);
  // the first keystroke names the file whole: until then it read as saved
  paper.edit({ sync: 7, edits: [{ path: "ch/one.tex", full: "saved, text" }] });
  await turn();
  assert.deepEqual(posts[1].others, [{ path: chapter, open: "saved text", text: "saved, text" }]);
  assert.equal(posts[1].source, "abc");
  paper.edit({ sync: 7, edits: [{ path: "ch/one.tex", changes: [{ offset: 0, length: 5, text: "kept" }] }] });
  await turn();
  assert.deepEqual(posts[2].others, [{ path: chapter, text: "kept, text" }], "its open text is told once");
  // the root typed in: the other files are not sent again
  paper.edit({ sync: 7, edits: [{ path: "main.tex", changes: [{ offset: 3, length: 0, text: "d" }] }] });
  await turn();
  assert.deepEqual([posts[3].source, posts[3].others], ["abcd", undefined]);
  // the caret in a file other than the root names it
  paper.caret(4, chapter);
  await turn();
  assert.deepEqual([posts[4].caret, posts[4].file, posts[4].seq], [4, chapter, undefined]);
  paper.caret(1);
  await turn();
  assert.deepEqual([posts[5].caret, posts[5].file], [1, undefined]);
  // a text that is given up, or changes that fit no text held: nothing more is known
  paper.edit({ sync: 7, edits: [{ path: "ch/one.tex", closed: true }] });
  await turn();
  assert.equal(posts.at(-1).source, null);
  paper.stop();
  const lost = new OpeningPaper({ ...snapshot, overlays: new Map() }, 7, () => {}, () => null);
  lost.post = async body => { posts.push(body); return { ready: true }; };
  lost.edit({ sync: 7, edits: [{ path: "ch/one.tex", full: "x" }] });
  await turn();
  assert.equal(posts.at(-1).source, null, "a file that cannot be read");
  lost.stop();
});

test("a long document is told from the text the engine opens: its root, cut to the chapter", async () => {
  const chapter = path.resolve("/p/ch/one.tex");
  const make = () => {
    const snapshot = { source: "whole", projectRoot: "/p", filePath: path.resolve("/p/main.tex"), overlays: new Map() };
    const paper = new OpeningPaper(snapshot, 7, () => {}, () => "saved");
    const posts = [];
    paper.post = async body => { posts.push(body); return { ready: true }; };
    snapshot.own = { source: snapshot.source, overlays: new Map() };
    snapshot.source = "cut";
    return { paper, posts };
  };
  const turn = () => new Promise(resolve => setTimeout(resolve, 5));
  const { paper, posts } = make();
  // (typed in the chapter before the document was cut)
  paper.edit({ sync: 7, edits: [{ path: "ch/one.tex", full: "saved, x" }] });
  paper.windowed();
  await turn();
  assert.equal(posts.at(-1).source, "cut");
  assert.deepEqual(posts.at(-1).others, [{ path: chapter, open: "saved", text: "saved, x" }]);
  paper.stop();
  // the root itself typed in: its text is the user's, not the cut one's
  const typed = make();
  typed.paper.edit({ sync: 7, edits: [{ path: "main.tex", changes: [{ offset: 5, length: 0, text: "!" }] }] });
  typed.paper.windowed();
  await turn();
  assert.equal(typed.posts.at(-1).source, "whole!");
  typed.paper.stop();
});

// A document nothing can be shown of (no kept paper, no PDF beside it): the
// paper the engine finishes while it still opens the document is sent to the
// renderer, which asked for it (`noPaper`). The engine names the open with
// its answer (tdom-engine GET /canonical.pdf?opening=<id>).
const http = require("node:http");
async function opening(t, { capable = true, answer } = {}) {
  const f = fixture(t);
  const asked = [], opens = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", chunk => { raw += chunk; });
    req.on("end", async () => {
      const url = new URL(req.url, "http://engine");
      if (url.pathname === "/canonical.pdf") {
        asked.push(url.searchParams);
        const { status = 404, headers = {}, body = "" } = answer?.(url.searchParams, opens.at(-1)) ?? {};
        res.writeHead(status, headers);
        return res.end(body);
      }
      const body = raw ? JSON.parse(raw) : {};
      if (url.pathname === "/open") {
        opens.push(body.openRequestId);
        await gate;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(url.pathname === "/open" ? { editStream: "stream-1", report: { srcRev: 1 }, canonicalBuild: null } : { ready: false }));
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const service = new TdomEngineService({
    workDir: f.work, pageLimit: new LivePreviewPageLimit({ countPages: async () => 10, available: async () => 16 * 2 ** 30 }),
    loadBuildCache: async () => ({ hit: false }), pageWatchIntervalMs: 0,
  });
  // (the engine is up, as after startProcess)
  Object.assign(service, { state: "ready", proc: { exitCode: null, killed: false, kill() {} }, port: server.address().port,
    openingPreview: true, finishedPapers: capable });
  service.start = async () => {};
  service.loadPersistedCanonicalBuild = async () => null;
  t.after(() => { release(); server.close(); service.stop?.(); });
  const papers = [];
  const push = (more = {}) => service.push({ workspaceRoot: f.project, rootFile: "main.tex", activePath: "main.tex", buffers: [], sync: 7, ...more },
    paper => { if (paper.data) papers.push(paper); });
  const until = async (done, what) => {
    for (let i = 0; !done(); i++) {
      assert.ok(i < 400, what);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  return { ...f, service, asked, opens, papers, push, release, until };
}
const named = (bytes, id) => ({ status: 200, headers: { "X-Tdom-Opening": id, "Content-Length": bytes.length }, body: bytes });

test("a document with no paper is sent the one the engine finishes while it opens it", async t => {
  const pdf = Buffer.from("%PDF finished");
  let finished = false;
  const o = await opening(t, { answer: (query, id) => finished && query.get("opening") === id ? named(pdf, id) : null });
  const pushed = o.push({ noPaper: true });
  await o.until(() => o.asked.length >= 2, "the engine is asked while it opens the document");
  assert.deepEqual(o.papers, [], "no paper yet");
  assert.equal(o.asked[0].get("opening"), o.opens[0], "by the name of the open");
  assert.ok(Number(o.asked[0].get("max")) > 0, "and with the size this machine takes");
  finished = true;
  await o.until(() => o.papers.length, "the finished paper is sent");
  assert.deepEqual(o.papers, [{ sync: 7, data: pdf.toString("base64") }]);
  const asks = o.asked.length;
  await new Promise(resolve => setTimeout(resolve, 900));
  assert.equal(o.asked.length, asks, "once it has the paper it asks no more");
  o.release();
  assert.equal((await pushed).ok, true);
  assert.equal(o.papers.length, 1);
});

test("the finished paper is known as one no map answers for, until the viewer of its document starts over", async t => {
  const pdf = Buffer.from("%PDF finished");
  const o = await opening(t, { answer: (query, id) => query.get("opening") === id ? named(pdf, id) : null });
  const pdfPath = path.join(o.project, "main.pdf");
  assert.equal(o.service.showsOpeningPaper(pdfPath), false, "nothing was sent");
  const pushed = o.push({ noPaper: true });
  await o.until(() => o.papers.length, "the finished paper is sent");
  assert.equal(o.service.showsOpeningPaper(pdfPath), true);
  assert.equal(o.service.showsOpeningPaper(path.join(o.project, "other.pdf")), false, "another document's viewer");
  assert.equal(o.service.showsOpeningPaper(null), false);
  assert.equal(await o.service.keptSourceMap(pdfPath), null, "it is not a kept paper, and has no kept map");
  o.release();
  assert.equal((await pushed).ok, true);
  assert.equal(o.service.showsOpeningPaper(pdfPath), true, "it stays under Live once the document is open");
  // the document is opened again: its viewer asks what to start on
  assert.deepEqual(await o.service.keptFirstPaper({ workspaceRoot: o.project, pdfPath: "main.pdf" }), { ok: true });
  assert.equal(o.service.showsOpeningPaper(pdfPath), false);
});

test("the engine is not asked once the open is answered, nor for a document that has a paper or did not ask", async t => {
  const answered = await opening(t);
  const pushed = answered.push({ noPaper: true });
  await answered.until(() => answered.asked.length, "asked while the open is held");
  answered.release();
  await pushed;
  const asks = answered.asked.length;
  await new Promise(resolve => setTimeout(resolve, 900));
  assert.equal(answered.asked.length, asks);

  const quiet = async (prepare, more, options) => {
    const o = await opening(t, options);
    prepare?.(o);
    const pushed = o.push(more);
    await o.until(() => o.opens.length, "the document is being opened");
    await new Promise(resolve => setTimeout(resolve, 900));
    assert.deepEqual([o.asked.length, o.papers.length], [0, 0]);
    o.release();
    await pushed;
  };
  await quiet(null, {});                                                    // the renderer has a paper, or no place for one
  await quiet(o => fs.writeFileSync(path.join(o.project, "main.pdf"), "%PDF built"), { noPaper: true });
  await quiet(o => o.keep(Buffer.from("%PDF kept")), { noPaper: true });
  await quiet(null, { noPaper: true }, { capable: false });                 // an engine that does not name its answer
});

test("a paper that is not named after the open, or is too large, is not sent", async t => {
  const pdf = Buffer.from("%PDF of some document");
  for (const answer of [
    () => ({ status: 200, headers: { "Content-Length": pdf.length }, body: pdf }),                 // an engine that ignores the question
    () => named(pdf, "another-open"),
    () => ({ status: 413 }),
    (query, id) => ({ status: 200, headers: { "X-Tdom-Opening": id, "Content-Length": Number(query.get("max")) + 1 }, body: pdf }),
  ]) {
    const o = await opening(t, { answer });
    const pushed = o.push({ noPaper: true });
    await o.until(() => o.asked.length, "asked");
    await new Promise(resolve => setTimeout(resolve, 900));
    assert.deepEqual([o.asked.length, o.papers.length], [1, 0], "not sent, and not asked for again");
    o.release();
    await pushed;
  }
});

test("a paper finished for a document that was left, or while a Build has the engine, is not sent", async t => {
  const pdf = Buffer.from("%PDF finished");
  let finished = false;
  const answer = (query, id) => finished && query.get("opening") ? named(pdf, query.get("opening")) : null;
  const left = await opening(t, { answer });
  const first = left.push({ noPaper: true });
  await left.until(() => left.asked.length, "asked");
  // (the next push of the editor: another document, or this one again)
  left.service.syncId = 8;
  finished = true;
  await new Promise(resolve => setTimeout(resolve, 900));
  assert.deepEqual(left.papers, []);
  left.release();
  await first;

  finished = false;
  const built = await opening(t, { answer });
  const second = built.push({ noPaper: true });
  await built.until(() => built.asked.length, "asked");
  built.service.activeBuildLease = { released: false };
  finished = true;
  await new Promise(resolve => setTimeout(resolve, 900));
  assert.deepEqual(built.papers, []);
  built.service.activeBuildLease = null;
  built.release();
  await second;
});
