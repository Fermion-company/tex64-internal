#!/usr/bin/env node
'use strict';
// Build-time only: assembles the Poppler tools the TDOM engine runs
// (pdftocairo, pdftotext, pdfinfo) for Windows from pinned conda-forge
// packages into Resources/poppler/win32-x64/, the way
// fetch-poppler-runtime.cjs does for macOS. Only the DLLs reachable from
// those three executables are kept, unmodified. Never uses a Poppler that
// happens to be installed (TeX Live for Windows carries xpdf tools of the
// same names; they are not Poppler's).
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { execFileSync, spawnSync } = require('node:child_process');
const manifest = require('./poppler-runtime-manifest.win32.json');
const { readPe, PE_MACHINE_X64 } = require('./pe-imports.cjs');

const KEY = 'win32-x64';
const EXECUTABLES = manifest.executables.map((name) => `${name}.exe`);
const destination = path.join(__dirname, '..', 'Resources', 'poppler');
const fontsConf = path.join(__dirname, 'poppler-fonts.win32.conf');
const digest = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');
const systemRoot = () => process.env.SystemRoot || 'C:\\Windows';
// bsdtar ships with Windows 10 1803 and later; it reads the zip a .conda is.
const TAR = process.platform === 'win32' ? path.join(systemRoot(), 'System32', 'tar.exe') : '/usr/bin/tar';

async function download(url, expected) {
  if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error(`Missing pinned SHA-256: ${url}`);
  const response = await fetch(url, { signal: AbortSignal.timeout(300000) });
  if (!response.ok) throw new Error(`Download failed: ${response.status} ${url}`);
  const data = Buffer.from(await response.arrayBuffer());
  if (digest(data) !== expected) throw new Error(`SHA-256 mismatch: ${url} is ${digest(data)}`);
  return data;
}

const unsafeMember = (name) => path.posix.isAbsolute(name) || /^[A-Za-z]:/.test(name) || name.split(/[\\/]/).includes('..');

