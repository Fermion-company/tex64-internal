"use strict";

// A project folder renamed or moved by another program while it is open: the
// save says so, keeps the text, writes nothing at the old place, and works
// again as soon as the folder is back.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { WorkspaceManager, WorkspaceError } = require("../electron/services/workspace.cjs");
const { createWorkspaceContext } = require("../electron/handlers/workspace/context.cjs");
const { createWorkspaceFileHandlers } = require("../electron/handlers/workspace/file-handlers.cjs");

test("a save into a project folder that is gone names the folder, and works when it is back", async (t) => {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tex64-missing-folder-")));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const root = path.join(parent, "book");
  const moved = path.join(parent, "book two");
  fs.mkdirSync(path.join(root, "chapters"), { recursive: true });
  const file = "chapters/one.tex";
  fs.writeFileSync(path.join(root, file), "One.\n");

  const workspace = new WorkspaceManager();
  workspace.setRootPath(root);
  const results = [];
  const context = createWorkspaceContext({
    fs, fsp: fs.promises, path, workspace, WorkspaceError, state: {},
    sendToRenderer: (event, value) => { if (event === "saveResult") results.push(value); },
    sendIssues: () => {},
  });
  context.updateWorkspaceIfNeeded = async () => {};
  context.requestIndex = () => {};
  const { handleSaveFile } = createWorkspaceFileHandlers(context);
  const save = async (text) => {
    await handleSaveFile(file, text, { expectedContent: "One.\n" });
    return results.at(-1);
  };

  fs.renameSync(root, moved);
  const lost = await save("One, typed on.\n");
  assert.equal(lost.ok, false);
  assert.match(lost.error, /project folder is missing/i);
  assert.equal(fs.existsSync(root), false, "the old folder is not made anew");
  assert.equal(fs.readFileSync(path.join(moved, file), "utf8"), "One.\n");

  fs.renameSync(moved, root);
  assert.equal((await save("One, typed on.\n")).ok, true);
  assert.equal(fs.readFileSync(path.join(root, file), "utf8"), "One, typed on.\n");

  // A bad name in a folder that is there is still what it was.
  await handleSaveFile("../outside.tex", "x", { expectedContent: "" });
  assert.equal(results.at(-1).error, WorkspaceError.invalidPath);
});
