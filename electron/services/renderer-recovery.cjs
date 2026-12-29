"use strict";

/**
 * The window's page can end by itself (out of memory, a graphics driver). The
 * window then stays open and blank, and looked like TeX64 had quit in the
 * middle of work. Load the page again; a page that keeps ending is left to
 * `onGivenUp` instead of being reloaded for ever.
 */
const createRendererRecovery = ({
  reload,
  onGivenUp,
  isClosing = () => false,
  now = Date.now,
  limit = 3,
  withinMs = 60_000,
  log = (text) => console.warn(text),
}) => {
  let recent = [];
  return (details) => {
    const reason = details?.reason ?? "unknown";
    if (reason === "clean-exit" || isClosing()) return "ignored";
    log(`[window] page ended (${reason}, exit code ${details?.exitCode ?? "?"})`);
    const at = now();
    recent = recent.filter((time) => at - time < withinMs);
    if (recent.length >= limit) {
      recent = [];
      onGivenUp(reason);
      return "given-up";
    }
    recent.push(at);
    // (not inside the event: Chromium is still taking the old page down)
    setImmediate(() => { if (!isClosing()) reload(); });
    return "reloading";
  };
};

module.exports = { createRendererRecovery };
