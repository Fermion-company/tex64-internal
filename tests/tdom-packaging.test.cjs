"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { syncTdomEngine } = require("../scripts/sync-tdom-engine.cjs");
const { prepareTdomShim } = require("../scripts/prepare-tdom-shim.cjs");
const verifyPackagedShim = require("../scripts/verify-tdom-shim.cjs");

const fixture = t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tex64-tdom-package-"));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const sourceDir = path.join(root, "source");
  const checkpoint = path.join(sourceDir, "engine/checkpoint");
  fs.mkdirSync(checkpoint, { recursive: true });
  fs.writeFileSync(path.join(sourceDir, "server.js"), "");
  fs.writeFileSync(path.join(sourceDir, "package.json"), '{"type":"module"}');
  fs.writeFileSync(path.join(checkpoint, "tdomfork.c"), "source fixture");
  fs.writeFileSync(path.join(checkpoint, "forkshim-probe.lua"), "probe fixture");
  // A deterministic native-build stand-in: exercise the actual sync, prepare
  // and packaged-layout checks without requiring a compiler in unit tests.
  fs.writeFileSync(path.join(checkpoint, "forkshim.js"), `
    import fs from 'node:fs'; import path from 'node:path'; import {createHash} from 'node:crypto';
    export async function buildPrebuiltShim({ sourceDir, arch, platform }) {
      const out = path.join(sourceDir, 'prebuilt', 'tdomfork-' + platform + '-' + arch + '.so');
      fs.mkdirSync(path.dirname(out), {recursive:true});
      const bytes = Buffer.alloc(32); bytes.writeUInt32LE(0xfeedfacf,0);
      bytes.writeUInt32LE(arch === 'arm64' ? 0x0100000c : 0x01000007,4);
      fs.writeFileSync(out,bytes);
      fs.writeFileSync(out+'.sha256',createHash('sha256').update(fs.readFileSync(path.join(sourceDir,'tdomfork.c'))).digest('hex')+'\\n');
      return out;
    }
  `);
  fs.writeFileSync(path.join(checkpoint, "synctex-batch.js"), `
    import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
    export const syncTeXBatchSourceHash = () => 'fixture';
    export function buildPrebuiltSyncTeXHelper({arch}) {
      const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'prebuilt');
      const out = path.join(dir, 'tdom-synctex-batch-darwin-' + arch);
      fs.copyFileSync(path.join(dir, 'tdomfork-darwin-' + arch + '.so'), out);
      fs.chmodSync(out, 0o755); fs.writeFileSync(out + '.sha256', syncTeXBatchSourceHash());
      return out;
    }
  `);
  return { root, sourceDir };
};

for (const [arch, id] of [["arm64", 3], ["x64", 1]]) {
  test(`sync builds and stamps ${arch}; packaged shim is unpacked and discovered for signing`, { skip: process.platform !== "darwin" }, async t => {
    const { root, sourceDir } = fixture(t);
    const contents = path.join(root, "TeX64.app/Contents");
    const destinationDir = path.join(contents, "Resources/app.asar.unpacked/Resources/tdom-engine");
    await syncTdomEngine({ sourceDir, destinationDir, arch });
    const checkpoint = path.join(destinationDir, "engine/checkpoint");
    const so = path.join(checkpoint, `prebuilt/tdomfork-darwin-${arch}.so`);
    const hash = createHash("sha256").update(fs.readFileSync(path.join(checkpoint, "tdomfork.c"))).digest("hex");
    assert.equal(fs.readFileSync(so + ".sha256", "utf8").trim(), hash);
    verifyPackagedShim({ appOutDir: root, electronPlatformName: "darwin", arch: id });
    const { walkAsync } = require("../node_modules/@electron/osx-sign/dist/cjs/util.js");
    const signable = await walkAsync(contents);
    const helper = path.join(checkpoint, `prebuilt/tdom-synctex-batch-darwin-${arch}`);
    assert.ok(signable.includes(so));
    assert.ok(signable.includes(helper));
    const config = require("../package.json");
    assert.ok(config.build.asarUnpack.includes("Resources/tdom-engine/**"));
    assert.ok(config.build.mac.files.includes("Resources/**"));
    assert.equal(config.build.afterPack, "scripts/verify-tdom-shim.cjs");
    assert.match(config.scripts["dist:prep"], /prepare-tdom-shim/);
    fs.writeFileSync(helper + ".sha256", "stale");
    assert.throws(() => verifyPackagedShim({ appOutDir: root, electronPlatformName: "darwin", arch: id }), /Stale packaged SyncTeX/);
    fs.writeFileSync(so + ".sha256", "stale");
    assert.throws(() => verifyPackagedShim({ appOutDir: root, electronPlatformName: "darwin", arch: id }), /Stale/);
    await prepareTdomShim({ engineDir: destinationDir, arch });
    assert.equal(fs.readFileSync(so + ".sha256", "utf8").trim(), hash);
    assert.throws(() => verifyPackagedShim({ appOutDir: root, electronPlatformName: "darwin", arch: id === 3 ? 1 : 3 }), /ENOENT/);
  });
}

