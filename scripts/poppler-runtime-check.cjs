'use strict';
// Structural and execution checks for a bundled Poppler runtime
// (Resources/poppler/<darwin-arm64|darwin-x64>). Shared by the build-time
// fetcher and the macOS afterPack verification, so a packaged app is held to
// the same rules as the freshly assembled tree.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const EXECUTABLES = ['pdftocairo', 'pdftotext', 'pdfinfo'];
// Electron 42 declares LSMinimumSystemVersion 12.0; nothing bundled may need more.
const MINIMUM_MACOS = [12, 0, 0];
const CPU_TYPES = { 'darwin-arm64': 0x0100000c, 'darwin-x64': 0x01000007 };

const LC_LOAD_DYLIB = 0xc, LC_ID_DYLIB = 0xd, LC_LOAD_WEAK_DYLIB = 0x80000018,
  LC_RPATH = 0x8000001c, LC_REEXPORT_DYLIB = 0x8000001f, LC_LAZY_LOAD_DYLIB = 0x20,
  LC_LOAD_UPWARD_DYLIB = 0x80000023, LC_VERSION_MIN_MACOSX = 0x24, LC_BUILD_VERSION = 0x32;
const DEPENDENCY_COMMANDS = new Set([LC_LOAD_DYLIB, LC_LOAD_WEAK_DYLIB, LC_REEXPORT_DYLIB, LC_LAZY_LOAD_DYLIB, LC_LOAD_UPWARD_DYLIB]);

const isMachO = (file) => {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(4);
    return fs.readSync(fd, head, 0, 4, 0) === 4 && head.readUInt32LE(0) === 0xfeedfacf;
  } finally { fs.closeSync(fd); }
};

// Reads the load commands of a thin 64-bit little-endian Mach-O file.
function readMachO(file) {
  const data = fs.readFileSync(file);
  if (data.length < 32 || data.readUInt32LE(0) !== 0xfeedfacf) throw new Error(`Not a thin 64-bit Mach-O file: ${file}`);
  const string = (start, end) => {
    const stop = data.indexOf(0, start);
    return data.toString('utf8', start, stop < 0 || stop > end ? end : stop);
  };
  const version = (value) => [value >>> 16, (value >>> 8) & 0xff, value & 0xff];
  const result = { cpu: data.readUInt32LE(4), fileType: data.readUInt32LE(12), dependencies: [], rpaths: [], id: null, minos: null };
  let offset = 32;
  for (let index = 0, count = data.readUInt32LE(16); index < count; index += 1) {
    const cmd = data.readUInt32LE(offset), size = data.readUInt32LE(offset + 4);
    if (size < 8 || offset + size > data.length) throw new Error(`Malformed load command in ${file}`);
    if (DEPENDENCY_COMMANDS.has(cmd)) result.dependencies.push(string(offset + data.readUInt32LE(offset + 8), offset + size));
    else if (cmd === LC_ID_DYLIB) result.id = string(offset + data.readUInt32LE(offset + 8), offset + size);
    else if (cmd === LC_RPATH) result.rpaths.push(string(offset + data.readUInt32LE(offset + 8), offset + size));
    else if (cmd === LC_BUILD_VERSION) result.minos = version(data.readUInt32LE(offset + 12));
    else if (cmd === LC_VERSION_MIN_MACOSX && !result.minos) result.minos = version(data.readUInt32LE(offset + 8));
    offset += size;
  }
  return result;
}

const isSystemLibrary = (name) => name.startsWith('/usr/lib/') || name.startsWith('/System/Library/');
const formatVersion = (parts) => parts.join('.');
const newerThan = (a, b) => { for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] > b[i]; return false; };

