// Vim key bindings (Settings > General > Editor), off by default. The bindings
// are monaco-vim's; its script is loaded the first time they are switched on.

import { editorSettings } from "./editor-settings/editor-settings-store.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type VimAdapter = { dispose: () => void; state?: { vim?: { insertMode?: boolean } }; editor?: any };
type VimApi = {
  initVimMode: (editor: any, statusNode: HTMLElement) => VimAdapter;
  VimMode: {
    Vim: { defineEx: (name: string, prefix: string, run: (cm: VimAdapter) => void) => void };
    commands: Record<string, (cm: VimAdapter) => void>;
  };
};

const adapters = new WeakMap<object, VimAdapter>();
let loading: Promise<VimApi> | null = null;

const loadVim = (): Promise<VimApi> => {
  loading ??= new Promise<VimApi>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = new URL("vendor/vim.js", window.location.href).toString();
    script.onload = () => {
      const api = (window as unknown as { TeX64Vim?: VimApi }).TeX64Vim;
      if (api) resolve(api);
      else reject(new Error("vim.js did not load"));
    };
    script.onerror = () => reject(new Error("vim.js did not load"));
    document.head.append(script);
  });
  // A failed load is tried again the next time the switch is turned on.
  loading.catch(() => { loading = null; });
  return loading;
};

/** Normal and visual mode: a key is a command, not text for the document. */
export const isVimCommandMode = (editor: object | null | undefined): boolean => {
  const vim = editor ? adapters.get(editor)?.state?.vim : null;
  return Boolean(vim && !vim.insertMode);
};

type VimHooks = {
  save: () => void;
  undo: (editor: any) => void;
  redo: (editor: any) => void;
};

export const attachVimMode = (editor: any, host: HTMLElement, hooks: VimHooks): void => {
  const surface = host.parentElement;
  if (!surface) return;
  let status: HTMLElement | null = null;
  let wanted = false;

  const stop = () => {
    adapters.get(editor)?.dispose();
    adapters.delete(editor);
    status?.remove();
    status = null;
  };

  const apply = async () => {
    wanted = editorSettings.isEnabled("ergo.vim");
    if (!wanted) {
      stop();
      return;
    }
    if (adapters.has(editor)) return;
    let api: VimApi;
    try {
      api = await loadVim();
    } catch (error) {
      console.error("[vim]", error);
      return;
    }
    // switched off again, or attached by an earlier call, while it loaded
    if (!wanted || adapters.has(editor)) return;
    api.VimMode.commands.save = () => hooks.save();
    api.VimMode.commands.undo = (cm) => hooks.undo(cm.editor);
    api.VimMode.commands.redo = (cm) => hooks.redo(cm.editor);
    api.VimMode.Vim.defineEx("write", "w", () => hooks.save());
    status = document.createElement("div");
    status.className = "editor-vim-status";
    status.setAttribute("data-no-i18n", "");
    surface.append(status);
    adapters.set(editor, api.initVimMode(editor, status));
  };

  const unsubscribe = editorSettings.subscribe((change) => {
    if (change.kind === "flag" && change.id === "ergo.vim") void apply();
  });
  editor.onDidDispose?.(() => {
    unsubscribe();
    wanted = false;
    stop();
  });
  void apply();
};
