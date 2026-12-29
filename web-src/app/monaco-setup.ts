import { isTexFilePath } from "./files.js";
import { resolveLivePreviewWorkspacePath } from "./live-preview-path.js";
import { attachSnippetEditor } from "./snippets-ui.js";
import { attachCitationEditor } from "./zotero-ui.js";
import { installEditorContextMenu } from "./editor-context-menu.js";
import type { AppContext } from "./context.js";
import { uiText } from "./i18n.js";
import { aiText } from "./ai-i18n.js";
import type { IndexEntry } from "./types.js";
import type { EditorGroupKey, EditorSessionApi, EditorGroupState } from "./editor-session.js";
import {
  registerHoverProvider,
  type HoverState,
} from "./monaco-hover.js";
import { scrollFormulaHover } from "./monaco-hover/math-preview.js";
import { registerTexLanguages } from "./monaco-language.js";
import { applyMonacoTheme } from "./monaco-theme.js";
import { getCurrentAppearanceTheme, onAppearanceThemeChange } from "./appearance.js";
import { setupLsp } from "./lsp/setup-lsp.js";
import { editorSettings } from "./editor-settings/editor-settings-store.js";
import { attachEditorErgonomics } from "./editor-ergonomics.js";
import { attachVimMode, isVimCommandMode } from "./editor-vim.js";
import { createCodeCommentManager } from "./code-comments.js";
import { SpellChecker } from "./spell/spell-check.js";
import type { SpellBridge } from "./types.js";
import { decodeFigureBlockAt } from "./pro-canvas/figure-codec.js";
import { installFigureMetaChips } from "./pro-canvas/figure-meta-chip.js";
import { attachSelectionDragAutoScroll } from "./editor-selection-autoscroll.js";
import { attachEditorKeyCapture, trackComposition } from "./editor-composition.js";
import type { VoiceEditController } from "./voice-edit.js";

type FileExcerptResult =
  | { ok: true; path: string; startLine: number; lines: string[]; truncated?: boolean }
  | { ok: false; error?: string };

type MonacoSetupDeps = {
  editorSession: EditorSessionApi;
  fileTree: {
    setTreeFocus: (focus: boolean) => void;
  };
  updateFallback: (message: string) => void;
  setMonacoApi: (api: Record<string, unknown>) => void;
  getIndexLabels: () => IndexEntry[];
  getIndexCitations: () => IndexEntry[];
  getWorkspaceFiles: () => string[];
  getRootFilePath: () => string | null;
  getWorkspaceRoot: () => string | null;
  requestFilePreview?: (
    path: string
  ) => Promise<{ ok: boolean; dataUrl?: string | null; error?: string }>;
  requestFileExcerpt?: (
    path: string,
    line: number,
    options?: { radius?: number; maxLines?: number }
  ) => Promise<FileExcerptResult>;
  onCursorPositionChange: (position: { lineNumber: number; column: number }) => void;
  onCursorSelectionChange?: (position: { lineNumber: number; column: number }) => void;
  openAiWithSelection?: () => void;
  /** Vim's :w */
  saveActiveFile?: () => void;
  /** Voice edit: the editor command that records an instruction for Axiom. */
  voiceEdit?: VoiceEditController;
  getEditorWordWrapEnabled: () => boolean;
  collab?: {
    isBound: (path: string | null | undefined) => boolean;
    undo: (editor: unknown) => boolean;
    redo: (editor: unknown) => boolean;
    comments: {
      sessionDoc: () => any | null;
      sessionText: (path: string) => any | null;
      getVendor: () => { Y: any } | null;
      onSessionDoc: (listener: (doc: any | null) => void) => () => void;
    };
  };
};

export type MonacoSetupApi = {
  setWordWrapEnabled: (enabled: boolean) => void;
  flushComments: () => Promise<void>;
  hasPendingComments: () => boolean;
};

