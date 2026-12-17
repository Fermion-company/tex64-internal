// A short message under the toolbar control the user just used: what the
// click did, or why it could not. The Issues panel is often closed, so a
// result reported only there reads as "nothing happened".
// The ▾ of explain.ts, turned to point at where it leads.
const HELP_CHEVRON = '<svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="M4.5 2.5 8 6l-3.5 3.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
let current = null;
export const hideEditorNotice = (owner) => {
    if (!current)
        return;
    if (owner !== undefined && current.owner !== owner)
        return;
    if (current.timer !== null)
        window.clearTimeout(current.timer);
    current.element.remove();
    current = null;
};
document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !event.isComposing && current)
        hideEditorNotice();
}, true);
// Returns a dismiss that only removes this notice, not a later one.
export const showEditorNotice = (anchor, message, options = {}) => {
    var _a, _b, _c, _d;
    const tone = (_a = options.tone) !== null && _a !== void 0 ? _a : "info";
    // One note at a time: a passing remark does not push aside another
    // control's error (a failed save still waiting to be read).
    if (current && tone === "info" && current.tone === "error" && current.owner !== ((_b = options.owner) !== null && _b !== void 0 ? _b : null)) {
        return Object.assign(() => { }, { shown: false });
    }
    hideEditorNotice();
    const durationMs = (_c = options.durationMs) !== null && _c !== void 0 ? _c : (tone === "error" || options.action ? 7000 : 4000);
    const element = document.createElement("div");
    const entry = { element, timer: null, owner: (_d = options.owner) !== null && _d !== void 0 ? _d : null, tone };
    const startTimer = () => {
        if (entry.timer !== null)
            window.clearTimeout(entry.timer);
        entry.timer = window.setTimeout(() => {
            if (current === entry)
                hideEditorNotice();
        }, durationMs);
    };
    element.className = `editor-notice is-${tone}`;
    element.setAttribute("role", tone === "error" ? "alert" : "status");
    const text = document.createElement("span");
    text.className = "editor-notice-text";
    text.textContent = message;
    element.appendChild(text);
    if (options.action) {
        const { label, run } = options.action;
        const button = document.createElement("button");
        button.type = "button";
        button.className = "editor-notice-action";
        button.textContent = label;
        button.addEventListener("click", (event) => {
            event.stopPropagation();
            hideEditorNotice();
            run();
        });
        element.appendChild(button);
    }
    if (options.help) {
        const { label, run } = options.help;
        const button = document.createElement("button");
        button.type = "button";
        button.className = "editor-notice-help";
        button.innerHTML = HELP_CHEVRON;
        button.setAttribute("aria-label", label);
        button.title = label;
        button.addEventListener("click", (event) => {
            event.stopPropagation();
            if (current === entry)
                startTimer();
            run();
        });
        element.appendChild(button);
    }
    element.addEventListener("click", () => hideEditorNotice());
    document.body.appendChild(element);
    // Right-align under the anchor; the toolbar sits at the window's top right.
    const rect = anchor === null || anchor === void 0 ? void 0 : anchor.getBoundingClientRect();
    if (rect && rect.width > 0) {
        const width = element.offsetWidth;
        const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
        element.style.left = `${left}px`;
        element.style.top = `${rect.bottom + 6}px`;
    }
    else {
        element.style.right = "16px";
        element.style.top = "52px";
    }
    startTimer();
    current = entry;
    return Object.assign(() => {
        if (current === entry)
            hideEditorNotice();
    }, { shown: true });
};
