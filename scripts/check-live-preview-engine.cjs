#!/usr/bin/env node
"use strict";
// Starts the real-time preview engine the way the app's main process does
// (electron/services/tdom-engine.cjs: its engine directory, PATH, bundled
// Poppler and settings), opens a small document and types into it. Fails
// unless the engine answers in structured mode, that is, from resident
// checkpoints and not by typesetting the whole document. Needs TeX Live's
// lualatex, a synced engine (npm run tdom:sync) and the bundled Poppler
// (npm run poppler:fetch). Node stands in for Electron.
//
// --packaged <resources dir>: run by the installed app's own executable
// (ELECTRON_RUN_AS_NODE=1) inside its package, as the main process runs the
// engine there. The service then comes from the package's app.asar, the
// engine and Poppler from its app.asar.unpacked, and the work directory is
// the app's user data folder. Also prints which processes Windows lists as
// belonging to a package (scripts/windows-appx-engine-check.ps1 drives this).
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const packagedAt = process.argv.indexOf("--packaged");
const packagedResources = packagedAt >= 0 ? path.resolve(process.argv[packagedAt + 1]) : null;
const { TdomEngineService } = packagedResources
  ? require(path.join(packagedResources, "app.asar", "electron", "services", "tdom-engine.cjs"))
  : require("../electron/services/tdom-engine.cjs");

