// When each preference was last changed in this window (tex64-internal #137).
// A second window's changed preferences are written back when it closes, and
// per key the later change wins (electron/services/window-preferences.cjs,
// which keeps the same lists; a test compares them). Only a write that changes
// a preference's value is stamped: a module storing the value it read back
// leaves the time as it was.
export const PREFERENCE_TIMES_KEY = "tex64.preferences.writtenAt.v1";
export const PREFERENCE_KEYS = [
    "tex64.compileEngine",
    "tex64.custom-env-registry",
    "tex64.disabled-env-registry",
    "tex64.ui.locale.v1",
    "tex64.math-wysiwyg.autoSuggest",
];
export const PREFERENCE_PREFIXES = ["tex64.editor.", "tex64.appearance.", "tex64.math-insert-"];
export const isPreferenceKey = (key) => PREFERENCE_KEYS.includes(key) || PREFERENCE_PREFIXES.some((prefix) => key.startsWith(prefix));
const INSTALLED = Symbol.for("tex64.preferenceTimes");
export const installPreferenceTimes = (storage, now = () => Date.now()) => {
    if (!storage)
        return;
    const proto = Object.getPrototypeOf(storage);
    if (!proto || proto[INSTALLED])
        return;
    const { getItem, setItem, removeItem } = proto;
    const stamp = (key) => {
        var _a;
        let times = {};
        try {
            const parsed = JSON.parse((_a = getItem.call(storage, PREFERENCE_TIMES_KEY)) !== null && _a !== void 0 ? _a : "{}");
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
                times = parsed;
        }
        catch {
            // a damaged record starts again
        }
        times[key] = now();
        try {
            setItem.call(storage, PREFERENCE_TIMES_KEY, JSON.stringify(times));
        }
        catch {
            // storage full: the change itself is kept; only its time is not
        }
    };
    proto.setItem = function (key, value) {
        const name = String(key);
        const changed = this === storage && isPreferenceKey(name) && getItem.call(this, name) !== String(value);
        setItem.call(this, key, value);
        if (changed)
            stamp(name);
    };
    proto.removeItem = function (key) {
        const name = String(key);
        const changed = this === storage && isPreferenceKey(name) && getItem.call(this, name) !== null;
        removeItem.call(this, key);
        if (changed)
            stamp(name);
    };
    proto[INSTALLED] = true;
};
installPreferenceTimes(typeof localStorage !== "undefined" ? localStorage : null);
