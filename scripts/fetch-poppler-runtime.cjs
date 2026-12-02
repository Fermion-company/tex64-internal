#!/usr/bin/env node
'use strict';
// Build-time only: assembles the Poppler tools the TDOM engine runs
// (pdftocairo, pdftotext, pdfinfo) from pinned conda-forge packages into
// Resources/poppler/<darwin-arm64|darwin-x64>/. Only the dylibs reachable from
// those three executables are kept, unmodified, so their upstream signatures
// and @rpath/@loader_path layout stay as built. Never uses system or Homebrew
// Poppler.
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { execFileSync } = require('node:child_process');
const manifest = require('./poppler-runtime-manifest.json');
const { inventory } = require('./fetch-git-runtime.cjs');
const { EXECUTABLES, readMachO, isMachO, isSystemLibrary, checkLayout, canExecute, checkExecution } = require('./poppler-runtime-check.cjs');

const destination = path.join(__dirname, '..', 'Resources', 'poppler');
const fontsConf = path.join(__dirname, 'poppler-fonts.conf');
const TARGET_KEYS = { arm64: 'darwin-arm64', x64: 'darwin-x64' };
const digest = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

async function download(url, expected) {
  if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error(`Missing pinned SHA-256: ${url}`);
  const response = await fetch(url, { signal: AbortSignal.timeout(300000) });
  if (!response.ok) throw new Error(`Download failed: ${response.status} ${url}`);
  const data = Buffer.from(await response.arrayBuffer());
  if (digest(data) !== expected) throw new Error(`SHA-256 mismatch: ${url}`);
  return data;
}

const unsafeMember = (name) => path.posix.isAbsolute(name) || name.split('/').includes('..');