// The processes Windows counts as part of a package, by image name.
function packagedProcesses(names) {
  try {
    const rows = execFileSync("tasklist", ["/apps", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true }).split(/\r?\n/);
    return rows.filter(row => names.some(name => row.toLowerCase().includes(name)));
  } catch (error) {
    return [`tasklist /apps failed: ${error.message}`];
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// (a failed request says why: the cause undici keeps under "fetch failed",
// and whether the engine process is still there)
let engineAlive = () => null;
const getJson = async url => {
  for (let attempt = 1; ; attempt += 1) {
    try { return await (await fetch(url)).json(); }
    catch (error) {
      const cause = error?.cause ? `${error.cause.code || ""} ${error.cause.message || error.cause}`.trim() : "no cause";
      console.log(`request ${url} failed (attempt ${attempt}): ${error.message}: ${cause}; engine process running: ${engineAlive()}`);
      if (attempt >= 3) throw new Error(`${url}: ${error.message}: ${cause}`);
      await sleep(500);
    }
  }
};

async function main() {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "tex64-live-check-"));
  // Packaged: the folder app.getPath("userData") names (Windows redirects a
  // packaged app's writes there into the package's own LocalCache).
  const userDataPath = packagedResources ? path.join(process.env.APPDATA, "TeX64") : path.join(scratch, "userData");
  const service = new TdomEngineService({
    resourcesPath: packagedResources || path.join(__dirname, "..", "Resources"),
    userDataPath,
  });
  if (packagedResources) {
    console.log(`packaged run: executable ${process.execPath}`);
    console.log(`resources ${packagedResources}, user data ${userDataPath}`);
  }
  engineAlive = () => service.isRunning();
  const failures = [];
  try {
    const env = service.buildSpawnEnv();
    console.log(`engine directory: ${service.engineDir}`);
    const missing = service.missingEngineTools();
    console.log(`available: ${service.isAvailable()}, missing commands: ${missing.join(", ") || "none"}`);
    console.log(`PATH head: ${env.PATH.split(path.delimiter).slice(0, 4).join(path.delimiter)}`);
    if (!service.isAvailable()) throw new Error("the engine is not available");
    if (missing.length) throw new Error(`${missing.join(", ")} not found where the engine starts TeX`);
    const started = await service.start();
    console.log(`started: ${JSON.stringify(started)}`);
    if (!started?.ok || !started.url) throw new Error("the engine did not start");

    const file = path.join(scratch, "doc", "main.tex");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const paragraphs = Array.from({ length: 10 }, (_, i) =>
      `Paragraph ${i + 1}. The engine keeps a checkpoint before this block, so typing here does not read the blocks before it again. $a_${i}+b_${i}$`);
    let source = ["\\documentclass{article}", "\\usepackage{amsmath}", "\\begin{document}", "\\section{Check}",
      ...paragraphs.flatMap(p => [p, ""]), "\\end{document}", ""].join("\n");
    fs.writeFileSync(file, source);
    // The app pushes the document once, then sends each keystroke as the
    // editor's change range against that push (sync).
    const sync = 1;
    if (packagedResources && (service.stderrTail || []).some(line => /\[tdom-shim\] compile:/.test(line))) {
      failures.push("the engine built the clone library with a compiler: the packaged one did not load, and a user has no compiler");
    }
    console.log(`first push: ${JSON.stringify(await service.push({ source, path: file, fresh: true, sync })).slice(0, 300)}`);
    const settleBy = Date.now() + 240_000;
    let status = await getJson(`${started.url}/status`);
    while (Date.now() < settleBy && (status.busy || status.canonical?.inFlight || !(status.canonical?.id > 0))) {
      await sleep(250);
      status = await getJson(`${started.url}/status`);
    }
    console.log(`settled: mode=${status.mode} structuredBootError=${JSON.stringify(status.structuredBootError)} canonical=${JSON.stringify(status.canonical && { id: status.canonical.id, error: status.canonical.error })}`);
    if (status.mode !== "structured") {
      // why the engine gave up the resident layer (its own words)
      const why = await getJson(`${started.url}/doc`).catch(() => null);
      failures.push(`engine mode is ${status.mode}: ${JSON.stringify(why?.modeReasons ?? null)}`);
    }
    if (status.structuredBootError) failures.push(`structured boot failed: ${JSON.stringify(status.structuredBootError)}`);

    const anchor = "Paragraph 7.";
    let at = source.indexOf(anchor) + anchor.length;
    const times = [];
    for (const ch of " typed through the app service") {
      source = source.slice(0, at) + ch + source.slice(at);
      at += 1;
      const t0 = performance.now();
      const answered = await service.edit({ sync, edits: [{ path: file, changes: [{ offset: at - 1, length: 0, text: ch }] }] });
      times.push(performance.now() - t0);
      if (answered?.ok === false) { failures.push(`edit failed: ${JSON.stringify(answered).slice(0, 300)}`); break; }
      await sleep(100);
    }
    if (packagedResources) {
      // while the resident tree is alive: does Windows count it as the package's?
      const listed = packagedProcesses(["lualatex", "luahbtex", "tex64"]);
      console.log(`processes Windows lists under a package (tasklist /apps): ${listed.length}`);
      for (const row of listed.slice(0, 12)) console.log(`  ${row}`);
      // (TeX Live's lualatex is not a file of the package: Windows runs it in
      // the package's file redirection but does not list it here)
      const marker = path.join(userDataPath, "tdom-work", "packaged-check.txt");
      try { fs.writeFileSync(marker, String(process.pid)); console.log(`marker written through ${marker}`); }
      catch (error) { failures.push(`could not write into the engine's work directory: ${error.message}`); }
    }
    const sorted = [...times].sort((a, b) => a - b);
    const after = await getJson(`${started.url}/status`);
    const doc = await getJson(`${started.url}/doc`);
    console.log(`typed ${times.length} keys: median ${sorted[Math.floor(sorted.length / 2)]?.toFixed(1)} ms, max ${sorted.at(-1)?.toFixed(1)} ms; mode=${after.mode} srcRev=${after.srcRev}`);
    console.log(`last edit: ${JSON.stringify(after.lastEdit)}`.slice(0, 600));
    if (after.mode !== "structured") failures.push(`engine mode after typing is ${after.mode}`);
    if (doc.source !== source) failures.push("the engine's source differs from what was typed");
    if (after.shipping?.error) failures.push(`shipping chain failed: ${after.shipping.error}`);
    const quietBy = Date.now() + 180_000;
    let last = after;
    while (Date.now() < quietBy && (last.busy || last.canonical?.inFlight || last.canonical?.rev !== last.srcRev)) {
      await sleep(250);
      last = await getJson(`${started.url}/status`);
    }
    const svg = await fetch(`${started.url}/canonical/1.svg?c=${last.canonical?.id}`);
    console.log(`canonical page through the bundled pdftocairo: HTTP ${svg.status}, ${(await svg.text()).length} bytes; shipping=${JSON.stringify(last.shipping && { pages: last.shipping.pages, done: last.shipping.done, error: last.shipping.error })}`);
    if (svg.status !== 200) failures.push("pdftocairo did not produce the canonical page");
    if (last.shipping?.error) failures.push(`shipping chain failed: ${last.shipping.error}`);
  } catch (error) {
    failures.push(error?.stack || String(error));
  } finally {
    try { service.stop(); } catch { /* not started */ }
    await sleep(1500);
    try { fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* a resident still exiting */ }
  }
  if (failures.length) {
    console.log("\nFAILED:\n" + failures.map(f => " - " + f).join("\n"));
    console.log("--- engine stderr (tail) ---\n" + (service.stderrTail || []).join("\n"));
    process.exitCode = 1;
  } else console.log("\nOK: the engine started as the app starts it and answered every keystroke in structured mode");
}

main().then(() => setTimeout(() => process.exit(process.exitCode ?? 0), 200));
