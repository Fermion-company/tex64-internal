'use strict';
const fs = require('node:fs');
const path = require('node:path');

// Poppler (pdftocairo / pdftotext / pdfinfo) bundled for the TDOM engine on
// Windows by scripts/fetch-poppler-runtime-win.cjs, from the same pinned
// conda-forge origin as the macOS runtime. Resolution only reads files; it
// never runs the tools. In packaged builds the tree is in app.asar.unpacked.
const EXECUTABLES = ['pdftocairo.exe', 'pdftotext.exe', 'pdfinfo.exe'];
const KEY = 'win32-x64';
const resolved = new Map();

function candidateRoots(resourcesPath) {
  const roots = resourcesPath ? [
    path.join(resourcesPath, 'app.asar.unpacked', 'Resources', 'poppler', KEY),
    path.join(resourcesPath, 'app', 'Resources', 'poppler', KEY),
  ] : [];
  // Development: the checkout's Resources/poppler. Never from inside an asar.
  if (!__dirname.includes(`${path.sep}app.asar${path.sep}`)) roots.push(path.resolve(__dirname, '..', '..', 'Resources', 'poppler', KEY));
  return roots;
}

function getWindowsPopplerRuntime({ resourcesPath = process.resourcesPath, platform = process.platform, arch = process.arch } = {}) {
  // TeX Live's Windows binaries are x64, and so is the bundled Poppler.
  if (platform !== 'win32' || arch !== 'x64') return null;
  const cacheKey = resourcesPath || '';
  if (resolved.has(cacheKey)) return resolved.get(cacheKey);
  for (const root of candidateRoots(resourcesPath)) {
    try {
      const marker = JSON.parse(fs.readFileSync(path.join(root, 'tex64-runtime.json'), 'utf8'));
      if (marker.schema !== 1 || marker.target !== KEY) continue;
      const binDir = path.join(root, 'bin');
      for (const name of EXECUTABLES) fs.accessSync(path.join(binDir, name), fs.constants.R_OK);
      const fontsDir = path.join(root, 'etc', 'fonts');
      fs.accessSync(path.join(fontsDir, 'fonts.conf'), fs.constants.R_OK);
      const runtime = {
        root, binDir, version: marker.popplerVersion,
        // fontconfig's compiled-in configuration path is the conda build
        // prefix; the bundled fonts.conf names the Windows font folders.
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

module.exports = { getWindowsPopplerRuntime, WINDOWS_POPPLER_EXECUTABLES: EXECUTABLES };