// A .conda file is a zip holding info-*.tar.zst and pkg-*.tar.zst; macOS ships
// unzip and tar, and Node's zlib reads zstd, so no conda tooling is needed.
function extractConda(archive, prefix, infoDir) {
  if (typeof zlib.zstdDecompressSync !== 'function') throw new Error('Node with zlib zstd support (>= 22.15) is required');
  const members = execFileSync('/usr/bin/unzip', ['-Z1', archive], { encoding: 'utf8' }).split('\n').filter(Boolean);
  const pkg = members.find((name) => /^pkg-.+\.tar\.zst$/.test(name));
  const info = members.find((name) => /^info-.+\.tar\.zst$/.test(name));
  if (!pkg || !info || members.some(unsafeMember)) throw new Error(`Unexpected .conda layout: ${archive}`);
  const scratch = fsSync.mkdtempSync(`${archive}.x-`);
  try {
    execFileSync('/usr/bin/unzip', ['-q', archive, pkg, info, '-d', scratch]);
    for (const [member, target] of [[pkg, prefix], [info, infoDir]]) {
      const tar = path.join(scratch, `${member}.tar`);
      fsSync.writeFileSync(tar, zlib.zstdDecompressSync(fsSync.readFileSync(path.join(scratch, member))));
      const names = execFileSync('/usr/bin/tar', ['-tf', tar], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n').filter(Boolean);
      if (names.some(unsafeMember)) throw new Error(`Unsafe archive member in ${archive}`);
      fsSync.mkdirSync(target, { recursive: true });
      execFileSync('/usr/bin/tar', ['-xf', tar, '-C', target]);
    }
  } finally { fsSync.rmSync(scratch, { recursive: true, force: true }); }
}

// Resolves a path inside the merged conda prefix, refusing symlinks that leave it.
function insidePrefix(prefix, file) {
  const real = fsSync.realpathSync(file);
  const root = fsSync.realpathSync(prefix);
  if (!real.startsWith(root + path.sep)) throw new Error(`Path escapes the conda prefix: ${file}`);
  return real;
}

// Walks LC_LOAD_DYLIB-style dependencies from the executables. Every
// non-system dependency must be an @rpath / @loader_path name found in lib/.
function dependencyClosure(prefix) {
  const libraries = new Map();
  const queue = EXECUTABLES.map((name) => path.join(prefix, 'bin', name));
  while (queue.length) {
    const file = queue.shift();
    for (const dependency of readMachO(file).dependencies) {
      if (isSystemLibrary(dependency)) continue;
      const match = /^@(?:rpath|loader_path)\/(?:\.\.\/lib\/)?([^/]+)$/.exec(dependency);
      if (!match) throw new Error(`Unsupported dependency ${dependency} in ${file}`);
      if (libraries.has(match[1])) continue;
      const candidate = path.join(prefix, 'lib', match[1]);
      if (!fsSync.existsSync(candidate)) throw new Error(`Unresolved dependency ${dependency} in ${file}`);
      const real = insidePrefix(prefix, candidate);
      libraries.set(match[1], real);
      queue.push(real);
    }
  }
  return libraries;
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

async function assemble(key, target, work, out) {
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
    for (const entry of paths) owners.set(entry._path, item);
  }
  const libraries = dependencyClosure(prefix);
  const used = new Set();
  const own = (file) => {
    const owner = owners.get(path.relative(fsSync.realpathSync(prefix), file).split(path.sep).join('/'));
    if (!owner) throw new Error(`No package owns ${file}`);
    used.add(owner);
  };
  await fs.mkdir(path.join(out, 'bin'), { recursive: true });
  for (const name of EXECUTABLES) {
    const source = insidePrefix(prefix, path.join(prefix, 'bin', name));
    own(source);
    await fs.copyFile(source, path.join(out, 'bin', name));
    await fs.chmod(path.join(out, 'bin', name), 0o755);
  }
  await fs.mkdir(path.join(out, 'lib'));
  for (const [name, source] of [...libraries].sort(([a], [b]) => a.localeCompare(b))) {
    if (!isMachO(source)) throw new Error(`Not a Mach-O library: ${source}`);
    own(source);
    // Copied under its install name, as a regular file: no symlinks in the bundle.
    await fs.copyFile(source, path.join(out, 'lib', name));
    await fs.chmod(path.join(out, 'lib', name), 0o755);
  }
  // fontconfig: TeX64's fonts.conf plus the upstream conf.d rules it includes.
  const confD = path.join(out, 'etc', 'fonts', 'conf.d');
  await fs.mkdir(confD, { recursive: true });
  await fs.copyFile(fontsConf, path.join(out, 'etc', 'fonts', 'fonts.conf'));
  for (const name of (await fs.readdir(path.join(prefix, 'etc', 'fonts', 'conf.d'))).filter((name) => name.endsWith('.conf')).sort()) {
    await fs.copyFile(insidePrefix(prefix, path.join(prefix, 'etc', 'fonts', 'conf.d', name)), path.join(confD, name));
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
    if (/GPL/.test(item.license)) await copyTree(path.join(info, 'recipe'), path.join(legal, 'recipe'));
    await fs.writeFile(path.join(legal, 'package.json'), JSON.stringify({ ...item, channel: manifest.channel, subdir: target.subdir }, null, 2) + '\n');
  }
  checkLayout(out, key);
}

async function fetchTarget(key) {
  const target = manifest.targets[key];
  if (!target) throw new Error(`Unsupported Poppler runtime: ${key}`);
  const out = path.join(destination, key);
  const pins = target.packages.map(({ name, version, build, sha256 }) => ({ name, version, build, sha256 }));
  try {
    const marker = JSON.parse(await fs.readFile(path.join(out, 'tex64-runtime.json'), 'utf8'));
    if (marker.popplerVersion === manifest.popplerVersion && JSON.stringify(marker.packages) === JSON.stringify(pins) &&
        marker.fontsConfSha256 === digest(await fs.readFile(fontsConf)) &&
        JSON.stringify(marker.files) === JSON.stringify(await inventory(out))) {
      checkLayout(out, key);
      console.log(`[poppler] ${key}: verified existing runtime`);
      return;
    }
    throw new Error(`Existing runtime differs from its manifest: ${out}. Remove this build asset and fetch again.`);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  await fs.mkdir(destination, { recursive: true });
  const work = await fs.mkdtemp(path.join(destination, '.download-'));
  try {
    const assembled = path.join(work, 'runtime');
    await assemble(key, target, work, assembled);
    if (canExecute(key)) {
      const { glyphs } = checkExecution(assembled, key);
      console.log(`[poppler] ${key}: tools run without Homebrew (${glyphs} substituted glyphs)`);
    } else {
      console.warn(`[poppler] ${key}: this host cannot execute ${key}; checked structure only`);
    }
    const files = await inventory(assembled);
    await fs.writeFile(path.join(assembled, 'tex64-runtime.json'), JSON.stringify({
      schema: 1, target: key, popplerVersion: manifest.popplerVersion, channel: manifest.channel, subdir: target.subdir,
      packages: pins, fontsConfSha256: digest(await fs.readFile(fontsConf)), files,
    }, null, 2) + '\n');
    // Refuse to overwrite an existing asset; builds must not race running copies.
    try { await fs.lstat(out); throw new Error(`Runtime already exists: ${out}`); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    await fs.rename(assembled, out);
    console.log(`[poppler] ${key}: installed verified Poppler ${manifest.popplerVersion}`);
  } finally { await fs.rm(work, { recursive: true, force: true }); }
}

// Corresponding source for the (L)GPL libraries and license texts that the
// conda packages do not carry. Only what the fetched targets need.
async function fetchLegal(keys) {
  const out = path.join(destination, 'legal');
  await fs.mkdir(out, { recursive: true });
  for (const item of manifest.legal.filter((entry) => entry.targets.some((key) => keys.includes(key)))) {
    const filename = path.join(out, item.name);
    try { if (digest(await fs.readFile(filename)) === item.sha256) continue; } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const data = await download(item.url, item.sha256);
    const temporary = `${filename}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(temporary, data); await fs.rename(temporary, filename);
  }
  await fs.writeFile(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
}

function targetKeys(args) {
  if (args.includes('--mac')) return Object.values(TARGET_KEYS);
  const index = args.indexOf('--arch');
  const arch = index >= 0 ? args[index + 1] : os.arch();
  if (!TARGET_KEYS[arch]) throw new Error(`Unsupported Poppler architecture: ${arch}`);
  return [TARGET_KEYS[arch]];
}

async function main(args = process.argv.slice(2)) {
  const keys = targetKeys(args);
  for (const key of keys) await fetchTarget(key);
  await fetchLegal(keys);
}
if (require.main === module) main().catch((error) => { console.error(error.message); process.exitCode = 1; });
module.exports = { manifest, fetchTarget, fetchLegal, main };
