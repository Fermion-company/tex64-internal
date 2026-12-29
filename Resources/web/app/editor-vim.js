// Vim key bindings (Settings > General > Editor), off by default. The bindings
// are monaco-vim's; its script is loaded the first time they are switched on.
import { editorSettings } from "./editor-settings/editor-settings-store.js";
const adapters = new WeakMap();
let loading = null;
const loadVim = () => {
    loading !== null && loading !== void 0 ? loading : (loading = new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = new URL("vendor/vim.js", window.location.href).toString();
        script.onload = () => {
            const api = window.TeX64Vim;
            if (api)
                resolve(api);
            else
                reject(new Error("vim.js did not load"));
        };
        script.onerror = () => reject(new Error("vim.js did not load"));
        document.head.append(script);
    }));
    // A failed load is tried again the next time the switch is turned on.
    loading.catch(() => { loading = null; });
    return loading;
};
/** Normal and visual mode: a key is a command, not text for the document. */
export const isVimCommandMode = (editor) => {
    var _a, _b;
    const vim = editor ? (_b = (_a = adapters.get(editor)) === null || _a === void 0 ? void 0 : _a.state) === null || _b === void 0 ? void 0 : _b.vim : null;
    return Boolean(vim && !vim.insertMode);
};
export const attachVimMode = (editor, host, hooks) => {
    var _a;
    const surface = host.parentElement;
    if (!surface)
        return;
    let status = null;
    let wanted = false;
    const stop = () => {
        var _a;
        (_a = adapters.get(editor)) === null || _a === void 0 ? void 0 : _a.dispose();
        adapters.delete(editor);
        status === null || status === void 0 ? void 0 : status.remove();
        status = null;
    };
    const apply = async () => {
        wanted = editorSettings.isEnabled("ergo.vim");
        if (!wanted) {
            stop();
            return;
        }
        if (adapters.has(editor))
            return;
        let api;
        try {
            api = await loadVim();
        }
        catch (error) {
            console.error("[vim]", error);
            return;
        }
        // switched off again, or attached by an earlier call, while it loaded
        if (!wanted || adapters.has(editor))
            return;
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
        if (change.kind === "flag" && change.id === "ergo.vim")
            void apply();
    });
    (_a = editor.onDidDispose) === null || _a === void 0 ? void 0 : _a.call(editor, () => {
        unsubscribe();
        wanted = false;
        stop();
    });
    void apply();
};
