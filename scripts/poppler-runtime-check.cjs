'use strict';
// Structural and execution checks for a bundled Poppler runtime
// (Resources/poppler/<darwin-arm64|darwin-x64|win32-x64>). Shared by the
// build-time fetcher and the afterPack verification, so a packaged app is held
// to the same rules as the freshly assembled tree.
//
// The two binary formats differ in where libraries live: macOS keeps the
// executables in bin/ and their dylibs in lib/ (reached through @rpath), while
// Windows loads DLLs from the executable's own folder, so bin/ holds both.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const manifest = require('./poppler-runtime-manifest.json');
const { readPe, PE_MACHINE_X64 } = require('./pe-imports.cjs');

// Electron 42 declares LSMinimumSystemVersion 12.0; nothing bundled may need more.
const MINIMUM_MACOS = [12, 0, 0];
const MACHO_CPU_TYPES = { 'darwin-arm64': 0x0100000c, 'darwin-x64': 0x01000007 };
const PE_MACHINES = { 'win32-x64': PE_MACHINE_X64 };

function targetOf(key) {
  if (!manifest.targets[key]) throw new Error(`Unsupported Poppler runtime: ${key}`);
  const [platform, arch] = key.split('-');
  return { platform, arch, windows: platform === 'win32', libDir: platform === 'win32' ? 'bin' : 'lib' };
}

const executableNames = (key) => manifest.executables.map((name) => (targetOf(key).windows ? `${name}.exe` : name));

// ---- Mach-O (macOS)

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

const formatVersion = (parts) => parts.join('.');
const newerThan = (a, b) => { for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] > b[i]; return false; };

// ---- PE (Windows)

// A DLL Windows itself provides: an API set, or a file of System32. The
// universal C runtime is one of them since Windows 10, so conda's copy of it
// (package `ucrt`) is not carried.
const WINDOWS_SYSTEM_DLLS = new Set(['advapi32.dll', 'bcrypt.dll', 'comdlg32.dll', 'crypt32.dll', 'dwrite.dll', 'gdi32.dll', 'iphlpapi.dll',
  'kernel32.dll', 'msimg32.dll', 'ole32.dll', 'rpcrt4.dll', 'secur32.dll', 'shell32.dll', 'user32.dll', 'usp10.dll', 'winspool.drv',
  'wldap32.dll', 'ws2_32.dll', 'ucrtbase.dll', 'ntdll.dll', 'shlwapi.dll', 'oleaut32.dll', 'version.dll', 'userenv.dll', 'normaliz.dll',
  'dnsapi.dll', 'winmm.dll', 'imm32.dll', 'setupapi.dll', 'cfgmgr32.dll', 'psapi.dll', 'dbghelp.dll']);

// ---- shared

// Whether a dependency is the operating system's, and otherwise the file name
// it resolves to in the runtime's library folder.
function isSystemLibrary(key, name) {
  return targetOf(key).windows
    ? /^(api-ms-|ext-ms-)/i.test(name) || WINDOWS_SYSTEM_DLLS.has(name.toLowerCase())
    : name.startsWith('/usr/lib/') || name.startsWith('/System/Library/');
}

function bundledName(key, dependency, file) {
  if (targetOf(key).windows) return dependency;
  const match = /^@(?:rpath|loader_path)\/(?:\.\.\/lib\/)?([^/]+)$/.exec(dependency);
  if (!match) throw new Error(`Unbundled dependency ${dependency} in ${file}`);
  return match[1];
}

// The architecture and the non-system libraries of one binary.
function readBinary(key, file) {
  const { windows } = targetOf(key);
  if (windows) {
    const { machine, imports } = readPe(file);
    if (machine !== PE_MACHINES[key]) throw new Error(`Wrong architecture for ${key}: ${file}`);
    return imports.filter((name) => !isSystemLibrary(key, name)).map((name) => bundledName(key, name, file));
  }
  const info = readMachO(file);
  if (info.cpu !== MACHO_CPU_TYPES[key]) throw new Error(`Wrong architecture for ${key}: ${file}`);
  if (!info.minos || newerThan(info.minos, MINIMUM_MACOS)) {
    throw new Error(`${file} requires macOS ${info.minos ? formatVersion(info.minos) : 'unknown'}; TeX64 supports ${formatVersion(MINIMUM_MACOS)}`);
  }
  return info.dependencies.filter((name) => !isSystemLibrary(key, name)).map((name) => bundledName(key, name, file));
}

