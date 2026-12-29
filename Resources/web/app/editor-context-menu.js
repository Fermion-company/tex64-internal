// The editor's right-click menu: about ten items in at most four groups, all
// in the UI language, with Bold / Italic / Emphasize / Monospace under one
// "Text Style ▸". Monaco still builds, draws and drives the menu; this only
// reshapes its list just before it opens (the context-menu contribution's
// _getMenuActions). What is left out (Peek, Go to Symbol, Change All
// Occurrences, Command Palette and any other Monaco item) keeps its shortcut
// and its place in the command palette (F1). If Monaco's internals ever differ,
// the stock menu shows unchanged.
import { aiText } from "./ai-i18n.js";
import { uiText } from "./i18n.js";
const SEPARATOR_ID = "vs.actions.separator";
// Actions added with editor.addAction carry the editor's id in front of their own.
const EDITOR_ACTION_PREFIX = /^vs\.editor\.ICodeEditor:\d+:/;
// Every item that stays, named each time the menu opens: the UI language can
// change while the editor is up, and an action keeps the label it was added
// with. An id ending in "." stands for one item per editor group.
const LABELS = {
    "editor.action.revealDefinition": () => uiText("Go to Definition", "定義へ移動"),
    "editor.action.goToReferences": () => uiText("Go to References", "参照を検索"),
    "editor.action.rename": () => uiText("Rename Symbol", "名前を変更"),
    "editor.action.formatDocument": () => uiText("Format Document", "ドキュメントを整形"),
    "editor.action.formatSelection": () => uiText("Format Selection", "選択範囲を整形"),
    "editor.action.clipboardCutAction": () => uiText("Cut", "切り取り"),
    "editor.action.clipboardCopyAction": () => uiText("Copy", "コピー"),
    "editor.action.clipboardPasteAction": () => uiText("Paste", "貼り付け"),
    "tex64.wrap.textbf": () => uiText("Bold", "太字"),
    "tex64.wrap.textit": () => uiText("Italic", "斜体"),
    "tex64.wrap.emph": () => uiText("Emphasize", "強調"),
    "tex64.wrap.texttt": () => uiText("Monospace", "等幅"),
    "tex64.zotero.insert": () => uiText("Insert citation…", "引用を挿入…"),
    "tex64.snippets": () => uiText("Snippets…", "スニペット…"),
    "tex64.comments.add.": () => uiText("Add comment", "コメントを追加"),
    "tex64.comments.edit.": () => uiText("Edit comment", "コメントを編集"),
    "tex64.comments.reply.": () => uiText("Reply to comment", "コメントに返信"),
    "tex64.comments.resolve.": () => uiText("Resolve comment", "コメントを解決"),
    "tex64.comments.reopen.": () => uiText("Reopen comment", "コメントを再開"),
    "tex64.comments.delete.": () => uiText("Delete comment", "コメントを削除"),
    "tex64.spell.addWordToDictionary": () => uiText("Add to dictionary", "辞書に追加"),
    "tex64.ai-edit-selection": () => aiText("ask_axiom"),
    "tex64.voice-edit": () => uiText("Ask Axiom by voice", "Axiomに声で聞く"),
    "tex64.pro-canvas-edit": () => uiText("Edit in canvas", "キャンバスで編集"),
};
const labelOf = (id) => { var _a, _b; return (_b = ((_a = LABELS[id]) !== null && _a !== void 0 ? _a : LABELS[id.replace(/[^.]+$/, "")])) === null || _b === void 0 ? void 0 : _b(); };
const TEXT_STYLE = "text-style";
const TEXT_STYLE_ITEMS = ["tex64.wrap.textbf", "tex64.wrap.textit", "tex64.wrap.emph", "tex64.wrap.texttt"];
// Top to bottom, a rule between groups. An id ending in "." takes every item
// that starts with it (the comment actions are numbered per editor group).
const GROUPS = [
    ["editor.action.revealDefinition", "editor.action.goToReferences", "editor.action.rename", "editor.action.formatDocument", "editor.action.formatSelection"],
    ["editor.action.clipboardCutAction", "editor.action.clipboardCopyAction", "editor.action.clipboardPasteAction"],
    [TEXT_STYLE, "tex64.zotero.insert", "tex64.snippets", "tex64.comments.", "tex64.spell.addWordToDictionary"],
    ["tex64.ai-edit-selection", "tex64.voice-edit", "tex64.pro-canvas-edit"],
];
// The group that takes any other TeX64 item, so none of the app's own is lost.
const APP_GROUP = 2;
// Monaco keeps its submenu class to itself. Every submenu entry the menu
// service hands out is built on it, so one is asked for with every condition
// taken as true (the Peek submenu then always has entries) and the class is
// read from its prototype. Found once; null means the styles stay a flat group.
let submenuClass;
const findSubmenuClass = (controller, model, menuId) => {
    var _a, _b, _c;
    if (submenuClass !== undefined)
        return submenuClass;
    submenuClass = null;
    try {
        const real = controller._contextKeyService;
        const getMenuActions = (_a = controller._menuService) === null || _a === void 0 ? void 0 : _a.getMenuActions;
        if (!real || typeof getMenuActions !== "function")
            return null;
        const everything = new Proxy(real, {
            get: (target, property) => {
                if (property === "contextMatchesRules")
                    return () => true;
                const value = Reflect.get(target, property, target);
                return typeof value === "function" ? value.bind(target) : value;
            },
        });
        const groups = (_b = getMenuActions.call(controller._menuService, menuId, everything, { arg: model === null || model === void 0 ? void 0 : model.uri })) !== null && _b !== void 0 ? _b : [];
        for (const [, actions] of groups) {
            for (const action of actions) {
                const base = ((_c = action.item) === null || _c === void 0 ? void 0 : _c.submenu) ? Object.getPrototypeOf(action.constructor) : null;
                if (typeof base === "function" && base !== Function.prototype) {
                    submenuClass = base;
                    return submenuClass;
                }
            }
        }
    }
    catch {
        // The stock list still shows; the styles are a flat group.
    }
    return submenuClass;
};
export const installEditorContextMenu = (editor, options = {}) => {
    var _a;
    const controller = (_a = editor === null || editor === void 0 ? void 0 : editor.getContribution) === null || _a === void 0 ? void 0 : _a.call(editor, "editor.contrib.contextmenu");
    const original = controller === null || controller === void 0 ? void 0 : controller._getMenuActions;
    if (!controller || typeof original !== "function")
        return;
    const reshape = (model, menuId, actions) => {
        var _a;
        const separator = actions.find((action) => action.id === SEPARATOR_ID);
        const byId = new Map();
        for (const action of actions) {
            // Separators are redrawn below; Monaco's own submenus (Peek) are left out.
            if (action.id === SEPARATOR_ID || Array.isArray(action.actions))
                continue;
            const id = action.id.replace(EDITOR_ACTION_PREFIX, "");
            if (((_a = options.applies) === null || _a === void 0 ? void 0 : _a[id]) && !options.applies[id]())
                continue;
            byId.set(id, action);
        }
        const used = new Set();
        const take = (key) => {
            const ids = key.endsWith(".") ? [...byId.keys()].filter((id) => id.startsWith(key)) : byId.has(key) ? [key] : [];
            return ids.filter((id) => !used.has(id)).map((id) => {
                var _a;
                used.add(id);
                const action = byId.get(id);
                action.label = (_a = labelOf(id)) !== null && _a !== void 0 ? _a : action.label;
                return action;
            });
        };
        const groups = GROUPS.map((keys) => keys.flatMap((key) => {
            if (key !== TEXT_STYLE)
                return take(key);
            const styles = TEXT_STYLE_ITEMS.flatMap(take);
            const Submenu = styles.length ? findSubmenuClass(controller, model, menuId) : null;
            return Submenu ? [new Submenu("tex64.text-style", uiText("Text Style", "書式"), styles)] : styles;
        }));
        for (const id of byId.keys()) {
            if (id.startsWith("tex64.") && !used.has(id))
                groups[APP_GROUP].push(...take(id));
        }
        const shaped = [];
        for (const group of groups.filter((items) => items.length)) {
            if (shaped.length && separator)
                shaped.push(new separator.constructor());
            shaped.push(...group);
        }
        return shaped;
    };
    controller._getMenuActions = function (model, menuId) {
        const actions = original.call(controller, model, menuId);
        // Submenus are built by the same call; only the editor's own menu changes.
        if (menuId !== editor.contextMenuId)
            return actions;
        try {
            return reshape(model, menuId, actions);
        }
        catch {
            return actions;
        }
    };
};
