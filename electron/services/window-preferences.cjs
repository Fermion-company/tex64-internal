"use strict";
// Preferences a second window (File > New Window) changed, kept after it
// closes (tex64-internal #137).
//
// A window opened with File > New Window is another app process with its own
// browser storage, which starts as a copy of the first window's
// (main.cjs launchDetachedInstance) and is deleted when it ends. When it
// closes, the preferences it changed are written to a small file beside its
// storage; the first window takes them the next time it starts, before its
// renderer reads a setting. Only preferences (the Settings panel's choices,
// appearance, language, environments, formula input), never the window's own
// layout or state, and only the keys it changed: copying its whole storage
// back would undo what the first window changed meanwhile. The renderer
// stamps when each preference was last changed in that window
// (web-src/app/preference-times.ts); per key, the later change wins,
// whichever window closed first.

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

// The renderer keeps the same lists (preference-times.ts; a test compares them).
const PREFERENCE_TIMES_KEY = "tex64.preferences.writtenAt.v1";
const PREFERENCE_KEYS = [
  "tex64.compileEngine",
  "tex64.custom-env-registry",
  "tex64.disabled-env-registry",
  "tex64.ui.locale.v1",
  "tex64.math-wysiwyg.autoSuggest",
];
const PREFERENCE_PREFIXES = ["tex64.editor.", "tex64.appearance.", "tex64.math-insert-"];
const JOURNAL_NAME = /^prefs-\d+-\d+-[0-9a-f-]{36}\.json$/;

const isPreferenceKey = (key) => typeof key === "string" &&
  (PREFERENCE_KEYS.includes(key) || PREFERENCE_PREFIXES.some((prefix) => key.startsWith(prefix)));

const parseTimes = (text) => {
  try {
    const times = JSON.parse(text ?? "{}");
    return times && typeof times === "object" && !Array.isArray(times) ? times : {};
  } catch {
    return {};
  }
};

/**
 * The preferences a window changed: those whose value now differs from the
 * copy it started with (`seed`, [key, value] pairs), each with when it was
 * changed there. A window that started without a copy reports only what it
 * changed itself (stamped at or after `startedAt`).
 */
const changedPreferences = ({ seed = null, entries = [], startedAt = 0, now = Date.now() }) => {
  const before = new Map(Array.isArray(seed) ? seed : []);
  const after = new Map(entries);
  const times = parseTimes(after.get(PREFERENCE_TIMES_KEY));
  const changes = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    if (!isPreferenceKey(key)) continue;
    const value = after.has(key) ? String(after.get(key)) : null;
    const was = before.has(key) ? String(before.get(key)) : null;
    if (value === was) continue;
    const at = Number(times[key]);
    if (!Array.isArray(seed) && !(at >= startedAt)) continue;
    changes.push({ key, value, at: Number.isFinite(at) ? at : now });
  }
  return changes;
};

/**
 * What the first window applies of the changes other windows left: per key,
 * a change older than the first window's own last change of it is skipped.
 */
const resolvePreferenceChanges = (changes, timesText) => {
  const times = parseTimes(timesText);
  const apply = new Map();
  for (const change of [...changes].sort((a, b) => a.at - b.at)) {
    if (!isPreferenceKey(change?.key) || !Number.isFinite(change.at)) continue;
    if (Number(times[change.key]) > change.at) continue;
    times[change.key] = change.at;
    apply.set(change.key, typeof change.value === "string" ? change.value : null);
  }
  return { apply: [...apply], times };
};

const writePreferenceJournal = (directories, changes, { pid = process.pid, now = Date.now() } = {}) => {
  if (!changes.length) return null;
  const name = `prefs-${now}-${pid}-${randomUUID()}.json`;
  let failure;
  for (const directory of directories) {
    const file = path.join(directory, name);
    try {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, JSON.stringify(changes), { mode: 0o600, flag: "wx" });
      return file;
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
};

// Every change the other windows left, once: the files are removed as read.
const takePreferenceJournals = (directories) => {
  const changes = [];
  for (const directory of directories) {
    let names = [];
    try {
      names = fs.readdirSync(directory).filter((name) => JOURNAL_NAME.test(name)).sort();
    } catch {
      continue;
    }
    for (const name of names) {
      const file = path.join(directory, name);
      try {
        const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
        if (Array.isArray(parsed)) {
          changes.push(...parsed.filter((change) => isPreferenceKey(change?.key) && Number.isFinite(change?.at) &&
            (change.value === null || typeof change.value === "string")));
        }
      } catch {
        // unreadable: dropped with the file
      }
      try { fs.unlinkSync(file); } catch {}
    }
  }
  return changes;
};

module.exports = {
  PREFERENCE_TIMES_KEY, PREFERENCE_KEYS, PREFERENCE_PREFIXES,
  isPreferenceKey, changedPreferences, resolvePreferenceChanges, writePreferenceJournal, takePreferenceJournals,
};
