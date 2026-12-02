'use strict';
const fs = require('node:fs');
const path = require('node:path');

// Poppler (pdftocairo / pdftotext / pdfinfo) bundled for the TDOM engine by
// scripts/fetch-poppler-runtime.cjs, as Resources/poppler/<platform>-<arch>.
// Resolution only reads files; it never runs the tools. In packaged builds the
// tree MUST be in app.asar.unpacked (scripts/verify-poppler-runtime.cjs fails
// the build otherwise).
const EXECUTABLES = ['pdftocairo', 'pdftotext', 'pdfinfo'];
// The runtimes the release builds carry. TeX Live's Windows binaries are x64,
// and so is the Windows runtime.
const TARGETS = new Set(['darwin-arm64', 'darwin-x64', 'win32-x64']);
const resolved = new Map();

function candidateRoots(resourcesPath, key) {
  const roots = resourcesPath ? [
    path.join(resourcesPath, 'app.asar.unpacked', 'Resources', 'poppler', key),
    path.join(resourcesPath, 'app', 'Resources', 'poppler', key),
  ] : [];
  // Development: the checkout's Resources/poppler. Never from inside an asar.
  if (!__dirname.includes(`${path.sep}app.asar${path.sep}`)) roots.push(path.resolve(__dirname, '..', '..', 'Resources', 'poppler', key));
  return roots;
}

function getPopplerRuntime({ resourcesPath = process.resourcesPath, platform = process.platform, arch = process.arch } = {}) {
  const key = `${platform}-${arch}`;
  if (!TARGETS.has(key)) return null;
  const cacheKey = `${resourcesPath || ''}\0${key}`;
  if (resolved.has(cacheKey)) return resolved.get(cacheKey);
  const windows = platform === 'win32';
  for (const root of candidateRoots(resourcesPath, key)) {
    try {
      const marker = JSON.parse(fs.readFileSync(path.join(root, 'tex64-runtime.json'), 'utf8'));
      if (marker.schema !== 1 || marker.target !== key) continue;
      const binDir = path.join(root, 'bin');
      for (const name of EXECUTABLES) {
        fs.accessSync(path.join(binDir, windows ? `${name}.exe` : name), windows ? fs.constants.R_OK : fs.constants.X_OK);
      }
      const fontsDir = path.join(root, 'etc', 'fonts');
      fs.accessSync(path.join(fontsDir, 'fonts.conf'), fs.constants.R_OK);
      const runtime = {
        root, binDir, version: marker.popplerVersion,
        // fontconfig's compiled-in configuration path is the conda build prefix,
        // which does not exist on users' computers; the bundled fonts.conf
        // lists the system's font folders and a per-user cache directory.
        env: { FONTCONFIG_FILE: path.join(fontsDir, 'fonts.conf'), FONTCONFIG_PATH: fontsDir },
      };
      resolved.set(cacheKey, runtime);
      return runtime;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code) && !(error instanceof SyntaxError)) throw error;
    }
  }
  return null;
}

module.exports = { getPopplerRuntime, POPPLER_EXECUTABLES: EXECUTABLES };
