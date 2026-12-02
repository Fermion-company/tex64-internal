"use strict";

// electron-builder afterPack: runs before code signing for every platform.
const verifyPackagedShim = require("./verify-tdom-shim.cjs");
const verifyPackagedPoppler = require("./verify-poppler-runtime.cjs");

module.exports = async (context) => {
  verifyPackagedShim(context);
  await verifyPackagedPoppler(context);
};