// Every non-system dependency of the executables must resolve to a file in
// <root>/lib; nothing may point at Homebrew, conda, or another absolute path.
function checkLayout(root, key) {
  const cpu = CPU_TYPES[key];
  if (!cpu) throw new Error(`Unsupported Poppler runtime: ${key}`);
  const libDir = path.join(root, 'lib');
  const machO = [];
  for (const name of EXECUTABLES) {
    const file = path.join(root, 'bin', name);
    fs.accessSync(file, fs.constants.X_OK);
    machO.push(file);
  }
  for (const name of fs.readdirSync(libDir)) machO.push(path.join(libDir, name));
  const used = new Set();
  for (const file of machO) {
    const info = readMachO(file);
    if (info.cpu !== cpu) throw new Error(`Wrong architecture for ${key}: ${file}`);
    if (!info.minos || newerThan(info.minos, MINIMUM_MACOS)) {
      throw new Error(`${file} requires macOS ${info.minos ? formatVersion(info.minos) : 'unknown'}; TeX64 supports ${formatVersion(MINIMUM_MACOS)}`);
    }
    for (const dependency of info.dependencies) {
      if (isSystemLibrary(dependency)) continue;
      const match = /^@(rpath|loader_path)\/(?:\.\.\/lib\/)?([^/]+)$/.exec(dependency);
      if (!match) throw new Error(`Unbundled dependency ${dependency} in ${file}`);
      const target = path.join(libDir, match[2]);
      if (!fs.existsSync(target)) throw new Error(`Missing bundled library ${match[2]} for ${file}`);
      used.add(match[2]);
    }
  }
  const unused = fs.readdirSync(libDir).filter((name) => !used.has(name));
  if (unused.length) throw new Error(`Unreferenced libraries in ${libDir}: ${unused.join(', ')}`);
  for (const file of ['fonts.conf', 'conf.d']) fs.accessSync(path.join(root, 'etc', 'fonts', file));
}

function canExecute(key) {
  if (process.platform !== 'darwin') return false;
  if (key === `darwin-${os.arch()}`) return true;
  // An x64 runtime runs on Apple silicon only through Rosetta 2.
  if (key === 'darwin-x64' && os.arch() === 'arm64') {
    return spawnSync('/usr/bin/arch', ['-x86_64', '/usr/bin/true']).status === 0;
  }
  return false;
}

// A one-page PDF whose text uses the non-embedded base-14 Helvetica, so the
// conversion exercises fontconfig substitution through the bundled fonts.conf.
function sampleWithoutEmbeddedFont() {
  const stream = 'BT /F1 24 Tf 72 720 Td (TeX64 Poppler check) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = Buffer.byteLength(body);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = Buffer.byteLength(body);
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

// The environment the TDOM engine gives Poppler, minus everything inherited:
// no Homebrew on PATH, an empty HOME, and fontconfig pointed at the bundle.
function isolatedEnv(root, home) {
  const fonts = path.join(root, 'etc', 'fonts');
  return { PATH: `${path.join(root, 'bin')}:/usr/bin:/bin`, HOME: home, TMPDIR: home, FONTCONFIG_FILE: path.join(fonts, 'fonts.conf'), FONTCONFIG_PATH: fonts };
}

function checkExecution(root, key) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tex64-poppler-check-'));
  try {
    const env = isolatedEnv(root, home);
    const run = (name, args) => execFileSync(path.join(root, 'bin', name), args, { env, cwd: home, encoding: 'utf8', timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const name of EXECUTABLES) {
      const result = spawnSync(path.join(root, 'bin', name), ['-v'], { env, cwd: home, encoding: 'utf8', timeout: 60000 });
      if (result.status !== 0 || !/version \d+\.\d+\.\d+/.test(result.stderr + result.stdout)) {
        throw new Error(`${key} ${name} -v failed (${result.status ?? result.signal}): ${(result.stderr || result.error?.message || '').trim()}`);
      }
    }
    const pdf = path.join(home, 'check.pdf');
    fs.writeFileSync(pdf, sampleWithoutEmbeddedFont());
    if (!/Pages:\s+1\b/.test(run('pdfinfo', [pdf]))) throw new Error(`${key} pdfinfo did not report the sample page`);
    if (!run('pdftotext', [pdf, '-']).includes('TeX64 Poppler check')) throw new Error(`${key} pdftotext did not extract the sample text`);
    const svg = path.join(home, 'check.svg');
    run('pdftocairo', ['-svg', pdf, svg]);
    // cairo writes one <g id="glyph-F-N"> (older cairo: <symbol id="glyphF-N">)
    // per distinct glyph; "TeX64 Poppler check" has 13 distinct characters.
    const glyphs = (fs.readFileSync(svg, 'utf8').match(/id="glyph-?\d+-\d+"/g) || []).length;
    if (glyphs < 13) throw new Error(`${key} pdftocairo drew ${glyphs} glyphs for a non-embedded font; fontconfig did not resolve a substitute`);
    return { glyphs };
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

module.exports = { EXECUTABLES, MINIMUM_MACOS, readMachO, isMachO, isSystemLibrary, checkLayout, canExecute, checkExecution, isolatedEnv };