// Finds a library by name in a folder; Windows file names are case-insensitive.
function findIn(dir, name, windows) {
  if (!windows) return fs.existsSync(path.join(dir, name)) ? name : null;
  return fs.readdirSync(dir).find((entry) => entry.toLowerCase() === name.toLowerCase()) || null;
}

// Walks the dependencies of the executables in `binDir`. Every non-system
// dependency must be a file of `libDir`. Returns library name -> file.
function dependencyClosure(key, binDir, libDir) {
  const { windows } = targetOf(key);
  const libraries = new Map();
  const queue = executableNames(key).map((name) => path.join(binDir, name));
  while (queue.length) {
    const file = queue.shift();
    for (const dependency of readBinary(key, file)) {
      const name = findIn(libDir, dependency, windows);
      if (!name) throw new Error(`Unresolved dependency ${dependency} in ${file}`);
      if (libraries.has(name)) continue;
      libraries.set(name, path.join(libDir, name));
      queue.push(path.join(libDir, name));
    }
  }
  return libraries;
}

// Every non-system dependency of the executables must resolve to a file in the
// runtime's library folder, which holds nothing else; nothing may point at
// Homebrew, conda, or another absolute path. Each pinned package has its
// license folder.
function checkLayout(root, key) {
  const { windows, libDir } = targetOf(key);
  const bin = path.join(root, 'bin');
  const executables = executableNames(key);
  for (const name of executables) fs.accessSync(path.join(bin, name), windows ? fs.constants.R_OK : fs.constants.X_OK);
  const libraries = dependencyClosure(key, bin, path.join(root, libDir));
  const expected = new Set([...libraries.keys(), ...(windows ? executables : [])]);
  const unused = fs.readdirSync(path.join(root, libDir)).filter((name) => !expected.has(name));
  if (unused.length) throw new Error(`Unreferenced files in ${path.join(root, libDir)}: ${unused.join(', ')}`);
  if (!windows && fs.readdirSync(bin).length !== executables.length) throw new Error(`Unexpected files in ${bin}`);
  for (const file of ['fonts.conf', 'conf.d']) fs.accessSync(path.join(root, 'etc', 'fonts', file));
  for (const item of manifest.targets[key].packages) {
    fs.accessSync(path.join(root, 'legal', `${item.name}-${item.version}-${item.build}`, 'package.json'));
  }
}

function canExecute(key) {
  const { platform, arch } = targetOf(key);
  if (process.platform !== platform) return false;
  if (arch === os.arch()) return true;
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
// on PATH only the runtime and the system's own folders (no Homebrew, no TeX
// Live), an empty home and cache folder, and fontconfig pointed at the bundle.
function isolatedEnv(root, home, key) {
  const fonts = path.join(root, 'etc', 'fonts');
  const fontconfig = { FONTCONFIG_FILE: path.join(fonts, 'fonts.conf'), FONTCONFIG_PATH: fonts };
  if (!targetOf(key).windows) return { PATH: `${path.join(root, 'bin')}:/usr/bin:/bin`, HOME: home, TMPDIR: home, ...fontconfig };
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  return {
    SystemRoot: systemRoot, windir: systemRoot, TEMP: home, TMP: home, USERPROFILE: home,
    LOCALAPPDATA: path.join(home, 'local'), PATH: [path.join(root, 'bin'), path.join(systemRoot, 'System32')].join(';'), ...fontconfig,
  };
}

function checkExecution(root, key) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tex64-poppler-check-'));
  try {
    const env = isolatedEnv(root, home, key);
    const exe = (name) => path.join(root, 'bin', targetOf(key).windows ? `${name}.exe` : name);
    const run = (name, args) => execFileSync(exe(name), args, { env, cwd: home, encoding: 'utf8', timeout: 180000, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const name of manifest.executables) {
      const result = spawnSync(exe(name), ['-v'], { env, cwd: home, encoding: 'utf8', timeout: 60000 });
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
  } finally { fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
}

module.exports = {
  MINIMUM_MACOS, targetOf, executableNames, readMachO, isMachO, isSystemLibrary, dependencyClosure,
  checkLayout, canExecute, checkExecution, isolatedEnv,
};
