import type { AppContext } from "./context.js";

export type ContextMenuItem =
  | { type: "separator" }
  | {
      type: "action";
      label: string;
      shortcut?: string;
      danger?: boolean;
      enabled?: boolean;
      /** One of a choice: the chosen one is marked (the model menu's check). */
      checked?: boolean;
      action: () => void;
    };

export type ContextMenuOpenOptions = {
  /** Opened from the keyboard: focus goes to the checked item, else the first. */
  focus?: boolean;
  /** Where focus returns when the menu closes. */
  returnFocus?: HTMLElement | null;
};

export type ContextMenuApi = {
  open: (x: number, y: number, items: ContextMenuItem[], options?: ContextMenuOpenOptions) => void;
  close: () => void;
  isOpen: () => boolean;
};

export const initContextMenu = (context: AppContext): ContextMenuApi => {
  const { contextMenu, contextMenuPanel } = context.dom;
  let menuOpen = false;
  let returnFocus: HTMLElement | null = null;

  const close = () => {
    if (!contextMenu || !contextMenuPanel) {
      menuOpen = false;
      return;
    }
    const wasOpen = menuOpen;
    menuOpen = false;
    contextMenu.classList.remove("is-open");
    contextMenu.setAttribute("aria-hidden", "true");
    const focusInMenu = contextMenuPanel.contains(document.activeElement);
    contextMenuPanel.innerHTML = "";
    const opener = returnFocus;
    returnFocus = null;
    if (wasOpen && focusInMenu && opener?.isConnected) opener.focus();
  };

  const focusableItems = () => contextMenuPanel
    ? [...contextMenuPanel.querySelectorAll<HTMLButtonElement>(".context-menu-item:not(:disabled)")] : [];

  const open = (x: number, y: number, entries: ContextMenuItem[], options: ContextMenuOpenOptions = {}) => {
    if (!contextMenu || !contextMenuPanel) {
      return;
    }
    returnFocus = options.returnFocus ?? null;
    contextMenuPanel.innerHTML = "";
    contextMenuPanel.setAttribute("role", "menu");
    entries.forEach((item) => {
      if (item.type === "separator") {
        const separator = document.createElement("div");
        separator.className = "context-menu-separator";
        contextMenuPanel.appendChild(separator);
        return;
      }
      const button = document.createElement("button");
      button.type = "button";
      button.className = "context-menu-item";
      if (item.checked === undefined) {
        button.setAttribute("role", "menuitem");
        // Labels come in the UI language; the page's translator would redo some of them.
        button.setAttribute("data-no-i18n", "");
        button.textContent = item.label;
      } else {
        button.setAttribute("role", "menuitemradio");
        button.setAttribute("aria-checked", String(item.checked));
        button.classList.toggle("is-selected", item.checked);
        button.insertAdjacentHTML("beforeend",
          '<svg class="context-menu-check" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.6" aria-hidden="true"><path d="M5 13l4 4L19 7"/></svg>');
        const label = document.createElement("span");
        label.className = "context-menu-label";
        label.setAttribute("data-no-i18n", "");
        label.textContent = item.label;
        button.appendChild(label);
      }
      if (item.shortcut) {
        const shortcut = document.createElement("span");
        shortcut.className = "context-menu-shortcut";
        shortcut.textContent = item.shortcut;
        button.appendChild(shortcut);
      }
      if (item.danger) {
        button.classList.add("is-danger");
      }
      const enabled = item.enabled !== false;
      button.disabled = !enabled;
      if (enabled) {
        button.addEventListener("click", () => {
          item.action();
          close();
        });
      }
      contextMenuPanel.appendChild(button);
    });
    contextMenu.classList.add("is-open");
    contextMenu.setAttribute("aria-hidden", "false");
    menuOpen = true;
    requestAnimationFrame(() => {
      const rect = contextMenuPanel.getBoundingClientRect();
      let left = x;
      let top = y;
      const padding = 8;
      if (left + rect.width > window.innerWidth - padding) {
        left = window.innerWidth - rect.width - padding;
      }
      if (top + rect.height > window.innerHeight - padding) {
        top = window.innerHeight - rect.height - padding;
      }
      if (left < padding) {
        left = padding;
      }
      if (top < padding) {
        top = padding;
      }
      contextMenuPanel.style.left = `${left}px`;
      contextMenuPanel.style.top = `${top}px`;
    });
    if (options.focus) {
      const enabled = focusableItems();
      (enabled.find((button) => button.getAttribute("aria-checked") === "true") ?? enabled[0])?.focus();
    }
  };

  if (contextMenuPanel instanceof HTMLElement) {
    contextMenuPanel.addEventListener("click", (event) => {
      event.stopPropagation();
    });
    // ↑↓ move between the items (Home and End to the ends); Enter or Space
    // presses the focused one, as any button.
    contextMenuPanel.addEventListener("keydown", (event) => {
      if (!menuOpen || !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      const list = focusableItems();
      if (!list.length) return;
      event.preventDefault();
      const at = list.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? list.length - 1
        : event.key === "ArrowDown" ? (at + 1) % list.length : (at <= 0 ? list.length - 1 : at - 1);
      list[next].focus();
    });
    contextMenuPanel.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
  }

  if (contextMenu instanceof HTMLElement) {
    contextMenu.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    contextMenu.addEventListener("click", (event) => {
      if (!menuOpen) {
        return;
      }
      const target = event.target;
      if (contextMenuPanel instanceof HTMLElement && target instanceof Node) {
        if (contextMenuPanel.contains(target)) {
          return;
        }
      }
      close();
    });
  }

  document.addEventListener("click", () => {
    if (menuOpen) {
      close();
    }
  });

  window.addEventListener("blur", () => {
    if (menuOpen) {
      close();
    }
  });

  window.addEventListener(
    "scroll",
    () => {
      if (menuOpen) {
        close();
      }
    },
    true
  );

  window.addEventListener("resize", () => {
    if (menuOpen) {
      close();
    }
  });

  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && menuOpen) {
      event.preventDefault();
      close();
    }
  });

  return { open, close, isOpen: () => menuOpen };
};
