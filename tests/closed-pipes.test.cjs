"use strict";

// Writing to a pipe nobody reads any more fails after the write call returned.
// Without an "error" listener Electron shows that as an error dialog.

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const { test } = require("node:test");

const root = path.join(__dirname, "..");
const { ignoreClosedLogOutput } = require("../electron/services/log-output.cjs");
const { TexlabService } = require("../electron/services/texlab/service.cjs");
const { CodexAppServerClient } = require("../electron/services/codex/app-server-client.cjs");

// More than a pipe holds, so the write is still waiting when the reader stops.
const LARGE = "x".repeat(1024 * 1024);

test("the app keeps running when whatever launched it stops reading the log", async () => {
  // The start of main.cjs as it is, up to its first own service after the guard.
  const main = fs.readFileSync(path.join(root, "electron/main.cjs"), "utf8");
  const head = main.slice(0, main.indexOf("const { temporaryLockDirectory"));
  assert.ok(head.includes('require("electron")'));
  const code = `
    process.once("message", async () => {
      ((require) => { ${head} })((name) => name === "electron" ? {}
        : require(name.startsWith("./") ? ${JSON.stringify(path.join(root, "electron"))} + name.slice(1) : name));
      for (let i = 0; i < 4; i++) {
        console.log("line"); console.warn("line");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      process.send("still running", () => process.exit(0));
    });
    process.send("ready");`;
  const child = spawn(process.execPath, ["-e", code], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  const messages = [];
  child.on("message", (message) => messages.push(message));
  await once(child, "message");
  child.stdout.destroy();
  child.stderr.destroy();
  child.send("go");
  const [exitCode] = await once(child, "exit");
  assert.deepEqual({ messages, exitCode }, { messages: ["ready", "still running"], exitCode: 0 });
});

test("only a closed log pipe is ignored", () => {
  const stream = new PassThrough();
  ignoreClosedLogOutput([stream]);
  stream.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
  const full = Object.assign(new Error("write ENOSPC"), { code: "ENOSPC" });
  assert.throws(() => stream.emit("error", full), full);
});

const posixOnly = process.platform === "win32" ? "uses a shell script as the other program" : false;
// How a stream ended. Not events.once(): that listens for "error" as well, and
// an unhandled one must fail the test.
const endOf = (stream) => new Promise((resolve) => {
  stream.once("close", () => resolve(stream.errored?.code));
});
const program = (t, body) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tex64-closed-pipes-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "program");
  fs.writeFileSync(file, `#!/bin/sh\n${body}\nexec sleep 30\n`, { mode: 0o755 });
  return file;
};

for (const way of ["restarted", "killed"]) {
  test(`texlab ${way} while a message is on its way`, { skip: posixOnly }, async (t) => {
    const service = new TexlabService();
    service.binaryPath = program(t, "");
    t.after(() => service.shutdown());
    t.mock.method(console, "warn", () => {});
    assert.equal(service.send({ method: "textDocument/didOpen", params: { text: LARGE } }), true);
    const { proc } = service;
    const ended = endOf(proc.stdin);
    if (way === "restarted") service.send({ method: "initialize" });
    else proc.kill("SIGKILL");
    assert.equal(await ended, "EPIPE");
  });
}

test("codex stopped while a message is on its way", { skip: posixOnly }, async (t) => {
  const client = new CodexAppServerClient(program(t, `read -r line; echo '{"id":1,"result":{}}'`));
  t.after(() => client.stop());
  const log = [];
  client.on("stderr", (text) => log.push(text));
  await client.start();
  const ended = endOf(client.child.stdin);
  const answer = assert.rejects(client.request("turn/start", { text: LARGE }), /stopped/);
  await client.stop();
  await answer;
  assert.equal(await ended, "EPIPE");
  assert.deepEqual(log, ["stdin write failed: write EPIPE"]);
});