test("missing build API and failed native build abort packaging", async t => {
  const { root, sourceDir } = fixture(t);
  const file = path.join(sourceDir, "engine/checkpoint/forkshim.js");
  fs.writeFileSync(file, "export const oldEngine = true;");
  await assert.rejects(prepareTdomShim({ engineDir: sourceDir, platform: "darwin" }), /update TDOM_ENGINE_COMMIT/);
  const broken = path.join(root, "broken");
  fs.cpSync(sourceDir, broken, { recursive: true });
  fs.writeFileSync(path.join(broken, "engine/checkpoint/forkshim.js"), "export async function buildPrebuiltShim() { throw new Error('cc failed'); }");
  await assert.rejects(prepareTdomShim({ engineDir: broken, platform: "darwin" }), /cc failed/);
});

test("Linux packaging retains runtime compilation", async () => {
  assert.equal(await prepareTdomShim({ engineDir: "/missing", platform: "linux" }), null);
  verifyPackagedShim({ appOutDir: "/missing", electronPlatformName: "linux", arch: 1 });
});

test("Windows packages an x64 clone library that needs only system DLLs", async t => {
  const { root, sourceDir } = fixture(t);
  const checkpoint = path.join(sourceDir, "engine/checkpoint");
  fs.writeFileSync(path.join(checkpoint, "tdomfork-win.c"), "windows source fixture");
  // A minimal PE32+ image: one section holding an import table of `names`.
  const image = (machine, names) => {
    const b = Buffer.alloc(0x600);
    b.writeUInt32LE(0x80, 0x3c); b.writeUInt32LE(0x4550, 0x80);
    b.writeUInt16LE(machine, 0x84); b.writeUInt16LE(1, 0x86); b.writeUInt16LE(240, 0x94);
    b.writeUInt16LE(0x20b, 0x98); b.writeUInt32LE(0x1000, 0x98 + 112 + 8);
    const section = 0x98 + 240;
    b.writeUInt32LE(0x400, section + 8); b.writeUInt32LE(0x1000, section + 12);
    b.writeUInt32LE(0x400, section + 16); b.writeUInt32LE(0x200, section + 20);
    let text = 0x200 + 20 * (names.length + 1);
    names.forEach((name, i) => {
      b.writeUInt32LE(0x1000 + text - 0x200, 0x200 + i * 20 + 12);
      text += b.write(name + "\0", text, "latin1");
    });
    return b;
  };
  fs.writeFileSync(path.join(checkpoint, "forkshim.js"), `
    import fs from 'node:fs'; import path from 'node:path'; import {createHash} from 'node:crypto';
    export async function buildPrebuiltShim({ sourceDir, arch, platform }) {
      const out = path.join(sourceDir, 'prebuilt', 'tdomfork-' + platform + '-' + arch + '.so');
      fs.mkdirSync(path.dirname(out), {recursive:true});
      fs.writeFileSync(out, Buffer.from(${JSON.stringify(image(0x8664, ["KERNEL32.dll", "api-ms-win-crt-stdio-l1-1-0.dll"]).toString("base64"))}, 'base64'));
      fs.writeFileSync(out+'.sha256',createHash('sha256').update(fs.readFileSync(path.join(sourceDir,'tdomfork-win.c'))).digest('hex')+'\\n');
      return out;
    }
  `);
  const destinationDir = path.join(root, "resources/app.asar.unpacked/Resources/tdom-engine");
  fs.cpSync(sourceDir, destinationDir, { recursive: true });
  const so = await prepareTdomShim({ engineDir: destinationDir, platform: "win32", arch: "x64" });
  assert.equal(path.basename(so), "tdomfork-win32-x64.so");
  verifyPackagedShim.verifyWindowsShim({ appOutDir: root, arch: 1 });
  // (afterPack also requires the bundled Poppler runtime beside the engine)
  assert.throws(() => verifyPackagedShim({ appOutDir: root, electronPlatformName: "win32", arch: 1 }), /ENOENT/);
  await assert.rejects(prepareTdomShim({ engineDir: destinationDir, platform: "win32", arch: "arm64" }), /Unsupported/);
  fs.writeFileSync(so, image(0x8664, ["KERNEL32.dll", "libwinpthread-1.dll"]));
  assert.throws(() => verifyPackagedShim.verifyWindowsShim({ appOutDir: root, arch: 1 }), /libwinpthread/);
  fs.writeFileSync(so, image(0xaa64, ["KERNEL32.dll"]));
  assert.throws(() => verifyPackagedShim.verifyWindowsShim({ appOutDir: root, arch: 1 }), /Wrong architecture/);
  fs.writeFileSync(so + ".sha256", "stale");
  assert.throws(() => verifyPackagedShim.verifyWindowsShim({ appOutDir: root, arch: 1 }), /Stale/);
});
