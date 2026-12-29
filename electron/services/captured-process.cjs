"use strict";

const { spawn } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");
const { terminateWindowsProcessTree } = require("./process-tree.cjs");

const HEAD_CHARS = 4 * 1024 * 1024;
const TAIL_CHARS = 12 * 1024 * 1024;
const OMITTED = "\n[tex64] … output omitted …\n";

/**
 * What a child process prints, as text.
 * - A character split over two chunks stays one character (Japanese file names
 *   and messages came out broken at the seams).
 * - A document that loops prints without end. Kept whole, that grew until the
 *   longest string JavaScript allows, and the error ended the app; the start
 *   and the end are what a reader needs.
 */
class CapturedOutput {
  constructor({ headChars = HEAD_CHARS, tailChars = TAIL_CHARS } = {}) {
    this.headChars = headChars;
    this.tailChars = tailChars;
    this.head = "";
    this.tail = "";
    this.omitted = false;
  }

  listen(stream) {
    const decoder = new StringDecoder("utf8");
    stream?.on("data", (chunk) => this.append(typeof chunk === "string" ? chunk : decoder.write(chunk)));
    stream?.on("end", () => this.append(decoder.end()));
  }

  append(text) {
    if (!text) return;
    if (!this.tail && this.head.length + text.length <= this.headChars) {
      this.head += text;
      return;
    }
    this.tail += text;
    // Cut only now and then: slicing on every chunk would copy the tail each time.
    if (this.tail.length > this.tailChars * 2) {
      this.tail = this.tail.slice(-this.tailChars);
      this.omitted = true;
    }
  }

  toString() {
    return this.head + (this.omitted ? OMITTED : "") + this.tail;
  }
}

/**
 * Run a helper program to its end. Resolves with { output, status, timedOut };
 * rejects when it cannot be started. A helper that never ends is stopped after
 * `timeoutMs`, so that what waits for it (a save, a jump) goes on.
 */
const runCapturedProcess = (command, args, { cwd, env, timeoutMs = 0 } = {}) =>
  new Promise((resolve, reject) => {
    // (windowsHide: no console window flashes up on Windows)
    const proc = spawn(command, args, { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const output = new CapturedOutput();
    let timedOut = false;
    let timer = null;
    let settled = false;
    const settle = (finish, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      finish(value);
    };
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        output.append(`\n[tex64] Stopped after ${Math.round(timeoutMs / 1000)} seconds.\n`);
        // On Windows a TeX tool is a small launcher; the program itself is its child.
        if (process.platform === "win32") void terminateWindowsProcessTree(proc);
        else proc.kill("SIGKILL");
        // a grandchild may hold the pipes open; "close" would wait for it
        proc.stdout?.destroy();
        proc.stderr?.destroy();
        settle(resolve, { output: output.toString(), status: 1, timedOut });
      }, timeoutMs);
      timer.unref?.();
    }
    output.listen(proc.stdout);
    output.listen(proc.stderr);
    proc.on("error", (error) => settle(reject, error));
    proc.on("close", (code) => settle(resolve, { output: output.toString(), status: code ?? 1, timedOut }));
  });

module.exports = { CapturedOutput, runCapturedProcess };
