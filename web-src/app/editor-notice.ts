// A short message under the toolbar control the user just used: what the
// click did, or why it could not. The Issues panel is often closed, so a
// result reported only there reads as "nothing happened".

export type EditorNoticeTone = "info" | "error";

export type EditorNoticeOptions = {
  tone?: EditorNoticeTone;
  // Who posted it: hideEditorNotice(owner) leaves other owners' notes alone.
  owner?: string;
  action?: { label: string; run: () => void };
  // A small ▸ at the end that opens the help on this (in the browser); its
  // label is the button's accessible name and tooltip. The notice stays, and
  // its time starts again, so the action can be taken after reading the help.
  help?: { label: string; run: () => void };
  durationMs?: number;
};

// The ▾ of explain.ts, turned to point at where it leads.
const HELP_CHEVRON = '<svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="M4.5 2.5 8 6l-3.5 3.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';

// A dismiss for one notice; `shown` is false when it was not put up at all.
export type EditorNoticeDismiss = (() => void) & { shown: boolean };

let current: {
  element: HTMLElement;
  timer: number | null;
  owner: string | null;
  tone: EditorNoticeTone;
} | null = null;

export const hideEditorNotice = (owner?: string) => {
  if (!current) return;
  if (owner !== undefined && current.owner !== owner) return;
  if (current.timer !== null) window.clearTimeout(current.timer);
  current.element.remove();
  current = null;
};

document.addEventListener(
  "keydown",
  (event) => {
    if (event.key === "Escape" && !event.isComposing && current) hideEditorNotice();
  },
  true,
);

// Returns a dismiss that only removes this notice, not a later one.
export const showEditorNotice = (
  anchor: HTMLElement | null,
  message: string,
  options: EditorNoticeOptions = {},
): EditorNoticeDismiss => {
  const tone = options.tone ?? "info";
  // One note at a time: a passing remark does not push aside another
  // control's error (a failed save still waiting to be read).
  if (current && tone === "info" && current.tone === "error" && current.owner !== (options.owner ?? null)) {
    return Object.assign(() => {}, { shown: false });
  }
  hideEditorNotice();
  const durationMs = options.durationMs ?? (tone === "error" || options.action ? 7000 : 4000);
  const element = document.createElement("div");
  const entry = { element, timer: null as number | null, owner: options.owner ?? null, tone };
  const startTimer = () => {
    if (entry.timer !== null) window.clearTimeout(entry.timer);
    entry.timer = window.setTimeout(() => {
      if (current === entry) hideEditorNotice();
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
      if (current === entry) startTimer();
      run();
    });
    element.appendChild(button);
  }
  element.addEventListener("click", () => hideEditorNotice());
  document.body.appendChild(element);
  // Right-align under the anchor; the toolbar sits at the window's top right.
  const rect = anchor?.getBoundingClientRect();
  if (rect && rect.width > 0) {
    const width = element.offsetWidth;
    const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
    element.style.left = `${left}px`;
    element.style.top = `${rect.bottom + 6}px`;
  } else {
    element.style.right = "16px";
    element.style.top = "52px";
  }
  startTimer();
  current = entry;
  return Object.assign(() => {
    if (current === entry) hideEditorNotice();
  }, { shown: true });
};