// texlab is a resident process (~40 MB) that serves nothing until a TeX
// document is open, and its initialize handshake fixes the workspace root.
// Start it with the first latex/bibtex file model instead of with the window:
// by then a project is open, so the root is known too.
const startLspOnFirstTexModel = (monaco: any, start: () => void) => {
  const isTexFile = (model: any) =>
    model?.uri?.scheme === "file" && ["latex", "bibtex"].includes(model.getLanguageId?.());
  if ((monaco.editor.getModels?.() ?? []).some(isTexFile)) {
    start();
    return;
  }
  const subscriptions: { dispose: () => void }[] = [];
  const maybeStart = (model: any) => {
    if (!isTexFile(model) || !subscriptions.length) return;
    subscriptions.splice(0).forEach((subscription) => subscription.dispose());
    start();
  };
  subscriptions.push(monaco.editor.onDidCreateModel(maybeStart));
  if (monaco.editor.onDidChangeModelLanguage) {
    subscriptions.push(monaco.editor.onDidChangeModelLanguage((event: any) => maybeStart(event.model)));
  }
};

export const initMonacoSetup = (
  context: AppContext,
  deps: MonacoSetupDeps
): MonacoSetupApi => {
  const { editorHost, editorHostSecondary } = context.dom;

  const hoverState: HoverState = { registered: false };

  const setWordWrapEnabled = (enabled: boolean) => {
    const wordWrap = enabled ? "on" : "off";
    deps.editorSession.forEachEditorGroup((group) => {
      const editorAny = group.editor as { updateOptions?: (options: unknown) => void } | null;
      editorAny?.updateOptions?.({ wordWrap });
    });
  };

  const api: MonacoSetupApi = {
    setWordWrapEnabled,
    flushComments: async () => {},
    hasPendingComments: () => false,
  };

  if (!(editorHost instanceof HTMLElement)) {
    deps.updateFallback(uiText("Editor area not found.", "エディタ領域が見つかりません。"));
    return api;
  }

  const baseUrl = new URL("monaco/vs/", window.location.href).toString();
  const requireBase = baseUrl.replace(/\/$/, "");

  type RequireConfig = { paths: { vs: string } };
  type RequireFunction = ((
    deps: string[],
    onLoad: () => void,
    onError: () => void
  ) => void) & { config: (options: RequireConfig) => void };

  type MonacoTheme = {
    base: string;
    inherit: boolean;
    rules: unknown[];
    colors: Record<string, string>;
  };

  type MonacoWindow = Window &
    typeof globalThis & {
      MonacoEnvironment?: { getWorkerUrl: () => string };
      require?: RequireFunction;
      monaco?: {
        editor?: {
          create: (el: HTMLElement, options: Record<string, unknown>) => unknown;
          defineTheme?: (name: string, theme: MonacoTheme) => void;
          setTheme?: (name: string) => void;
          remeasureFonts?: () => void;
          registerEditorOpener?: (opener: {
            openCodeEditor: (
              editor: { getModel?: () => { uri?: { toString(): string } } | null },
              resource: { scheme: string; fsPath: string; toString(): string },
              target?: { startLineNumber?: number; startColumn?: number; lineNumber?: number; column?: number }
            ) => boolean;
          }) => unknown;
        };
        languages?: {
          register?: (config: { id: string }) => void;
          registerCompletionItemProvider?: (
            languageId: string,
            provider: {
              triggerCharacters?: string[];
              provideCompletionItems: (
                model: { getLineContent: (lineNumber: number) => string },
                position: { lineNumber: number; column: number }
              ) => { suggestions: unknown[] };
            }
          ) => void;
          CompletionItemKind?: { Reference?: number; Value?: number };
        };
        Range?: new (line: number, column: number, endLine: number, endColumn: number) => unknown;
      };
    };

  const monacoWindow = window as MonacoWindow;

  monacoWindow.MonacoEnvironment = {
    getWorkerUrl: () => {
      const workerMain = `${baseUrl}base/worker/workerMain.js`;
      const workerBootstrap = [
        `self.MonacoEnvironment = { baseUrl: '${baseUrl}' };`,
        `importScripts('${workerMain}');`,
      ].join("\n");
      return URL.createObjectURL(new Blob([workerBootstrap], { type: "text/javascript" }));
    },
  };

  if (!monacoWindow.require || !monacoWindow.require.config) {
    deps.updateFallback(uiText("Monaco loader not found.", "Monacoのローダーが見つかりません。"));
    return api;
  }

  monacoWindow.require.config({ paths: { vs: requireBase } });
  monacoWindow.require(
    ["vs/editor/editor.main"],
    () => {
      if (!monacoWindow.monaco || !monacoWindow.monaco.editor) {
        deps.updateFallback(uiText("Monaco initialization failed.", "Monacoを初期化できませんでした。"));
        return;
      }

      deps.setMonacoApi(monacoWindow.monaco as Record<string, unknown>);
      registerTexLanguages(monacoWindow.monaco);
      monacoWindow.monaco.editor.registerEditorOpener?.({
        openCodeEditor: (editor, resource, target) => {
          if (resource.scheme !== "file" || editor.getModel?.()?.uri?.toString() === resource.toString()) return false;
          const path = resolveLivePreviewWorkspacePath(resource.fsPath, deps.getWorkspaceRoot());
          if (!path || !deps.getWorkspaceFiles().includes(path)) return false;
          const group = deps.editorSession.getEditorGroups().find((group) => group.editor === editor);
          deps.editorSession.jumpToFileLine(path, target?.startLineNumber ?? target?.lineNumber ?? 1,
            group?.key ?? deps.editorSession.getActiveEditorGroupKey(),
            { column: target?.startColumn ?? target?.column ?? 1, focus: true });
          return true;
        },
      });
      // Completion is provided by texlab (see setupLsp below). The previous
      // hand-rolled \ref/\cite/path/\begin completion was removed to avoid
      // duplicate suggestions.
      registerHoverProvider(
        monacoWindow.monaco,
        {
          getActiveFilePath: deps.editorSession.getActiveFilePath,
          getWorkspaceFiles: deps.getWorkspaceFiles,
          getRootFilePath: deps.getRootFilePath,
          getWorkspaceRoot: deps.getWorkspaceRoot,
          getIndexLabels: deps.getIndexLabels,
          getIndexCitations: deps.getIndexCitations,
          requestFilePreview: deps.requestFilePreview,
          requestFileExcerpt: deps.requestFileExcerpt,
        },
        hoverState
      );
      startLspOnFirstTexModel(monacoWindow.monaco, () =>
        void setupLsp(monacoWindow.monaco, {
          getWorkspaceRoot: deps.getWorkspaceRoot,
          loadResource: (resource) => {
            const path = resolveLivePreviewWorkspacePath(resource.fsPath, deps.getWorkspaceRoot());
            return resource.scheme === "file" && path
              ? deps.editorSession.loadWorkspaceTextModel(path)
              : Promise.resolve(false);
          },
        })
      );
      const spellBridge = (window as unknown as { tex64Spell?: SpellBridge }).tex64Spell;
      const spellChecker = spellBridge ? new SpellChecker(monacoWindow.monaco, spellBridge) : null;
      spellChecker?.start();
      const codeCommentManager = createCodeCommentManager(monacoWindow.monaco, {
        getWorkspaceRoot: deps.getWorkspaceRoot,
        collab: deps.collab?.comments,
      });
      (window as unknown as { __tex64CodeComments?: unknown }).__tex64CodeComments = codeCommentManager;
      api.flushComments = codeCommentManager.flushPendingSave;
      api.hasPendingComments = codeCommentManager.hasPendingSave;
      const themeName = applyMonacoTheme(monacoWindow.monaco, getCurrentAppearanceTheme());
      onAppearanceThemeChange((theme) => {
        if (monacoWindow.monaco) {
          applyMonacoTheme(monacoWindow.monaco, theme);
        }
      });
      // Click-to-column accuracy: Monaco measures glyph advance widths when
      // an editor is created, but the default editor face (Latin Modern
      // Mono, 0.525em advance) is a webfont — if it lands after that
      // measurement, mouse positions map through the FALLBACK font's widths
      // (Menlo/SF Mono, ~0.60em) and a click at column 60 places the cursor
      // ~8 columns off. Remeasure once the document's fonts settle, and
      // again whenever any later font load finishes (a font-family change
      // in settings, a lazily-loaded face).
      const remeasureFonts = () => monacoWindow.monaco?.editor?.remeasureFonts?.();
      document.fonts?.ready?.then(() => remeasureFonts()).catch(() => {});
      document.fonts?.addEventListener?.("loadingdone", () => remeasureFonts());
      const editorOptions = {
        value: "",
        language: "latex",
        theme: themeName,
        automaticLayout: true,
        glyphMargin: true,
        minimap: { enabled: false },
        scrollbar: { vertical: "visible", horizontal: "auto", verticalScrollbarSize: 14, horizontalScrollbarSize: 14 },
        fontFamily: editorSettings.getFontFamily(),
        fontSize: editorSettings.getFontSize(),
        lineHeight: editorSettings.getLineHeight(),
        lineNumbersMinChars: 2,
        scrollBeyondLastLine: false,
        wordWrap: deps.getEditorWordWrapEnabled() ? "on" : "off",
        wordBasedSuggestions: "off",
        quickSuggestions: { other: true, comments: false, strings: true },
        quickSuggestionsDelay: 25,
        suggestOnTriggerCharacters: true,
        tabCompletion: "off",
        // Enter is a line break in TeX source; Tab accepts a suggestion.
        acceptSuggestionOnEnter: "off",
        // Among rows that match the typed text equally well, preselect the one
        // accepted last; a better match is never pushed down. Monaco keeps
        // this in its in-memory storage: per window, gone on reload.
        suggestSelection: "recentlyUsed",
        // Render hover/suggest widgets in a fixed layer to avoid clipping
        // at the Monaco viewport edge (especially near the first lines).
        fixedOverflowWidgets: true,
        hover: {
          enabled: true,
          delay: 180,
          sticky: true,
          // Prefer above by default (Monaco may fallback below if space is insufficient).
          above: true,
        },
        occurrencesHighlight: editorSettings.isEnabled("lsp.documentHighlight") ? "singleFile" : "off",
        selectionHighlight: false,
      };

      const createEditorForGroup = (group: EditorGroupState, host: HTMLElement) => {
        const editor = monacoWindow.monaco?.editor?.create(host, editorOptions) as {
          addContentWidget?: (widget: {
            getId: () => string;
            getDomNode: () => HTMLElement;
            getPosition: () =>
              | { position: { lineNumber: number; column: number }; preference: number[] }
              | null;
          }) => void;
          layoutContentWidget?: (widget: {
            getId: () => string;
            getDomNode: () => HTMLElement;
            getPosition: () =>
              | { position: { lineNumber: number; column: number }; preference: number[] }
              | null;
          }) => void;
          onDidChangeModelContent: (listener: () => void) => void;
          onDidChangeCursorPosition?: (
            listener: (event: { position: { lineNumber: number; column: number } }) => void
          ) => void;
          onDidChangeCursorSelection?: (
            listener: (event: {
              selection: { positionLineNumber: number; positionColumn: number };
            }) => void
          ) => void;
          onDidBlurEditorWidget?: (listener: () => void) => void;
          onDidFocusEditorWidget?: (listener: () => void) => void;
          onDidScrollChange?: (listener: () => void) => void;
          executeEdits?: (
            source: string,
            edits: Array<{ range: unknown; text: string; forceMoveMarkers?: boolean }>
          ) => void;
          getPosition?: () => { lineNumber: number; column: number } | null;
          getSelection?: () => unknown | null;
          getValue: () => string;
          focus?: () => void;
        } & any;
        const editorAny = editor as {
          addContentWidget?: (widget: {
            getId: () => string;
            getDomNode: () => HTMLElement;
            getPosition: () =>
              | { position: { lineNumber: number; column: number }; preference: number[] }
              | null;
          }) => void;
          layoutContentWidget?: (widget: {
            getId: () => string;
            getDomNode: () => HTMLElement;
            getPosition: () =>
              | { position: { lineNumber: number; column: number }; preference: number[] }
              | null;
          }) => void;
          onDidBlurEditorWidget?: (listener: () => void) => void;
          onDidScrollChange?: (listener: () => void) => void;
          getPosition?: () => { lineNumber: number; column: number } | null;
          getSelection?: () => unknown | null;
          executeEdits?: (
            source: string,
            edits: Array<{ range: unknown; text: string; forceMoveMarkers?: boolean }>
          ) => void;
          trigger?: (source: string, handlerId: string, payload?: unknown) => void;
        };
        group.editor = editor;
        const sizeFormulaPreview = ({ width }: { width: number }) => {
          host.style.setProperty("--tex64-editor-width", width + "px");
        };
        host.addEventListener("wheel", scrollFormulaHover, { capture: true, passive: false });
        sizeFormulaPreview(editor.getLayoutInfo());
        editor.onDidLayoutChange(sizeFormulaPreview);

        attachEditorErgonomics(monacoWindow.monaco, editor, group, { isCommandMode: () => isVimCommandMode(editor) });
        const undoOrRedo = (kind: "undo" | "redo") => (target: any) => {
          // A file shared in a session is undone through the session, as Cmd+Z is.
          if (deps.collab?.isBound(group.currentFilePath)) deps.collab[kind](target);
          else target.trigger("vim", kind, null);
        };
        attachVimMode(editor, host, {
          save: () => deps.saveActiveFile?.(),
          undo: undoOrRedo("undo"),
          redo: undoOrRedo("redo"),
        });
        attachSelectionDragAutoScroll(monacoWindow.monaco, editor, host);
        codeCommentManager.attachToEditor(group);

        // Tab accepts the focused suggestion (it used to move to the next row,
        // which left no key that accepts one); no Tab or Enter reaches monaco
        // while an IME composition is open.
        attachEditorKeyCapture(editorAny, host, group, () =>
          Boolean(document.querySelector(".suggest-widget.visible"))
        );

        // Re-insert a dropped composition only when TeX64 ended it (blurring
        // the input for a waiting tab switch or save). One the user cancelled
        // stays cancelled.
        let endedForPendingAction = false;
        trackComposition(editor, host, group, {
          onStart: () => {
            endedForPendingAction = false;
            // A suggestion clicked mid-composition would commit the text twice.
            editorAny.trigger?.("tex64", "hideSuggestWidget", {});
          },
          onEnd: () => {
            endedForPendingAction = Boolean(group.pendingCompositionAction);
            deps.editorSession.handleCompositionEnd(group);
            if (group.isDirty && !deps.collab?.isBound(group.currentFilePath)) deps.editorSession.scheduleAutoSave();
          },
          onCancel: () => {
            deps.editorSession.handleCompositionEnd(group, { cancelled: true });
          },
          recover: (text) => {
            if (!endedForPendingAction) return;
            const selection = editorAny.getSelection();
            if (selection) {
              editorAny.executeEdits("ime-recover", [
                { range: selection, text, forceMoveMarkers: true },
              ]);
            }
          },
        });
        editor.onDidFocusEditorWidget?.(() => {
          deps.editorSession.setActiveGroup(group.key, { focusEditor: false });
          deps.fileTree.setTreeFocus(false);
        });
        editor.onDidChangeModelContent((e: { isFlush?: boolean; isUndoing?: boolean; isRedoing?: boolean }) => {
          if (group.isApplyingFile) return;
          if (e.isFlush) return;
          if (!group.currentFilePath) return;
          const currentValue = editor.getValue();
          deps.editorSession.updateDirtyState(group.currentFilePath, currentValue);
          if (deps.editorSession.isActiveGroup(group)) {
            deps.editorSession.clearJumpHighlight(group);
            // Undo and redo change the file too. Autosave never reformats,
            // so saving them leaves the undo stack alone. A file shared in a
            // collaboration session is written by the session layer instead.
            if (!deps.collab?.isBound(group.currentFilePath)) deps.editorSession.scheduleAutoSave();
          }
        });
        editor.onDidChangeCursorPosition?.(
          (e: { position: { lineNumber: number; column: number } }) => {
            if (
              isTexFilePath(group.currentFilePath) &&
              deps.editorSession.isActiveGroup(group)
            ) {
              deps.onCursorPositionChange(e.position);
            }
          }
        );
        editor.onDidChangeCursorSelection?.(
          (e: { selection: { positionLineNumber: number; positionColumn: number } }) => {
            if (
              isTexFilePath(group.currentFilePath) &&
              deps.editorSession.isActiveGroup(group)
            ) {
              deps.onCursorSelectionChange?.({
                lineNumber: e.selection.positionLineNumber,
                column: e.selection.positionColumn,
              });
            }
          }
        );

        attachSnippetEditor(editor, monacoWindow.monaco);
        attachCitationEditor(editor, () => group.currentFilePath);

        // Selection → Axiom: the context-menu entry (⌘K) and a small button
        // that floats at the end of a selection in a .tex file. Both open the
        // chat with the selection as its context.
        let askButton: { hide: () => void; sync: () => void } | null = null;
        let voicePillShown = false;
        if (deps.openAiWithSelection) {
          const KeyMod = (monacoWindow.monaco as any)?.KeyMod;
          const KeyCode = (monacoWindow.monaco as any)?.KeyCode;
          const openAi = deps.openAiWithSelection;
          if (KeyMod && KeyCode) {
            (editor as any).addAction?.({
              id: "tex64.ai-edit-selection",
              label: aiText("ask_axiom"),
              keybindings: [KeyMod.CtrlCmd | KeyCode.KeyK],
              contextMenuGroupId: "9_ai",
              contextMenuOrder: 1,
              precondition: "editorHasSelection",
              run: () => { openAi(); },
            });
          }
          const preference = (monacoWindow.monaco as any)?.editor?.ContentWidgetPositionPreference;
          const askNode = document.createElement("button");
          askNode.type = "button";
          askNode.className = "ai-selection-ask";
          askNode.textContent = aiText("ask_axiom");
          askNode.addEventListener("mousedown", (event) => {
            // Keep the editor selection: it is what the chat receives.
            event.preventDefault();
            event.stopPropagation();
          });
          askNode.addEventListener("click", (event) => {
            event.preventDefault();
            openAi();
          });
          let askPosition: { lineNumber: number; column: number } | null = null;
          const askWidget = {
            getId: () => "tex64.ai-selection-ask",
            getDomNode: () => askNode,
            getPosition: () =>
              askPosition
                ? {
                    position: askPosition,
                    preference: preference ? [preference.BELOW, preference.ABOVE] : [2, 1],
                  }
                : null,
          };
          let askShown = false;
          const hideAsk = () => {
            askPosition = null;
            if (askShown) {
              (editor as any).removeContentWidget?.(askWidget);
              askShown = false;
            }
          };
          const syncAsk = () => {
            const selection = (editor as any).getSelection?.();
            const isTex = isTexFilePath(group.currentFilePath);
            const empty = !selection || (typeof selection.isEmpty === "function" ? selection.isEmpty() : true);
            const snippetActive = (editor as any).getContribution?.("snippetController2")?.isInSnippet?.();
            if (!isTex || empty || snippetActive || voicePillShown) {
              hideAsk();
              return;
            }
            askNode.textContent = aiText("ask_axiom");
            askPosition = { lineNumber: selection.endLineNumber, column: selection.endColumn };
            if (!askShown) {
              (editor as any).addContentWidget?.(askWidget);
              askShown = true;
            } else {
              (editor as any).layoutContentWidget?.(askWidget);
            }
          };
          editor.onDidChangeCursorSelection?.(() => queueMicrotask(syncAsk));
          editor.onDidChangeModelContent?.(() => hideAsk());
          (editor as any).onDidChangeModel?.(() => hideAsk());
          askButton = { hide: hideAsk, sync: syncAsk };
        }

        // Voice edit (⌥⌘V): speak the instruction; it goes to Axiom with the
        // selection as context. Its pill stands where the Ask button was.
        deps.voiceEdit?.attachEditor(monacoWindow.monaco, editor, {
          getFilePath: () => group.currentFilePath,
          isDirty: () => Boolean(group.isDirty),
          onPillChange: (state) => {
            voicePillShown = state === "shown";
            // After a send the button stays away until the selection changes:
            // the request is already out, and Axiom may be moving these lines.
            if (state === "shown") askButton?.hide();
            else if (state === "hidden") askButton?.sync();
          },
        });

        (editor as any).addAction?.({
          id: "tex64.pro-canvas-edit",
          label: uiText("Edit in canvas", "キャンバスで編集"),
          contextMenuGroupId: "9_ai",
          contextMenuOrder: 2,
          run: () => {
            const model = (editor as any).getModel?.();
            const position = editor.getPosition?.();
            const lines = model?.getValue?.().split(/\r?\n/);
            const decoded = lines && position ? decodeFigureBlockAt(lines, position.lineNumber - 1) : null;
            if (decoded?.detached && !window.confirm(uiText("Discard manual edits and update from the canvas?", "手編集を破棄してキャンバスで更新しますか？"))) return;
            window.dispatchEvent(new CustomEvent("tex64:pro-canvas-open", {
              detail: decoded ? {
                scene: decoded.scene,
                replaceRange: { startLine: decoded.startLine + 1, endLine: decoded.endLine + 1 },
              } : {},
            }));
          },
        });

        // 図ブロックのメタデータ行は長いので、エディタ上では短いチップに畳む。
        installFigureMetaChips(editor as any);

        // Shared documents undo only this user's edits (Y.UndoManager); the
        // precondition keeps Monaco's own undo for everything else.
        if (deps.collab) {
          const KeyMod = (monacoWindow.monaco as any)?.KeyMod;
          const KeyCode = (monacoWindow.monaco as any)?.KeyCode;
          const collab = deps.collab;
          (editor as any).addAction?.({
            id: "tex64.collab.undo",
            label: uiText("Undo", "取り消す"),
            keybindings: KeyMod && KeyCode ? [KeyMod.CtrlCmd | KeyCode.KeyZ] : undefined,
            precondition: "tex64CollabBound && !editorReadonly",
            run: () => { collab.undo(editor); },
          });
          (editor as any).addAction?.({
            id: "tex64.collab.redo",
            label: uiText("Redo", "やり直す"),
            keybindings: KeyMod && KeyCode ? [KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.KeyZ, KeyMod.CtrlCmd | KeyCode.KeyY] : undefined,
            precondition: "tex64CollabBound && !editorReadonly",
            run: () => { collab.redo(editor); },
          });
        }
        window.dispatchEvent(new CustomEvent("tex64:editor-created", { detail: { group: group.key } }));

        // Spell: "Add to dictionary" for the word under the cursor (context menu
        // / command palette). Done as an editor action because this Monaco build
        // has no editor.registerCommand for code-action commands.
        if (spellChecker) {
          (editor as any).addAction?.({
            id: "tex64.spell.addWordToDictionary",
            label: uiText("Add to dictionary", "辞書に追加"),
            contextMenuGroupId: "9_spell",
            contextMenuOrder: 1,
            run: () => {
              void spellChecker.addWordAtCursor(editor);
            },
          });
        }

        // The right-click menu: grouped, translated, and with the items that
        // apply only somewhere shown only there. Draw (toolbar) still opens a
        // new canvas anywhere; the command palette still adds any word.
        installEditorContextMenu(editor, {
          applies: {
            "tex64.spell.addWordToDictionary": () => {
              const model = (editor as any).getModel?.();
              const position = editor.getPosition?.();
              if (!model || !position) return false;
              const markers = (monacoWindow.monaco as any)?.editor?.getModelMarkers?.({ owner: "spell", resource: model.uri }) ?? [];
              return markers.some((marker: any) =>
                marker.startLineNumber === position.lineNumber &&
                marker.startColumn <= position.column &&
                position.column <= marker.endColumn);
            },
            "tex64.pro-canvas-edit": () => {
              const position = editor.getPosition?.();
              const lines = (editor as any).getModel?.()?.getValue?.().split(/\r?\n/);
              return Boolean(lines && position && decodeFigureBlockAt(lines, position.lineNumber - 1));
            },
          },
        });
      };

      if (editorHost instanceof HTMLElement) {
        createEditorForGroup(deps.editorSession.getEditorGroup("primary"), editorHost);
        deps.editorSession.openPendingFileIfReady();
      }
      if (editorHostSecondary instanceof HTMLElement) {
        createEditorForGroup(deps.editorSession.getEditorGroup("secondary"), editorHostSecondary);
      }

      editorSettings.subscribe((change) => {
        let options: Record<string, unknown>;
        if (change.kind === "font") {
          options = {
            fontFamily: editorSettings.getFontFamily(),
            fontSize: editorSettings.getFontSize(),
            lineHeight: editorSettings.getLineHeight(),
          };
        } else if (change.kind === "flag" && change.id === "lsp.documentHighlight") {
          options = { occurrencesHighlight: change.value ? "singleFile" : "off" };
        } else {
          return;
        }
        deps.editorSession.forEachEditorGroup((group) => {
          const editor = group.editor as { updateOptions?: (options: unknown) => void } | null;
          editor?.updateOptions?.(options);
        });
      });

      document.body.classList.add("has-editor");
    },
    () => {
      deps.updateFallback(uiText("Failed to load Monaco.", "Monacoを読み込めませんでした。"));
    }
  );

  return api;
};
