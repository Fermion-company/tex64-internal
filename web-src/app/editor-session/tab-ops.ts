import type { EditorGroupState, EditorGroupKey } from "./types.js";
import type { EditorSessionRuntime } from "./runtime.js";
import type { EditorSessionCoreOps } from "./core-ops.js";
import type { EditorSessionSplitViewOps } from "./split-view-ops.js";
import type { EditorSessionBufferOps } from "./buffer-ops.js";

export type EditorSessionTabOps = {
  closeTab: (group: EditorGroupState, path: string) => void;
};

export const createEditorSessionTabOps = (
  runtime: EditorSessionRuntime,
  coreOps: EditorSessionCoreOps,
  splitViewOps: EditorSessionSplitViewOps,
  bufferOps: EditorSessionBufferOps,
  deps: {
    requestOpenFile: (path: string, groupKey: EditorGroupKey, force?: boolean) => boolean;
    openPaper?: (path: string, groupKey: EditorGroupKey) => boolean;
  }
): EditorSessionTabOps => {
  const closeTab = (group: EditorGroupState, path: string) => {
    const index = group.openTabs.indexOf(path);
    if (index === -1) {
      return;
    }
    if (path === group.currentFilePath && group.isComposing) {
      bufferOps.scheduleAfterComposition(group, () => {
        closeTab(group, path);
      });
      return;
    }
    if (path === group.currentFilePath) {
      bufferOps.cacheCurrentBuffer(group);
    }
    if (group.automaticPreviewPath === path) delete group.automaticPreviewPath;
    group.paperTabs?.delete(path);
    group.openTabs = group.openTabs.filter((entry) => entry !== path);
    if (path === group.currentFilePath) {
      if (group.openTabs.length > 0) {
        const nextIndex = Math.min(index, group.openTabs.length - 1);
        const nextPath = group.openTabs[nextIndex];
        // (a paper the app put there is not the person's for coming to the
        // front this way: the next manuscript's still takes its place)
        if (deps.openPaper && group.paperTabs?.has(nextPath)) deps.openPaper(nextPath, group.key);
        else deps.requestOpenFile(nextPath, group.key, true);
      } else {
        group.currentFilePath = null;
        group.currentFileSavedContent = null;
        group.isDirty = false;
        group.viewer.hideViewer();
        bufferOps.clearEditorView(group);
        // The right-hand group opened for a PDF (or a split) has nothing left
        // to show: give its space back instead of leaving an empty pane.
        if (group.key === "secondary" && runtime.state.splitViewEnabled) {
          splitViewOps.setSplitViewEnabled(false);
        }
        if (coreOps.isActiveGroup(group)) {
          splitViewOps.updateBreadcrumbs();
          splitViewOps.updateMiniOutline();
          runtime.deps.outline.render();
          runtime.deps.fileTree.render();
        }
      }
    }
    runtime.deps.editorTabs.render(group);
  };

  return { closeTab };
};

