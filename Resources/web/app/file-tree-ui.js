import { onUiLocaleChange, uiText } from "./i18n.js";
import { collabSession } from "./collab/session.js";
import { explainedHeading } from "./explain.js";
import { revealInFileManagerLabel } from "./file-manager-label.js";
import { createFileTreeRenderer } from "./file-tree-render.js";
import { canDropOnFolder, clearDropTargets, getDragData, getParentPath, normalizeInputPath, validatePath, } from "./file-tree-utils.js";
export const initFileTreeUi = (context, deps) => {
    const { fileTree, fileTreeNewFile, fileTreeNewFolder, createModal, createModalTitle, createModalParent, createModalLabel, createModalInput, createModalHelp, createModalCancel, createModalSubmit, renameModal, renameModalTitle, renameModalTarget, renameModalInput, renameModalHelp, renameModalCancel, renameModalSubmit, deleteModal, deleteModalTitle, deleteModalTarget, deleteModalHelp, deleteModalCancel, deleteModalSubmit, contextMenu: contextMenuEl, } = context.dom;
    let selectedTreePath = null;
    let selectedTreeType = null;
    let treeHasFocus = false;
    let createModalKind = null;
    let createBasePath = "";
    let renameTargetPath = null;
    let renameTargetType = null;
    let deleteTargetPath = null;
    let deleteTargetType = null;
    let fileClipboard = null;
    let openFolders = new Set();
    let openStateLoaded = false;
    let dragPayload = null;
    const setText = (element, text) => {
        if (element) {
            element.textContent = text;
        }
    };
    const openStateKey = () => {
        const workspaceRootKey = deps.getWorkspaceRootKey();
        if (!workspaceRootKey) {
            return null;
        }
        return `tex64.tree.${workspaceRootKey}`;
    };
    const loadOpenState = () => {
        openFolders = new Set();
        const key = openStateKey();
        if (!key) {
            openStateLoaded = false;
            return;
        }
        const stored = localStorage.getItem(key);
        if (!stored) {
            openStateLoaded = false;
            return;
        }
        try {
            const parsed = JSON.parse(stored);
            if (Array.isArray(parsed)) {
                parsed.forEach((entry) => {
                    if (typeof entry === "string") {
                        openFolders.add(entry);
                    }
                });
            }
            openStateLoaded = true;
        }
        catch {
            openFolders = new Set();
            openStateLoaded = false;
        }
    };
    const saveOpenState = () => {
        const key = openStateKey();
        if (!key) {
            return;
        }
        const data = JSON.stringify(Array.from(openFolders));
        localStorage.setItem(key, data);
        openStateLoaded = true;
    };
    const clearFolderSelection = () => {
        if (!(fileTree instanceof HTMLElement)) {
            return;
        }
        fileTree
            .querySelectorAll("summary.is-selected")
            .forEach((summary) => summary.classList.remove("is-selected"));
    };
    const setTreeFocus = (value) => {
        treeHasFocus = value;
        if (fileTree instanceof HTMLElement) {
            fileTree.classList.toggle("is-focused", value);
            if (value) {
                fileTree.focus({ preventScroll: true });
            }
        }
    };
    const setSelection = (path, kind) => {
        selectedTreePath = path;
        selectedTreeType = kind;
    };
    const clearSelection = () => {
        selectedTreePath = null;
        selectedTreeType = null;
    };
    const resolveCreateBasePath = () => {
        if (selectedTreeType === "dir") {
            return selectedTreePath !== null && selectedTreePath !== void 0 ? selectedTreePath : "";
        }
        if (selectedTreeType === "file" && selectedTreePath) {
            return getParentPath(selectedTreePath);
        }
        const activePath = deps.getActiveFilePath();
        if (activePath) {
            return getParentPath(activePath);
        }
        return "";
    };
    const resolvePasteTarget = () => {
        if (selectedTreeType === "dir") {
            return selectedTreePath !== null && selectedTreePath !== void 0 ? selectedTreePath : "";
        }
        if (selectedTreeType === "file" && selectedTreePath) {
            return getParentPath(selectedTreePath);
        }
        const activePath = deps.getActiveFilePath();
        if (activePath) {
            return getParentPath(activePath);
        }
        return "";
    };
    const setCreateModalOpen = (open) => {
        if (!createModal) {
            return;
        }
        createModal.classList.toggle("is-open", open);
        createModal.setAttribute("aria-hidden", open ? "false" : "true");
    };
    const setCreateModalHelp = (message, isError = false) => {
        if (!createModalHelp) {
            return;
        }
        createModalHelp.textContent = message;
        createModalHelp.classList.toggle("is-error", isError);
    };
    const openCreateModal = (kind) => {
        if (!createModal) {
            return;
        }
        createModalKind = kind;
        const basePath = resolveCreateBasePath();
        createBasePath = basePath;
        setText(createModalTitle, kind === "file" ? uiText("New File", "新規ファイル") : uiText("New Folder", "新規フォルダ"));
        setText(createModalParent, basePath ? basePath : uiText("Workspace root", "Directly below the workspace"));
        setText(createModalLabel, kind === "file" ? uiText("File name", "ファイル名") : uiText("Folder name", "folder name"));
        if (createModalInput instanceof HTMLInputElement) {
            createModalInput.value = "";
            requestAnimationFrame(() => {
                createModalInput.focus();
            });
        }
        setCreateModalHelp("");
        setCreateModalOpen(true);
    };
    const closeCreateModal = () => {
        createModalKind = null;
        setCreateModalHelp("");
        setCreateModalOpen(false);
    };
    const submitCreateModal = () => {
        if (!createModalKind || collabSession.isViewer()) {
            return;
        }
        if (!deps.getWorkspaceRootKey()) {
            const message = uiText("Please select a folder at startup.", "起動時にフォルダを選択してください。");
            deps.updateIssues(1, message, "error", [
                { severity: "error", message },
            ]);
            return;
        }
        if (!(createModalInput instanceof HTMLInputElement)) {
            return;
        }
        const rawValue = createModalInput.value.trim();
        if (!rawValue) {
            const message = uiText("Please enter a name.", "Please enter your name.");
            setCreateModalHelp(message, true);
            deps.updateIssues(1, message, "error", [
                { severity: "error", message },
            ]);
            return;
        }
        let value = normalizeInputPath(rawValue);
        if (createModalKind === "folder") {
            value = value.replace(/\/+$/, "");
        }
        const fullPath = createBasePath ? `${createBasePath}/${value}` : value;
        const error = validatePath(fullPath, createModalKind === "file" ? "file" : "folder");
        if (error) {
            setCreateModalHelp(error, true);
            deps.updateIssues(1, error, "error", [{ severity: "error", message: error }]);
            return;
        }
        const payload = {
            type: createModalKind === "file" ? "createFile" : "createFolder",
            path: fullPath,
        };
        deps.postToNative(payload);
        closeCreateModal();
    };
    const requestCreate = (kind) => {
        if (!deps.getWorkspaceRootKey()) {
            const message = uiText("Please select a folder at startup.", "起動時にフォルダを選択してください。");
            deps.updateIssues(1, message, "error", [
                { severity: "error", message },
            ]);
            return;
        }
        if (collabSession.isViewer())
            return;
        if (createModal instanceof HTMLElement) {
            openCreateModal(kind);
            return;
        }
        const title = kind === "file"
            ? uiText("New file name (e.g. chapter/intro.tex)", "新規ファイル名（例: chapter/intro.tex）")
            : uiText("New folder name (e.g. chapter)", "新規フォルダ名（例: chapter）");
        const input = window.prompt(title);
        if (!input) {
            return;
        }
        const value = normalizeInputPath(input);
        const error = validatePath(value, kind);
        if (error) {
            deps.updateIssues(1, error, "error", [{ severity: "error", message: error }]);
            return;
        }
        const payload = { type: kind === "file" ? "createFile" : "createFolder", path: value };
        deps.postToNative(payload);
    };
    const setRenameModalOpen = (open) => {
        if (!renameModal) {
            return;
        }
        renameModal.classList.toggle("is-open", open);
        renameModal.setAttribute("aria-hidden", open ? "false" : "true");
    };
    const setRenameModalHelp = (message, isError = false) => {
        if (!renameModalHelp) {
            return;
        }
        renameModalHelp.textContent = message;
        renameModalHelp.classList.toggle("is-error", isError);
    };
    const openRenameModal = (path, kind) => {
        var _a;
        if (!renameModal) {
            return;
        }
        renameTargetPath = path;
        renameTargetType = kind;
        const currentName = (_a = path.split("/").filter(Boolean).pop()) !== null && _a !== void 0 ? _a : "";
        setText(renameModalTitle, uiText("Rename", "rename"));
        setText(renameModalTarget, path);
        if (renameModalInput instanceof HTMLInputElement) {
            renameModalInput.value = currentName;
            requestAnimationFrame(() => {
                renameModalInput.focus();
                renameModalInput.select();
            });
        }
        setRenameModalHelp("");
        setRenameModalOpen(true);
    };
    const closeRenameModal = () => {
        renameTargetPath = null;
        renameTargetType = null;
        setRenameModalHelp("");
        setRenameModalOpen(false);
    };
    const submitRenameModal = () => {
        if (!renameTargetPath || !renameTargetType) {
            return;
        }
        const dirtyPaths = deps.getDirtyPaths();
        const hasDirtyAffected = Array.from(dirtyPaths).some((path) => {
            if (path === renameTargetPath) {
                return true;
            }
            return renameTargetType === "dir" ? path.startsWith(`${renameTargetPath}/`) : false;
        });
        if (hasDirtyAffected) {
            const message = uiText("There are unsaved changes. Please save before renaming.", "There are unsaved changes. Please save and rename.");
            setRenameModalHelp(message, true);
            deps.updateIssues(1, message, "error", [{ severity: "error", message }]);
            return;
        }
        if (!(renameModalInput instanceof HTMLInputElement)) {
            return;
        }
        const rawValue = renameModalInput.value.trim();
        if (!rawValue) {
            setRenameModalHelp(uiText("Please enter a name.", "Please enter your name."), true);
            return;
        }
        if (rawValue.includes("/")) {
            setRenameModalHelp(uiText("Names cannot contain /.", "/ cannot be used in the name."), true);
            return;
        }
        const payload = { type: "renameItem", path: renameTargetPath, newName: rawValue };
        deps.postToNative(payload);
        closeRenameModal();
    };
    const requestRevealInFinder = (path) => {
        deps.postToNative({ type: "revealInFinder", path });
    };
    const requestOpenInTerminal = (path) => {
        if (deps.openTerminal) {
            deps.openTerminal(!path || deps.getWorkspaceFolders().includes(path) ? path : getParentPath(path));
        }
        else
            deps.postToNative({ type: "openInTerminal", path });
    };
    let deleteModalReturnFocus = null;
    const setDeleteModalOpen = (open) => {
        if (!deleteModal) {
            return;
        }
        deleteModal.classList.toggle("is-open", open);
        deleteModal.setAttribute("aria-hidden", open ? "false" : "true");
        // Focus starts on Cancel, so Esc (handled on the modal) and Enter both reach it.
        if (open) {
            deleteModalReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
            requestAnimationFrame(() => {
                if (deleteModal.classList.contains("is-open") && deleteModalCancel instanceof HTMLButtonElement)
                    deleteModalCancel.focus();
            });
        }
        else {
            if ((deleteModalReturnFocus === null || deleteModalReturnFocus === void 0 ? void 0 : deleteModalReturnFocus.isConnected) && deleteModalReturnFocus !== document.body)
                deleteModalReturnFocus.focus();
            else if (document.activeElement instanceof HTMLElement && deleteModal.contains(document.activeElement))
                document.activeElement.blur();
            deleteModalReturnFocus = null;
        }
    };
    const openDeleteModal = (path, kind) => {
        deleteTargetPath = path;
        deleteTargetType = kind;
        setText(deleteModalTitle, kind === "dir" ? uiText("Delete Folder", "delete folder") : uiText("Delete File", "delete file"));
        // The workspace-relative path, so same-named files in other folders differ.
        setText(deleteModalTarget, path);
        // A deleted item goes to the app's trash and Undo brings it back, so a
        // file needs no warning; a folder's ▾ says that its files go with it.
        if (deleteModalTitle instanceof HTMLElement && deleteModalHelp instanceof HTMLElement) {
            deleteModalTitle.classList.remove("has-explain");
            deleteModalHelp.replaceChildren();
            if (kind === "dir") {
                const [, panel] = explainedHeading(deleteModalTitle, uiText("Files inside it are deleted too.", "中のファイルも削除されます。"));
                deleteModalHelp.replaceChildren(panel);
            }
            deleteModalHelp.classList.remove("is-error");
        }
        setDeleteModalOpen(true);
    };
    const closeDeleteModal = () => {
        deleteTargetPath = null;
        deleteTargetType = null;
        setDeleteModalOpen(false);
    };
    const cancelDialogs = () => {
        if (createModalKind)
            closeCreateModal();
        if (renameTargetPath)
            closeRenameModal();
        if (deleteTargetPath)
            closeDeleteModal();
        deps.contextMenu.close();
        setTreeFocus(false);
    };
    const resetWorkspace = () => {
        cancelDialogs();
        clearSelection();
        fileClipboard = null;
        dragPayload = null;
        clearDropTargets();
    };
    const submitDeleteModal = () => {
        if (!deleteTargetPath) {
            return;
        }
        deps.postToNative({ type: "deleteItem", path: deleteTargetPath });
        closeDeleteModal();
    };
    const requestDeleteItem = (path, kind) => {
        const dirtyPaths = deps.getDirtyPaths();
        const hasDirtyAffected = Array.from(dirtyPaths).some((entryPath) => {
            if (entryPath === path) {
                return true;
            }
            return kind === "dir" ? entryPath.startsWith(`${path}/`) : false;
        });
        if (hasDirtyAffected) {
            const message = uiText("There are unsaved changes. Please save before deleting.", "There are unsaved changes. Please save before deleting.");
            deps.updateIssues(1, message, "error", [
                { severity: "error", message },
            ]);
            return;
        }
        if (deleteModal instanceof HTMLElement) {
            openDeleteModal(path, kind);
            return;
        }
        deps.postToNative({ type: "deleteItem", path });
    };
    const requestCopyItem = (path, destination) => {
        deps.postToNative({ type: "copyItem", path, destination });
    };
    const requestUndoFileOperation = () => {
        deps.postToNative({ type: "undoFileOperation" });
    };
    const requestMoveItem = (payload, targetFolder) => {
        if (!deps.getWorkspaceRootKey()) {
            const message = uiText("Please select a folder at startup.", "起動時にフォルダを選択してください。");
            deps.updateIssues(1, message, "error", [
                { severity: "error", message },
            ]);
            return;
        }
        if (payload.workspaceRoot && payload.workspaceRoot !== deps.getWorkspaceRootKey())
            return;
        const currentParent = getParentPath(payload.path);
        if (currentParent === targetFolder) {
            return;
        }
        if (!canDropOnFolder(payload, targetFolder)) {
            const message = uiText("The destination is invalid.", "移動先が不正です。");
            deps.updateIssues(1, message, "error", [
                { severity: "error", message },
            ]);
            return;
        }
        const dirtyPaths = deps.getDirtyPaths();
        const hasDirtyAffected = Array.from(dirtyPaths).some((path) => {
            if (path === payload.path) {
                return true;
            }
            return payload.kind === "dir" ? path.startsWith(`${payload.path}/`) : false;
        });
        if (hasDirtyAffected) {
            const message = uiText("There are unsaved changes. Please save before moving.", "There are unsaved changes. Please save before moving.");
            deps.updateIssues(1, message, "error", [
                { severity: "error", message },
            ]);
            return;
        }
        deps.postToNative({ type: "moveItem", path: payload.path, destination: targetFolder });
    };
    const pasteClipboard = () => {
        if (!fileClipboard) {
            return;
        }
        const destination = resolvePasteTarget();
        if (!canDropOnFolder(fileClipboard, destination)) {
            const message = uiText("The destination is invalid.", "移動先が不正です。");
            deps.updateIssues(1, message, "error", [
                { severity: "error", message },
            ]);
            return;
        }
        if (fileClipboard.mode === "cut") {
            requestMoveItem(fileClipboard, destination);
            fileClipboard = null;
            return;
        }
        requestCopyItem(fileClipboard.path, destination);
    };
    const canCreate = () => Boolean(deps.getWorkspaceRootKey()) && !collabSession.isViewer();
    const buildCreateActions = (path, type) => ["file", "folder"].map((kind) => ({
        type: "action",
        get label() {
            return kind === "file"
                ? uiText("New file…", "新しいファイル…")
                : uiText("New folder…", "新しいフォルダ…");
        },
        get enabled() { return canCreate(); },
        action: () => {
            if (!canCreate())
                return;
            if (path === "")
                clearFolderSelection();
            setSelection(path, type);
            requestCreate(kind);
        },
    }));
    // The header and root context menu share the very same action objects.
    const rootCreateActions = buildCreateActions("", "dir");
    const createButtons = [fileTreeNewFile, fileTreeNewFolder];
    const syncCreateButtons = () => {
        createButtons.forEach((button, index) => {
            if (!(button instanceof HTMLButtonElement))
                return;
            const item = rootCreateActions[index];
            button.setAttribute("aria-label", item.label);
            button.title = item.label;
            button.disabled = !item.enabled;
        });
    };
    createButtons.forEach((button, index) => {
        button === null || button === void 0 ? void 0 : button.addEventListener("click", rootCreateActions[index].action);
    });
    onUiLocaleChange(syncCreateButtons);
    collabSession.onChange(syncCreateButtons);
    syncCreateButtons();
    const buildFileContextMenu = (path) => [
        {
            type: "action",
            label: uiText("Open", "open"),
            action: () => {
                deps.requestOpenFile(path, deps.getActiveEditorGroupKey());
            },
        },
        ...buildCreateActions(path, "file"),
        {
            type: "action",
            label: revealInFileManagerLabel(),
            action: () => requestRevealInFinder(path),
        },
        {
            type: "action",
            label: uiText("Open in terminal", "open in terminal"),
            action: () => requestOpenInTerminal(path),
        },
        { type: "separator" },
        {
            type: "action",
            label: uiText("Copy relative path", "相対パスをコピー"),
            action: () => navigator.clipboard.writeText(path).then(() => { }, () => { }),
        },
        {
            type: "action",
            label: uiText("Copy absolute path", "絶対パスをコピー"),
            enabled: Boolean(deps.getWorkspaceRootKey()),
            action: () => {
                const root = deps.getWorkspaceRootKey();
                if (!root)
                    return;
                navigator.clipboard
                    .writeText(`${root.replace(/\/+$/, "")}/${path}`)
                    .then(() => { }, () => { });
            },
        },
        { type: "separator" },
        {
            type: "action",
            label: uiText("Rename…", "名前の変更…"),
            action: () => openRenameModal(path, "file"),
        },
        {
            type: "action",
            label: uiText("Delete", "削除"),
            danger: true,
            action: () => requestDeleteItem(path, "file"),
        },
    ];
    const buildFolderContextMenu = (path) => [
        ...(path === "" ? rootCreateActions : buildCreateActions(path, "dir")),
        {
            type: "action",
            label: revealInFileManagerLabel(),
            action: () => requestRevealInFinder(path),
        },
        {
            type: "action",
            label: uiText("Open in terminal", "open in terminal"),
            action: () => requestOpenInTerminal(path),
        },
        { type: "separator" },
        {
            type: "action",
            label: uiText("Copy relative path", "相対パスをコピー"),
            action: () => navigator.clipboard.writeText(path).then(() => { }, () => { }),
        },
        {
            type: "action",
            label: uiText("Copy absolute path", "絶対パスをコピー"),
            enabled: Boolean(deps.getWorkspaceRootKey()),
            action: () => {
                const root = deps.getWorkspaceRootKey();
                if (!root)
                    return;
                navigator.clipboard
                    .writeText(`${root.replace(/\/+$/, "")}/${path}`)
                    .then(() => { }, () => { });
            },
        },
        { type: "separator" },
        {
            type: "action",
            label: uiText("Rename…", "名前の変更…"),
            action: () => openRenameModal(path, "dir"),
        },
        {
            type: "action",
            label: uiText("Delete", "削除"),
            danger: true,
            action: () => requestDeleteItem(path, "dir"),
        },
    ];
    const selectFolderSummary = (summary, path) => {
        clearFolderSelection();
        summary.classList.add("is-selected");
        selectedTreePath = path;
        selectedTreeType = "dir";
        setTreeFocus(true);
    };
    const getSelection = () => ({
        path: selectedTreePath,
        kind: selectedTreeType,
    });
    const getInitialFolderOpenState = (path, depth) => openStateLoaded ? openFolders.has(path) : depth < 1;
    const toggleFolderOpen = (path, nextOpen) => {
        if (nextOpen) {
            openFolders.add(path);
        }
        else {
            openFolders.delete(path);
        }
        saveOpenState();
    };
    const getDragPayload = () => dragPayload;
    const setDragPayload = (payload) => {
        dragPayload = payload;
    };
    const { render: renderTree } = createFileTreeRenderer({
        fileTree: fileTree instanceof HTMLElement ? fileTree : null,
        deps,
        actions: {
            getSelection,
            setSelection,
            setTreeFocus,
            selectFolderSummary,
            getInitialFolderOpenState,
            toggleFolderOpen,
            buildFileContextMenu,
            buildFolderContextMenu,
            requestMoveItem,
            getDragPayload,
            setDragPayload,
        },
    });
    const render = () => {
        syncCreateButtons();
        renderTree();
    };
    const handleRenameResult = (payload) => {
        const { oldPath, newPath } = payload;
        if (payload.isDirectory) {
            const updated = new Set();
            openFolders.forEach((entry) => {
                if (entry === oldPath || entry.startsWith(`${oldPath}/`)) {
                    updated.add(newPath + entry.slice(oldPath.length));
                }
                else {
                    updated.add(entry);
                }
            });
            openFolders = updated;
            saveOpenState();
            if (selectedTreePath) {
                if (selectedTreePath === oldPath || selectedTreePath.startsWith(`${oldPath}/`)) {
                    selectedTreePath = newPath + selectedTreePath.slice(oldPath.length);
                }
            }
        }
        if (!payload.isDirectory && selectedTreePath === oldPath) {
            selectedTreePath = newPath;
        }
    };
    if (createModalCancel instanceof HTMLButtonElement) {
        createModalCancel.addEventListener("click", () => {
            closeCreateModal();
        });
    }
    if (createModalSubmit instanceof HTMLButtonElement) {
        createModalSubmit.addEventListener("click", () => {
            submitCreateModal();
        });
    }
    if (createModalInput instanceof HTMLInputElement) {
        createModalInput.addEventListener("keydown", (event) => {
            if (event.isComposing || event.keyCode === 229)
                return;
            if (event.key === "Enter") {
                event.preventDefault();
                submitCreateModal();
            }
            else if (event.key === "Escape") {
                event.preventDefault();
                closeCreateModal();
            }
        });
    }
    if (createModal instanceof HTMLElement) {
        createModal.addEventListener("click", (event) => {
            if (event.target === createModal) {
                closeCreateModal();
            }
        });
    }
    if (renameModalCancel instanceof HTMLButtonElement) {
        renameModalCancel.addEventListener("click", () => {
            closeRenameModal();
        });
    }
    if (renameModalSubmit instanceof HTMLButtonElement) {
        renameModalSubmit.addEventListener("click", () => {
            submitRenameModal();
        });
    }
    if (renameModalInput instanceof HTMLInputElement) {
        renameModalInput.addEventListener("keydown", (event) => {
            if (event.isComposing || event.keyCode === 229)
                return;
            if (event.key === "Enter") {
                event.preventDefault();
                submitRenameModal();
            }
            else if (event.key === "Escape") {
                event.preventDefault();
                closeRenameModal();
            }
        });
    }
    if (renameModal instanceof HTMLElement) {
        renameModal.addEventListener("click", (event) => {
            if (event.target === renameModal) {
                closeRenameModal();
            }
        });
    }
    if (deleteModalCancel instanceof HTMLButtonElement) {
        deleteModalCancel.addEventListener("click", () => {
            closeDeleteModal();
        });
    }
    if (deleteModalSubmit instanceof HTMLButtonElement) {
        deleteModalSubmit.addEventListener("click", () => {
            submitDeleteModal();
        });
    }
    if (deleteModal instanceof HTMLElement) {
        deleteModal.addEventListener("click", (event) => {
            if (event.target === deleteModal) {
                closeDeleteModal();
            }
        });
        deleteModal.addEventListener("keydown", (event) => {
            if (event.key === "Escape") {
                event.preventDefault();
                closeDeleteModal();
            }
        });
    }
    if (fileTree instanceof HTMLElement) {
        fileTree.addEventListener("contextmenu", (event) => {
            var _a;
            event.preventDefault();
            if ((_a = event.target) === null || _a === void 0 ? void 0 : _a.closest(".file-item, summary"))
                return;
            if (!deps.getWorkspaceRootKey())
                return;
            clearFolderSelection();
            setSelection("", "dir");
            setTreeFocus(true);
            deps.contextMenu.open(event.clientX, event.clientY, [
                ...buildFolderContextMenu("").slice(0, 4),
                { type: "separator" },
                { type: "action", label: uiText("Paste", "貼り付け"), enabled: Boolean(fileClipboard), action: () => pasteClipboard() },
            ]);
        });
        fileTree.addEventListener("mousemove", (event) => {
            var _a;
            fileTree.classList.toggle("is-root-hover", !((_a = event.target) === null || _a === void 0 ? void 0 : _a.closest(".file-item, summary")));
        });
        fileTree.addEventListener("mouseleave", () => fileTree.classList.remove("is-root-hover"));
        fileTree.addEventListener("mousedown", () => {
            setTreeFocus(true);
        });
        fileTree.addEventListener("dragover", (event) => {
            const dragEvent = event;
            const payload = dragPayload !== null && dragPayload !== void 0 ? dragPayload : getDragData(dragEvent);
            if (!payload) {
                return;
            }
            if (!canDropOnFolder(payload, "")) {
                return;
            }
            const target = dragEvent.target;
            if (target && target.closest(".file-item, summary, .file-folder-children")) {
                return;
            }
            dragEvent.preventDefault();
            if (dragEvent.dataTransfer)
                dragEvent.dataTransfer.dropEffect = "move";
            clearDropTargets();
            fileTree.classList.add("is-drop-target");
        });
        fileTree.addEventListener("dragleave", () => {
            fileTree.classList.remove("is-drop-target");
        });
        fileTree.addEventListener("drop", (event) => {
            const dragEvent = event;
            const payload = dragPayload !== null && dragPayload !== void 0 ? dragPayload : getDragData(dragEvent);
            dragEvent.preventDefault();
            fileTree.classList.remove("is-drop-target");
            if (!payload) {
                return;
            }
            const target = dragEvent.target;
            if (target && target.closest(".file-item, summary, .file-folder-children")) {
                return;
            }
            requestMoveItem(payload, "");
        });
    }
    window.addEventListener("keydown", (event) => {
        const targetElement = event.target;
        const isTreeShortcutTarget = treeHasFocus &&
            !!targetElement &&
            ((fileTree instanceof HTMLElement && fileTree.contains(targetElement)) ||
                (contextMenuEl instanceof HTMLElement && contextMenuEl.contains(targetElement)));
        if (event.metaKey && isTreeShortcutTarget) {
            const key = event.key.toLowerCase();
            if ((key === "c" || key === "x") && selectedTreePath && selectedTreeType) {
                event.preventDefault();
                fileClipboard = {
                    path: selectedTreePath,
                    kind: selectedTreeType,
                    mode: key === "x" ? "cut" : "copy",
                };
                return;
            }
            if (key === "v") {
                event.preventDefault();
                pasteClipboard();
                return;
            }
            if (key === "z") {
                event.preventDefault();
                requestUndoFileOperation();
            }
        }
    });
    return {
        render,
        getDragPayload,
        loadOpenState,
        cancelDialogs,
        resetWorkspace,
        requestCreate,
        setTreeFocus,
        setSelection,
        clearSelection,
        handleRenameResult,
    };
};
