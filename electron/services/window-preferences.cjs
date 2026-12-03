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
// Preferences that are lists of independent entries (JSON arrays and objects):
// a window's change is the entries it added, removed or changed, applied to
// the first window's value as it is then (an environment added in the first
// window meanwhile stays). The other preferences are single values: per key,
// the later change wins.
const ENTRY_PREFERENCE_KEYS = ["tex64.custom-env-registry", "tex64.disabled-env-registry", "tex64.editor.formatSettings"];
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
    // (a list: its change is measured against what this window started from)
    changes.push({ key, value, at: Number.isFinite(at) ? at : now,
      ...(ENTRY_PREFERENCE_KEYS.includes(key) ? { was } : {}) });
  }
  return changes;
};

const parseJson = (text) => {
  if (typeof text !== "string") return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
};
const sameJson = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

// `current` with what changed from `was` to `now`: in an array the entries
// added and removed (an entry is its whole JSON), in an object the members
// changed, added and removed (a list inside merged the same way); undefined
// when the shapes do not allow it (the window's value is taken then).
const mergeEntries = (was, now, current) => {
  if (Array.isArray(was) && Array.isArray(now) && Array.isArray(current)) {
    const key = (entry) => JSON.stringify(entry);
    const removed = new Set(was.map(key).filter((entry) => !now.some((item) => key(item) === entry)));
    const kept = current.filter((entry) => !removed.has(key(entry)));
    for (const entry of now) {
      if (!was.some((item) => key(item) === key(entry)) && !kept.some((item) => key(item) === key(entry))) kept.push(entry);
    }
    return kept;
  }
  if (isObject(was) && isObject(now) && isObject(current)) {
    const merged = { ...current };
    for (const member of new Set([...Object.keys(was), ...Object.keys(now)])) {
      if (sameJson(was[member], now[member])) continue;
      if (!(member in now)) {
        delete merged[member];
        continue;
      }
      const inner = member in was && member in current ? mergeEntries(was[member], now[member], current[member]) : undefined;
      merged[member] = inner === undefined ? now[member] : inner;
    }
    return merged;
  }
  return undefined;
};

/**
 * What the first window applies of the changes other windows left: per key,
 * a change older than the first window's own last change of it is skipped.
 */
const resolvePreferenceChanges = (changes, timesText, values = {}) => {
  const times = parseTimes(timesText);
  const apply = new Map();
  const valueOf = (key) => (apply.has(key) ? apply.get(key) : typeof values?.[key] === "string" ? values[key] : null);
  for (const change of [...changes].sort((a, b) => a.at - b.at)) {
    if (!isPreferenceKey(change?.key) || !Number.isFinite(change.at)) continue;
    const value = typeof change.value === "string" ? change.value : null;
    if (ENTRY_PREFERENCE_KEYS.includes(change.key) && "was" in change) {
      // the entries this window changed, on the value as it is now
      const current = valueOf(change.key);
      const merged = current === null || value === null ? undefined
        : mergeEntries(parseJson(change.was ?? "null"), parseJson(value), parseJson(current));
      apply.set(change.key, merged === undefined ? value : JSON.stringify(merged));
      times[change.key] = Math.max(Number(times[change.key]) || 0, change.at);
      continue;
    }
    if (Number(times[change.key]) > change.at) continue;
    times[change.key] = change.at;
    apply.set(change.key, value);
  }
  return { apply: [...apply], times };
};

// One record per window process, rewritten whole at each close attempt: a
// close that did not go ahead and a preference changed back since leave no
// earlier record behind. Written beside it, then renamed: a reader never sees
// half of it.
const journalName = (() => {
  let name = null;
  return (pid, now) => (name ??= `prefs-${now}-${pid}-${randomUUID()}.json`);
})();
const writePreferenceJournal = (directories, changes, { pid = process.pid, now = Date.now(), name = journalName(pid, now) } = {}) => {
  let failure;
  for (const directory of directories) {
    const file = path.join(directory, name);
    try {
      if (!changes.length) {
        fs.rmSync(file, { force: true });
        continue;
      }
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const temporary = `${file}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify(changes), { mode: 0o600 });
      fs.renameSync(temporary, file);
      return file;
    } catch (error) {
      failure = error;
    }
  }
  if (!changes.length) return null;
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
      // (read twice before giving up: a window may be replacing it right now;
      // one that still cannot be read is left for the next start)
      let parsed;
      for (let attempt = 0; attempt < 2 && parsed === undefined; attempt += 1) {
        try { parsed = JSON.parse(fs.readFileSync(file, "utf8")); } catch { parsed = undefined; }
      }
      if (parsed === undefined) continue;
      if (Array.isArray(parsed)) {
        changes.push(...parsed.filter((change) => isPreferenceKey(change?.key) && Number.isFinite(change?.at) &&
          (change.value === null || typeof change.value === "string") &&
          (!("was" in change) || change.was === null || typeof change.was === "string")));
      }
      try { fs.unlinkSync(file); } catch {}
    }
  }
  return changes;
};

module.exports = {
  PREFERENCE_TIMES_KEY, PREFERENCE_KEYS, PREFERENCE_PREFIXES, ENTRY_PREFERENCE_KEYS, mergeEntries,
  isPreferenceKey, changedPreferences, resolvePreferenceChanges, writePreferenceJournal, takePreferenceJournals,
};
