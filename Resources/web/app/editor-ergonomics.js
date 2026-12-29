// LaTeX authoring ergonomics layered on a Monaco editor instance:
//   - Enter after a non-empty "\item" starts a new "\item " (an empty "\item"
//     is left untouched — Enter just inserts a normal newline)
//   - Typing "\begin{env}" inserts a matching "\end{env}" body (also on Enter
//     right before its auto-inserted "}", and when the name is accepted from
//     the suggest list: planEnvironmentAccept)
//   - TeX math delimiters "\[" / "\(" receive their TeX-aware closers
//   - Wrap-selection actions (\textbf, \textit, \emph, \texttt)
// Each behavior reads its flag from the editor settings store at call time, so
// toggling a feature on/off takes effect live without re-attaching.
import { editorSettings } from "./editor-settings/editor-settings-store.js";
import { uiText } from "./i18n.js";
const leadingWhitespace = (line) => (line.match(/^[ \t]*/) || [""])[0];
export const planTexDelimiterCompletion = (typed, before, after) => {
    let slashCount = 0;
    for (let index = before.length - 2; index >= 0 && before[index] === "\\"; index -= 1) {
        slashCount += 1;
    }
    // "\\[" is a math opener, whereas "\\\\[" is a line break followed by
    // an ordinary bracket. Only an unescaped TeX command slash starts a pair.
    if (slashCount % 2 === 0) {
        return null;
    }
    const pair = typed === "[" && before.endsWith("\\[")
        ? { plainClose: "]", text: "\\]" }
        : typed === "(" && before.endsWith("\\(")
            ? { plainClose: ")", text: "\\)" }
            : null;
    if (!pair) {
        return null;
    }
    if (after.startsWith(pair.text)) {
        return null;
    }
    const displayLine = typed === "[" ? before.match(/^([ \t]*)\\\[$/) : null;
    if (displayLine) {
        const indent = displayLine[1];
        return {
            text: `\n${indent}  \n${indent}\\]`,
            replaceLength: after.startsWith(pair.plainClose) ? 1 : 0,
            cursorLineDelta: 1,
            cursorColumn: indent.length + 3,
        };
    }
    // Monaco has already inserted its ordinary bracket closer in the common
    // path ("\\[]" / "\\()"). Replace it instead of adding a second closer.
    return {
        text: pair.text,
        replaceLength: after.startsWith(pair.plainClose) ? 1 : 0,
    };
};
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const stripTexComment = (line) => {
    for (let index = 0; index < line.length; index += 1) {
        if (line[index] !== "%") {
            continue;
        }
        let slashes = 0;
        for (let back = index - 1; back >= 0 && line[back] === "\\"; back -= 1) {
            slashes += 1;
        }
        if (slashes % 2 === 0) {
            return line.slice(0, index);
        }
    }
    return line;
};
// Counts "\begin{env}" and "\end{env}" outside comments. When the document
// already has as many ends as begins, a new "\begin{env}" is closed by an end
// the user wrote (or a completion added earlier), and adding one more would
// leave a stray "\end" that stops the build.
export const countEnvironmentPairs = (text, env) => {
    const name = escapeRegExp(env);
    const beginRe = new RegExp(`\\\\begin\\s*\\{${name}\\}`, "g");
    const endRe = new RegExp(`\\\\end\\s*\\{${name}\\}`, "g");
    let begins = 0;
    let ends = 0;
    for (const raw of text.split(/\r?\n/)) {
        const line = stripTexComment(raw);
        begins += (line.match(beginRe) || []).length;
        ends += (line.match(endRe) || []).length;
    }
    return { begins, ends };
};
// After the user finishes typing "\end{env}" by hand right above the end a
// completion inserted, the document holds one end too many. Returns the line
// number (1-based) of that following end line to remove, or null.
export const planDuplicateEndRemoval = (before, after, lines, lineNumber, documentText) => {
    if (after.trim() !== "") {
        return null;
    }
    const endMatch = before.match(/^[ \t]*\\end\{([^{}\r\n]+)\}$/);
    if (!endMatch) {
        return null;
    }
    const env = endMatch[1];
    const { begins, ends } = countEnvironmentPairs(documentText, env);
    if (ends <= begins) {
        return null;
    }
    for (let index = lineNumber; index < lines.length; index += 1) {
        const next = lines[index];
        if (next.trim() === "") {
            continue;
        }
        return next.trim() === `\\end{${env}}` ? index + 1 : null;
    }
    return null;
};
export const planEnvironmentCompletion = (before, after, documentText) => {
    if (after.trim() !== "") {
        return null;
    }
    const beginMatch = before.match(/^([ \t]*)\\begin\{([^{}\r\n]+)\}$/);
    if (!beginMatch) {
        return null;
    }
    const indent = beginMatch[1];
    const env = beginMatch[2];
    if (typeof documentText === "string") {
        const { begins, ends } = countEnvironmentPairs(documentText, env);
        if (ends >= begins) {
            return null;
        }
    }
    return {
        text: `\n${indent}  \n${indent}\\end{${env}}`,
        cursorColumn: indent.length + 3,
    };
};
// countEnvironmentPairs for every name in one pass, leaving out one line (the
// line a completion is about to rewrite).
export const countAllEnvironmentPairs = (lines, skipLineIndex = -1) => {
    const counts = new Map();
    lines.forEach((raw, index) => {
        var _a;
        if (index === skipLineIndex || !raw.includes("\\")) {
            return;
        }
        const tokens = /\\(begin|end)\s*\{([^{}\r\n]+)\}/g;
        const line = stripTexComment(raw);
        for (let match = tokens.exec(line); match; match = tokens.exec(line)) {
            const entry = (_a = counts.get(match[2])) !== null && _a !== void 0 ? _a : { begins: 0, ends: 0 };
            if (match[1] === "begin") {
                entry.begins += 1;
            }
            else {
                entry.ends += 1;
            }
            counts.set(match[2], entry);
        }
    });
    return counts;
};
const escapeSnippetText = (value) => value.replace(/[\\$}]/g, "\\$&");
// Accepting an environment name from the suggest list in "\begin{...}" also
// steps over the closing brace and adds the body line and "\end{name}": the
// same text and caret as typing the "}" (planEnvironmentCompletion), written
// as one snippet so it is one edit and one undo step. Monaco's snippet
// insertion gives the following lines the begin line's indentation. Returns
// null where typing "}" would not close either: the begin is not alone on its
// line, text follows the brace, or an "\end{name}" already pairs with it.
// `counts` covers every line except the caret's.
export const planEnvironmentAccept = (line, caretColumn, env, counts) => {
    var _a;
    const head = line.slice(0, caretColumn - 1).match(/^([ \t]*\\begin\{)[^{}\\\s]*$/);
    if (!head || !/^\}?[ \t]*$/.test(line.slice(caretColumn - 1))) {
        return null;
    }
    if (!/^[^{}\\\s%]+$/.test(env)) {
        return null;
    }
    const { begins, ends } = (_a = counts.get(env)) !== null && _a !== void 0 ? _a : { begins: 0, ends: 0 };
    if (ends >= begins + 1) {
        return null;
    }
    const name = escapeSnippetText(env);
    return {
        startColumn: head[1].length + 1,
        endColumn: line.length + 1,
        snippet: `${name}\\}\n  $0\n\\\\end{${name}\\}`,
    };
};
// A second entry beside the plain name in the suggest list: the environment
// with what a float nearly always holds, as one snippet with stops.
export const ENVIRONMENT_TEMPLATES = {
    figure: {
        detail: "\\includegraphics \\caption \\label",
        options: "[htbp]",
        body: "\\\\centering\n  \\\\includegraphics[${1:width=\\\\linewidth}]{$2}\n  \\\\caption{$3}\n  \\\\label{${4:fig:}}$0",
    },
    table: {
        detail: "\\caption \\label tabular",
        options: "[htbp]",
        body: "\\\\centering\n  \\\\caption{$1}\n  \\\\label{${2:tab:}}\n  \\\\begin{tabular}{${3:lcc}}\n    $0\n  \\\\end{tabular}",
    },
};
export const planEnvironmentTemplate = (line, caretColumn, env, counts) => {
    const template = ENVIRONMENT_TEMPLATES[env];
    const accept = template ? planEnvironmentAccept(line, caretColumn, env, counts) : null;
    return accept && {
        ...accept,
        snippet: `${env}\\}${template.options}\n  ${template.body}\n\\\\end{${env}\\}`,
    };
};
// Enter with the caret right before the "}" of "\begin{env}" (the brace an
// auto-close inserted) acts as at the end of the line instead of splitting
// "\begin{env" from its brace.
export const isBeforeBeginBrace = (before, after) => /^[ \t]*\\begin\{[^{}\r\n]+$/.test(before) && /^\}[ \t]*$/.test(after);
// Enter with several cursors, when one of them is in a "\begin{env}" line (at
// its end or right before its brace): every such cursor closes its
// environment as a single cursor would, or, where an "\end" already pairs
// with it, breaks the line after the brace; the other cursors get a plain line
// break with their line's indentation. One edit, so one undo step. Null (leave
// it to monaco) when no cursor is in a begin line or two share a line.
export const planEnterAtCursors = (lines, cursors, autoClose) => {
    var _a, _b, _c;
    if (new Set(cursors.map((cursor) => cursor.lineNumber)).size !== cursors.length) {
        return null;
    }
    const cases = [...cursors]
        .sort((a, b) => a.lineNumber - b.lineNumber)
        .map((cursor) => {
        var _a, _b, _c;
        const line = (_a = lines[cursor.lineNumber - 1]) !== null && _a !== void 0 ? _a : "";
        const before = line.slice(0, cursor.column - 1);
        const after = line.slice(cursor.column - 1);
        const brace = isBeforeBeginBrace(before, after);
        const atEnd = after.trim() === "" && /^[ \t]*\\begin\{[^{}\r\n]+\}$/.test(before);
        const env = brace || atEnd ? ((_c = (_b = before.match(/\\begin\{([^{}\r\n]+)\}?$/)) === null || _b === void 0 ? void 0 : _b[1]) !== null && _c !== void 0 ? _c : null) : null;
        return { cursor, line, brace, env, indent: leadingWhitespace(line) };
    });
    if (!cases.some((entry) => entry.env)) {
        return null;
    }
    // Every begin line is already in the counts; each may take one of the
    // missing ends, in document order.
    const counts = autoClose ? countAllEnvironmentPairs(lines) : null;
    const unclosed = new Map();
    const plan = { edits: [], cursors: [] };
    let addedLines = 0;
    for (const { cursor, line, brace, env, indent } of cases) {
        if (env && counts && !unclosed.has(env)) {
            const { begins, ends } = (_a = counts.get(env)) !== null && _a !== void 0 ? _a : { begins: 0, ends: 0 };
            unclosed.set(env, begins - ends);
        }
        if (env && counts && ((_b = unclosed.get(env)) !== null && _b !== void 0 ? _b : 0) > 0) {
            unclosed.set(env, ((_c = unclosed.get(env)) !== null && _c !== void 0 ? _c : 0) - 1);
            plan.edits.push({
                lineNumber: cursor.lineNumber,
                startColumn: cursor.column,
                endColumn: line.length + 1,
                text: `${brace ? "}" : ""}\n${indent}  \n${indent}\\end{${env}}`,
            });
            plan.cursors.push({ lineNumber: cursor.lineNumber + addedLines + 1, column: indent.length + 3 });
            addedLines += 2;
        }
        else {
            const column = env ? line.length + 1 : cursor.column;
            // As monaco breaks a line for one caret: the new line takes the
            // indentation before the caret; what follows it keeps its own. A caret
            // inside the indentation got the whole of it twice (tex64-internal #134).
            const kept = indent.slice(0, column - 1);
            plan.edits.push({ lineNumber: cursor.lineNumber, startColumn: column, endColumn: column, text: `\n${kept}` });
            plan.cursors.push({ lineNumber: cursor.lineNumber + addedLines + 1, column: kept.length + 1 });
            addedLines += 1;
        }
    }
    return plan;
};
// The label of the focused row of the editor's suggestion list; null while
// no list is shown ("" for a row without one).
const focusedSuggestion = (editor) => {
    var _a, _b, _c, _d, _e;
    const widget = (_c = (_b = (_a = editor.getDomNode) === null || _a === void 0 ? void 0 : _a.call(editor)) === null || _b === void 0 ? void 0 : _b.querySelector) === null || _c === void 0 ? void 0 : _c.call(_b, ".suggest-widget.visible");
    if (!widget) {
        return null;
    }
    return (_e = (_d = widget.querySelector(".monaco-list-row.focused .label-name")) === null || _d === void 0 ? void 0 : _d.textContent) !== null && _e !== void 0 ? _e : "";
};
// The suggestion list is open on an environment name it does not show as
// typed (a partial "\begin{eq|}"): Enter does not close the environment with
// that name; it breaks the line (Tab accepts the suggestion). A name the list
// shows exactly, and any name with the list closed (a custom environment),
// is closed as before.
export const isPartialBeginName = (before, suggestion) => {
    var _a;
    if (suggestion === null) {
        return false;
    }
    const name = (_a = before.match(/\\begin\{([^{}\r\n]+)\}?$/)) === null || _a === void 0 ? void 0 : _a[1];
    return Boolean(name) && name !== suggestion;
};
export const attachEditorErgonomics = (monaco, editor, group, options = {}) => {
    var _a, _b, _c;
    const KeyCode = monaco === null || monaco === void 0 ? void 0 : monaco.KeyCode;
    const KeyMod = monaco === null || monaco === void 0 ? void 0 : monaco.KeyMod;
    if (!editor || !KeyCode) {
        return;
    }
    // These helpers edit at the primary cursor and then set a single caret, so
    // with several cursors they would drop the others; Monaco's own typing
    // handles every cursor instead. Enter has its own plan for several cursors
    // (planEnterAtCursors).
    const hasSeveralCursors = () => { var _a, _b, _c; return ((_c = (_b = (_a = editor.getSelections) === null || _a === void 0 ? void 0 : _a.call(editor)) === null || _b === void 0 ? void 0 : _b.length) !== null && _c !== void 0 ? _c : 1) > 1; };
    (_a = editor.onDidType) === null || _a === void 0 ? void 0 : _a.call(editor, (typed) => {
        var _a, _b, _c;
        if ((group === null || group === void 0 ? void 0 : group.isComposing) || hasSeveralCursors()) {
            return;
        }
        const model = (_a = editor.getModel) === null || _a === void 0 ? void 0 : _a.call(editor);
        const pos = (_b = editor.getPosition) === null || _b === void 0 ? void 0 : _b.call(editor);
        if (!model || !pos) {
            return;
        }
        const line = model.getLineContent(pos.lineNumber);
        const before = line.slice(0, pos.column - 1);
        const after = line.slice(pos.column - 1);
        const delimiter = planTexDelimiterCompletion(typed, before, after);
        if (delimiter) {
            editor.executeEdits("ergo-tex-delimiter", [
                {
                    range: new monaco.Range(pos.lineNumber, pos.column, pos.lineNumber, pos.column + delimiter.replaceLength),
                    text: delimiter.text,
                },
            ]);
            // Keep the caret inside the generated pair. A standalone display opener
            // gets the same indented blank body line as an environment completion.
            editor.setPosition(delimiter.cursorLineDelta
                ? {
                    lineNumber: pos.lineNumber + delimiter.cursorLineDelta,
                    column: (_c = delimiter.cursorColumn) !== null && _c !== void 0 ? _c : pos.column,
                }
                : pos);
            return;
        }
        if (typed !== "}" || !editorSettings.isEnabled("ergo.autoCloseEnvironment")) {
            return;
        }
        const documentText = model.getValue();
        const duplicateEnd = planDuplicateEndRemoval(before, after, model.getLinesContent ? model.getLinesContent() : documentText.split(/\r?\n/), pos.lineNumber, documentText);
        if (duplicateEnd) {
            editor.executeEdits("ergo-env-dedupe", [
                {
                    range: new monaco.Range(pos.lineNumber, line.length + 1, duplicateEnd, model.getLineContent(duplicateEnd).length + 1),
                    text: "",
                },
            ]);
            editor.setPosition(pos);
            return;
        }
        const environment = planEnvironmentCompletion(before, after, documentText);
        if (!environment) {
            return;
        }
        editor.executeEdits("ergo-env", [
            {
                // Consume trailing whitespace on the begin line so it does not wind up
                // after the generated end line.
                range: new monaco.Range(pos.lineNumber, pos.column, pos.lineNumber, line.length + 1),
                text: environment.text,
            },
        ]);
        editor.setPosition({
            lineNumber: pos.lineNumber + 1,
            column: environment.cursorColumn,
        });
    });
    (_b = editor.onKeyDown) === null || _b === void 0 ? void 0 : _b.call(editor, (event) => {
        var _a, _b, _c, _d, _e, _f, _g, _h, _j, _k, _l, _m;
        if (event.keyCode !== KeyCode.Enter) {
            return;
        }
        if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) {
            return;
        }
        if ((group === null || group === void 0 ? void 0 : group.isComposing) || ((_a = options.isCommandMode) === null || _a === void 0 ? void 0 : _a.call(options))) {
            return; // don't fight IME composition; Enter moves the cursor in Vim's normal mode
        }
        const model = (_b = editor.getModel) === null || _b === void 0 ? void 0 : _b.call(editor);
        if (hasSeveralCursors()) {
            const selections = (_d = (_c = editor.getSelections) === null || _c === void 0 ? void 0 : _c.call(editor)) !== null && _d !== void 0 ? _d : [];
            if (!model || selections.some((selection) => { var _a; return !((_a = selection.isEmpty) === null || _a === void 0 ? void 0 : _a.call(selection)); })) {
                return;
            }
            const primary = (_e = editor.getPosition) === null || _e === void 0 ? void 0 : _e.call(editor);
            const partial = Boolean(primary) && isPartialBeginName(model.getLineContent(primary.lineNumber).slice(0, primary.column - 1), focusedSuggestion(editor));
            const plan = planEnterAtCursors(model.getLinesContent(), selections.map((selection) => ({
                lineNumber: selection.positionLineNumber,
                column: selection.positionColumn,
            })), editorSettings.isEnabled("ergo.autoCloseEnvironment") && !partial);
            if (!plan) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            (_f = editor.pushUndoStop) === null || _f === void 0 ? void 0 : _f.call(editor);
            editor.executeEdits("ergo-env", plan.edits.map((edit) => ({
                range: new monaco.Range(edit.lineNumber, edit.startColumn, edit.lineNumber, edit.endColumn),
                text: edit.text,
            })), plan.cursors.map((cursor) => new monaco.Selection(cursor.lineNumber, cursor.column, cursor.lineNumber, cursor.column)));
            (_g = editor.pushUndoStop) === null || _g === void 0 ? void 0 : _g.call(editor);
            return;
        }
        const pos = (_h = editor.getPosition) === null || _h === void 0 ? void 0 : _h.call(editor);
        if (!model || !pos) {
            return;
        }
        const line = model.getLineContent(pos.lineNumber);
        const before = line.slice(0, pos.column - 1);
        const after = line.slice(pos.column - 1);
        const beforeBrace = isBeforeBeginBrace(before, after);
        if (after.trim() !== "" && !beforeBrace) {
            return; // only act when the caret is at the end of the line's content
        }
        const indent = leadingWhitespace(line);
        // "\item" continuation. Only act on a NON-empty item; an empty "\item" is
        // left as-is and Enter falls through to a normal newline (never delete the
        // user's "\item").
        if (editorSettings.isEnabled("ergo.itemOnEnter")) {
            const itemMatch = before.match(/^[ \t]*\\item\b[ \t]?(.*)$/);
            if (itemMatch && itemMatch[1].trim() !== "") {
                event.preventDefault();
                event.stopPropagation();
                const insert = `\n${indent}\\item `;
                editor.executeEdits("ergo-item", [
                    { range: new monaco.Range(pos.lineNumber, pos.column, pos.lineNumber, pos.column), text: insert },
                ]);
                editor.setPosition({ lineNumber: pos.lineNumber + 1, column: indent.length + 7 });
                return;
            }
        }
        // "\begin{env}" -> insert body + matching "\end{env}".
        if (editorSettings.isEnabled("ergo.autoCloseEnvironment") && !isPartialBeginName(before, focusedSuggestion(editor))) {
            const environment = beforeBrace
                ? planEnvironmentCompletion(`${before}}`, "", model.getValue())
                : planEnvironmentCompletion(before, after, model.getValue());
            if (environment) {
                event.preventDefault();
                event.stopPropagation();
                // Its own undo step: undo takes back the closing, not the typing.
                (_j = editor.pushUndoStop) === null || _j === void 0 ? void 0 : _j.call(editor);
                editor.executeEdits("ergo-env", [
                    {
                        range: new monaco.Range(pos.lineNumber, pos.column, pos.lineNumber, line.length + 1),
                        text: `${beforeBrace ? "}" : ""}${environment.text}`,
                    },
                ]);
                editor.setPosition({
                    lineNumber: pos.lineNumber + 1,
                    column: environment.cursorColumn,
                });
                (_k = editor.pushUndoStop) === null || _k === void 0 ? void 0 : _k.call(editor);
                return;
            }
        }
        // Nothing to close (an "\end" already pairs with it, or the feature is
        // off): still break the line after the brace, not before it.
        if (beforeBrace) {
            event.preventDefault();
            event.stopPropagation();
            (_l = editor.pushUndoStop) === null || _l === void 0 ? void 0 : _l.call(editor);
            editor.executeEdits("ergo-env", [
                {
                    range: new monaco.Range(pos.lineNumber, line.length + 1, pos.lineNumber, line.length + 1),
                    text: `\n${indent}`,
                },
            ]);
            editor.setPosition({ lineNumber: pos.lineNumber + 1, column: indent.length + 1 });
            (_m = editor.pushUndoStop) === null || _m === void 0 ? void 0 : _m.call(editor);
        }
    });
    (_c = editor.onDidChangeCursorPosition) === null || _c === void 0 ? void 0 : _c.call(editor, (event) => {
        var _a, _b, _c, _d, _e;
        if (!editorSettings.isEnabled("ergo.typewriterScroll")) {
            return;
        }
        // "Keep the cursor near the center WHILE WRITING": recentering must
        // never fire for mouse-originated cursor moves — with it, every click
        // yanked the clicked line to the vertical center and the whole view
        // visibly jumped (~12 lines for a click near the bottom edge).
        if ((event === null || event === void 0 ? void 0 : event.source) === "mouse") {
            return;
        }
        const position = (_a = event === null || event === void 0 ? void 0 : event.position) !== null && _a !== void 0 ? _a : (_b = editor.getPosition) === null || _b === void 0 ? void 0 : _b.call(editor);
        if (!position) {
            return;
        }
        const scrollType = (_d = (_c = monaco === null || monaco === void 0 ? void 0 : monaco.editor) === null || _c === void 0 ? void 0 : _c.ScrollType) === null || _d === void 0 ? void 0 : _d.Immediate;
        (_e = editor.revealPositionInCenter) === null || _e === void 0 ? void 0 : _e.call(editor, position, scrollType);
    });
    // Wrap-selection actions. Registered once; the run handler checks the flag so
    // it can be toggled live.
    if (KeyMod && KeyCode && typeof editor.addAction === "function") {
        const wrap = (command) => {
            var _a, _b, _c, _d;
            if (!editorSettings.isEnabled("ergo.wrapSelection")) {
                return;
            }
            const selection = (_a = editor.getSelection) === null || _a === void 0 ? void 0 : _a.call(editor);
            const model = (_b = editor.getModel) === null || _b === void 0 ? void 0 : _b.call(editor);
            if (!selection || !model) {
                return;
            }
            const selected = model.getValueInRange(selection);
            editor.executeEdits("ergo-wrap", [
                { range: selection, text: `\\${command}{${selected}}` },
            ]);
            if (!selected) {
                // Place the caret inside the braces: after "\command{".
                (_c = editor.setPosition) === null || _c === void 0 ? void 0 : _c.call(editor, {
                    lineNumber: selection.startLineNumber,
                    column: selection.startColumn + command.length + 2,
                });
            }
            (_d = editor.focus) === null || _d === void 0 ? void 0 : _d.call(editor);
        };
        const addWrap = (id, label, command, keybinding) => {
            editor.addAction({
                id,
                label,
                keybindings: typeof keybinding === "number" ? [keybinding] : [],
                contextMenuGroupId: "9_latex_wrap",
                run: () => wrap(command),
            });
        };
        addWrap("tex64.wrap.textbf", uiText("Bold", "太字"), "textbf", KeyMod.CtrlCmd | KeyCode.KeyB);
        addWrap("tex64.wrap.textit", uiText("Italic", "斜体"), "textit", KeyMod.CtrlCmd | KeyCode.KeyI);
        addWrap("tex64.wrap.emph", uiText("Emphasize", "強調"), "emph");
        addWrap("tex64.wrap.texttt", uiText("Monospace", "等幅"), "texttt");
    }
};