// A .conda file is a zip holding info-*.tar.zst and pkg-*.tar.zst.
function extractConda(archive, prefix, infoDir) {
  if (typeof zlib.zstdDecompressSync !== 'function') throw new Error('Node with zlib zstd support (>= 22.15) is required');
  const members = execFileSync(TAR, ['-tf', archive], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
  const pkg = members.find((name) => /^pkg-.+\.tar\.zst$/.test(name));
  const info = members.find((name) => /^info-.+\.tar\.zst$/.test(name));
  if (!pkg || !info || members.some(unsafeMember)) throw new Error(`Unexpected .conda layout: ${archive}`);
  const scratch = fsSync.mkdtempSync(`${archive}.x-`);
  try {
    execFileSync(TAR, ['-xf', archive, '-C', scratch, pkg, info]);
    for (const [member, target] of [[pkg, prefix], [info, infoDir]]) {
      const tar = path.join(scratch, `${member}.tar`);
      fsSync.writeFileSync(tar, zlib.zstdDecompressSync(fsSync.readFileSync(path.join(scratch, member))));
      const names = execFileSync(TAR, ['-tf', tar], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split(/\r?\n/).filter(Boolean);
      if (names.some(unsafeMember)) throw new Error(`Unsafe archive member in ${archive}`);
      fsSync.mkdirSync(target, { recursive: true });
      execFileSync(TAR, ['-xf', tar, '-C', target]);
    }
  } finally { fsSync.rmSync(scratch, { recursive: true, force: true }); }
}

// A DLL Windows itself provides: an API set, or a file of System32. The
// universal C runtime is one of them since Windows 10, so conda's copy of it
// (package `ucrt`) is not carried.
const SYSTEM_DLLS = new Set(['advapi32.dll', 'bcrypt.dll', 'comdlg32.dll', 'crypt32.dll', 'dwrite.dll', 'gdi32.dll', 'iphlpapi.dll',
  'kernel32.dll', 'msimg32.dll', 'ole32.dll', 'rpcrt4.dll', 'secur32.dll', 'shell32.dll', 'user32.dll', 'usp10.dll', 'winspool.drv',
  'wldap32.dll', 'ws2_32.dll', 'ucrtbase.dll', 'ntdll.dll', 'shlwapi.dll', 'oleaut32.dll', 'version.dll', 'userenv.dll', 'normaliz.dll',
  'dnsapi.dll', 'winmm.dll', 'imm32.dll', 'setupapi.dll', 'cfgmgr32.dll', 'psapi.dll', 'dbghelp.dll']);
const isSystemLibrary = (name) => /^(api-ms-|ext-ms-)/i.test(name) || SYSTEM_DLLS.has(name.toLowerCase());

// Walks PE imports from the executables. Every dependency must be a system
// DLL or a file of the merged prefix's Library\bin.
function dependencyClosure(bin) {
  const present = new Map(fsSync.readdirSync(bin).map((name) => [name.toLowerCase(), name]));
  const libraries = new Map();
  const queue = EXECUTABLES.map((name) => path.join(bin, name));
  while (queue.length) {
    const file = queue.shift();
    const { machine, imports } = readPe(file);
    if (machine !== PE_MACHINE_X64) throw new Error(`Not an x64 binary: ${file}`);
    for (const dependency of imports) {
      const key = dependency.toLowerCase();
      if (isSystemLibrary(dependency) || libraries.has(key)) continue;
      if (!present.has(key)) throw new Error(`Unresolved dependency ${dependency} in ${file}`);
      libraries.set(key, present.get(key));
      queue.push(path.join(bin, present.get(key)));
    }
  }
  return [...libraries.values()].sort((a, b) => a.localeCompare(b));
}

async function copyTree(source, target) {
  await fs.mkdir(target, { recursive: true });
  for (const entry of await fs.readdir(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name), to = path.join(target, entry.name);
    if (entry.isDirectory()) await copyTree(from, to);
    else if (entry.isFile()) await fs.copyFile(from, to);
    else throw new Error(`Unsupported legal entry: ${from}`);
  }
}

async function inventory(root, dir = root, rows = []) {
  for (const entry of (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name), relative = path.relative(root, full).split(path.sep).join('/');
    if (relative === 'tex64-runtime.json') continue;
    if (entry.isDirectory()) await inventory(root, full, rows);
    else if (entry.isFile()) rows.push([relative, digest(await fs.readFile(full))]);
    else throw new Error(`Unsupported runtime entry: ${relative}`);
  }
  return rows;
}

// The layout every consumer relies on: the three tools, x64, each import a
// system DLL or a file beside them, the fontconfig configuration, and a
// license folder for every pinned package.
function checkLayout(root) {
  const bin = path.join(root, 'bin');
  const present = new Set(fsSync.readdirSync(bin).map((name) => name.toLowerCase()));
  for (const name of fsSync.readdirSync(bin)) {
    const { machine, imports } = readPe(path.join(bin, name));
    if (machine !== PE_MACHINE_X64) throw new Error(`Not an x64 binary: ${name}`);
    const missing = imports.filter((dependency) => !isSystemLibrary(dependency) && !present.has(dependency.toLowerCase()));
    if (missing.length) throw new Error(`${name} needs ${missing.join(', ')}, which the runtime does not carry`);
  }
  for (const name of EXECUTABLES) fsSync.accessSync(path.join(bin, name));
  fsSync.accessSync(path.join(root, 'etc', 'fonts', 'fonts.conf'));
  for (const item of manifest.targets[KEY].packages) {
    fsSync.accessSync(path.join(root, 'legal', `${item.name}-${item.version}-${item.build}`, 'package.json'));
  }
}

// A one-page PDF whose text uses Helvetica without embedding it: drawing it
// needs the font lookup of the bundled Poppler to find a system font.
function unembeddedFontPdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 100] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    null,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  const stream = 'BT /F1 24 Tf 20 40 Td (TeX64 Poppler) Tj ET';
  objects[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  let body = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const at = body.length;
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return at;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map((at) => `${String(at).padStart(10, '0')} 00000 n \n`).join('') +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

// Runs the tools with nothing but the runtime and System32 on PATH: a DLL
// the closure missed, or a font lookup that cannot work on a user's PC,
// fails here and not in the packaged app.
function checkExecution(root) {
  const bin = path.join(root, 'bin');
  const fonts = path.join(root, 'etc', 'fonts');
  const scratch = fsSync.mkdtempSync(path.join(require('node:os').tmpdir(), 'tex64-poppler-'));
  try {
    const env = {
      SystemRoot: systemRoot(), windir: systemRoot(), TEMP: scratch, TMP: scratch,
      LOCALAPPDATA: path.join(scratch, 'local'), USERPROFILE: scratch,
      PATH: [bin, path.join(systemRoot(), 'System32')].join(';'),
      FONTCONFIG_FILE: path.join(fonts, 'fonts.conf'), FONTCONFIG_PATH: fonts,
    };
    for (const name of EXECUTABLES) {
      const run = spawnSync(path.join(bin, name), ['-v'], { env, encoding: 'utf8', timeout: 60000 });
      if (run.status !== 0 || !/poppler/i.test(run.stderr + run.stdout)) {
        throw new Error(`${name} does not start from the bundled runtime alone (status ${run.status}): ${(run.stderr || run.error?.message || '').trim()}`);
      }
    }
    const pdf = path.join(scratch, 'font.pdf');
    fsSync.writeFileSync(pdf, unembeddedFontPdf());
    const svg = path.join(scratch, 'font.svg');
    const run = spawnSync(path.join(bin, 'pdftocairo.exe'), ['-svg', pdf, svg], { env, encoding: 'utf8', timeout: 180000 });
    if (run.status !== 0) throw new Error(`pdftocairo failed on a PDF with an unembedded font: ${run.stderr}`);
    const glyphs = (fsSync.readFileSync(svg, 'utf8').match(/<(?:path|use)\b/g) || []).length;
    if (glyphs < 5) throw new Error('pdftocairo drew no glyphs for an unembedded font');
    const text = spawnSync(path.join(bin, 'pdftotext.exe'), [pdf, '-'], { env, encoding: 'utf8', timeout: 60000 });
    if (text.status !== 0 || !text.stdout.includes('TeX64 Poppler')) throw new Error(`pdftotext failed: ${text.stderr}`);
    const info = spawnSync(path.join(bin, 'pdfinfo.exe'), [pdf], { env, encoding: 'utf8', timeout: 60000 });
    if (info.status !== 0 || !/Pages:\s+1/.test(info.stdout)) throw new Error(`pdfinfo failed: ${info.stderr}`);
    return { glyphs };
  } finally { fsSync.rmSync(scratch, { recursive: true, force: true }); }
}

async function assemble(target, work, out) {
  const prefix = path.join(work, 'prefix');
  const owners = new Map();
  for (const item of target.packages) {
    const file = `${item.name}-${item.version}-${item.build}.conda`;
    const archive = path.join(work, file);
    await fs.writeFile(archive, await download(`${manifest.channel}/${target.subdir}/${file}`, item.sha256));
    const infoDir = path.join(work, 'info', `${item.name}-${item.version}-${item.build}`);
    extractConda(archive, prefix, infoDir);
    await fs.rm(archive);
    const paths = JSON.parse(await fs.readFile(path.join(infoDir, 'info', 'paths.json'), 'utf8')).paths;
    for (const entry of paths) owners.set(entry._path.toLowerCase(), item);
  }
  const bin = path.join(prefix, 'Library', 'bin');
  const used = new Set();
  const own = (name) => {
    const owner = owners.get(`library/bin/${name.toLowerCase()}`);
    if (!owner) throw new Error(`No package owns ${name}`);
    used.add(owner);
  };
  await fs.mkdir(path.join(out, 'bin'), { recursive: true });
  for (const name of [...EXECUTABLES, ...dependencyClosure(bin)]) {
    own(name);
    await fs.copyFile(path.join(bin, name), path.join(out, 'bin', name));
  }
  // fontconfig: TeX64's fonts.conf plus the upstream conf.d rules it includes.
  const confD = path.join(out, 'etc', 'fonts', 'conf.d');
  await fs.mkdir(confD, { recursive: true });
  await fs.copyFile(fontsConf, path.join(out, 'etc', 'fonts', 'fonts.conf'));
  const upstream = path.join(prefix, 'Library', 'etc', 'fonts', 'conf.d');
  for (const name of fsSync.existsSync(upstream) ? (await fs.readdir(upstream)).filter((name) => name.endsWith('.conf')).sort() : []) {
    await fs.copyFile(path.join(upstream, name), path.join(confD, name));
  }
  // Each package's own license files; for (L)GPL packages also the
  // conda-forge recipe (build scripts and patches) that produced the binary.
  const unused = target.packages.filter((item) => !used.has(item));
  if (unused.length) throw new Error(`Manifest lists packages that ship nothing: ${unused.map((item) => item.name).join(', ')}`);
  for (const item of target.packages) {
    const id = `${item.name}-${item.version}-${item.build}`;
    const info = path.join(work, 'info', id, 'info');
    const legal = path.join(out, 'legal', id);
    await fs.mkdir(legal, { recursive: true });
    if (fsSync.existsSync(path.join(info, 'licenses'))) await copyTree(path.join(info, 'licenses'), path.join(legal, 'licenses'));
    if (/GPL/.test(item.license) && fsSync.existsSync(path.join(info, 'recipe'))) await copyTree(path.join(info, 'recipe'), path.join(legal, 'recipe'));
    await fs.writeFile(path.join(legal, 'package.json'), JSON.stringify({ ...item, channel: manifest.channel, subdir: target.subdir }, null, 2) + '\n');
  }
  checkLayout(out);
}

const pinsOf = (target) => target.packages.map(({ name, version, build, sha256 }) => ({ name, version, build, sha256 }));

/** Checks an installed (or packaged) runtime against its marker and layout. */
function verifyRuntime(root) {
  const marker = JSON.parse(fsSync.readFileSync(path.join(root, 'tex64-runtime.json'), 'utf8'));
  if (marker.schema !== 1 || marker.target !== KEY || marker.popplerVersion !== manifest.popplerVersion ||
      JSON.stringify(marker.packages) !== JSON.stringify(pinsOf(manifest.targets[KEY]))) {
    throw new Error(`Packaged Poppler runtime does not match its manifest: ${root}`);
  }
  for (const [relative, sha256] of marker.files) {
    if (digest(fsSync.readFileSync(path.join(root, relative))) !== sha256) throw new Error(`Packaged Poppler file differs from its marker: ${relative}`);
  }
  checkLayout(root);
  return marker;
}

async function fetchTarget() {
  const target = manifest.targets[KEY];
  const out = path.join(destination, KEY);
  try {
    const marker = JSON.parse(await fs.readFile(path.join(out, 'tex64-runtime.json'), 'utf8'));
    if (marker.popplerVersion === manifest.popplerVersion && JSON.stringify(marker.packages) === JSON.stringify(pinsOf(target)) &&
        marker.fontsConfSha256 === digest(await fs.readFile(fontsConf)) &&
        JSON.stringify(marker.files) === JSON.stringify(await inventory(out))) {
      checkLayout(out);
      console.log(`[poppler] ${KEY}: verified existing runtime`);
      return;
    }
    throw new Error(`Existing runtime differs from its manifest: ${out}. Remove this build asset and fetch again.`);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  await fs.mkdir(destination, { recursive: true });
  const work = await fs.mkdtemp(path.join(destination, '.download-'));
  try {
    const assembled = path.join(work, 'runtime');
    await assemble(target, work, assembled);
    if (process.platform === 'win32' && process.arch === 'x64') {
      const { glyphs } = checkExecution(assembled);
      console.log(`[poppler] ${KEY}: tools run from the bundled runtime alone (${glyphs} glyphs of an unembedded font)`);
    } else {
      console.warn(`[poppler] ${KEY}: this host cannot execute ${KEY}; checked structure only`);
    }
    const files = await inventory(assembled);
    await fs.writeFile(path.join(assembled, 'tex64-runtime.json'), JSON.stringify({
      schema: 1, target: KEY, popplerVersion: manifest.popplerVersion, channel: manifest.channel, subdir: target.subdir,
      packages: pinsOf(target), fontsConfSha256: digest(await fs.readFile(fontsConf)), files,
    }, null, 2) + '\n');
    // Refuse to overwrite an existing asset; builds must not race running copies.
    try { await fs.lstat(out); throw new Error(`Runtime already exists: ${out}`); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    await fs.rename(assembled, out);
    const bytes = files.length;
    console.log(`[poppler] ${KEY}: installed verified Poppler ${manifest.popplerVersion} (${bytes} files)`);
  } finally { await fs.rm(work, { recursive: true, force: true }); }
}

// Corresponding source for the (L)GPL libraries and license texts that the
// conda packages do not carry.
async function fetchLegal() {
  const out = path.join(destination, 'legal');
  await fs.mkdir(out, { recursive: true });
  for (const item of manifest.legal.filter((entry) => entry.targets.includes(KEY))) {
    const filename = path.join(out, item.name);
    try { if (digest(await fs.readFile(filename)) === item.sha256) continue; } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const data = await download(item.url, item.sha256);
    const temporary = `${filename}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(temporary, data); await fs.rename(temporary, filename);
  }
  await fs.writeFile(path.join(out, 'manifest.win32.json'), JSON.stringify(manifest, null, 2) + '\n');
}

async function main() {
  await fetchTarget();
  await fetchLegal();
}
if (require.main === module) main().catch((error) => { console.error(error.message); process.exitCode = 1; });
module.exports = { manifest, fetchTarget, fetchLegal, verifyRuntime, checkExecution, dependencyClosure, main };
