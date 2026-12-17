"use strict";
// tex64-internal #132: main starts the real-time preview engine only when
// what it needs is there; otherwise it answers why, and starts nothing.
const test = require("node:test");
const assert = require("node:assert/strict");
const { registerTdomEngineHandlers } = require("../electron/handlers/tdom-engine.cjs");

const handlerHarness = ({ missingTools = [] } = {}) => {
  const handlers = new Map();
  const mainFrame = {};
  const sender = { mainFrame };
  const calls = [];
  const engine = {
    state: "ready",
    getStatus() { return { state: this.state }; },
    stop() { calls.push("stop"); this.state = "stopped"; },
    missingEngineTools: () => missingTools,
    async start() {
      calls.push("start");
      return { ok: true, url: "http://127.0.0.1:4646" };
    },
  };
  registerTdomEngineHandlers({
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
    getTdomEngineService: () => engine,
    getMainWindow: () => ({ webContents: sender }),
    getWorkspaceRoot: () => "/project",
    pdfWindowManager: {},
    livePdfFallback: { inputs: { clear() {} } },
    synctexService: {},
    sendToRenderer() {},
  });
  const start = (program) => handlers.get("tex64:tdom:start")({ sender, senderFrame: mainFrame }, program);
  return { start, calls };
};

test("without Poppler the engine is not started, and the answer names what is missing", async () => {
  const h = handlerHarness({ missingTools: ["pdftocairo", "pdftotext", "pdfinfo"] });
  const answer = await h.start("lualatex");
  assert.equal(answer.ok, false);
  assert.equal(answer.code, "TDOM_ENGINE_TOOLS_MISSING");
  assert.match(answer.error, /pdftocairo, pdftotext, pdfinfo/);
  assert.deepEqual(h.calls, []);
});

test("another typesetter is answered with the whole-document compile, and a running engine is stopped", async () => {
  for (const program of ["uplatex", "pdflatex", "xelatex"]) {
    const h = handlerHarness();
    assert.deepEqual(await h.start(program), { ok: true, fallback: true });
    assert.deepEqual(h.calls, ["stop"], program);
  }
  const lua = handlerHarness();
  assert.equal((await lua.start("lualatex")).url, "http://127.0.0.1:4646");
  assert.deepEqual(lua.calls, ["start"]);
});
