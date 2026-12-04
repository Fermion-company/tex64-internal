// "The last save did not finish": a save was interrupted and the file changed
// by another app before TeX64 could settle it, so the host kept what that save
// was writing (project-file-writes.cjs). The editor says so once per launch
// for each such copy, while the file it belongs to is the one on screen; a
// file opened behind another tab waits until it is shown. Opening a file with
// nothing kept says nothing.

export type KeptCopyNoticeDeps = {
  activePath: () => string | null | undefined;
  // Shows the notice for `path` and the host's copy `copy`; false when it
  // could not be shown (another notice holds the place), so it is tried again.
  show: (path: string, copy: string) => boolean;
};

export const createKeptCopyNotices = (deps: KeptCopyNoticeDeps) => {
  const told = new Set<string>();
  const waiting = new Map<string, string[]>();

  const tell = (path: string) => {
    const copies = (waiting.get(path) ?? []).filter((copy) => !told.has(copy));
    if (!copies.length) {
      waiting.delete(path);
      return;
    }
    waiting.set(path, copies);
    if (deps.activePath() !== path) return;
    if (!deps.show(path, copies[0])) return;
    for (const copy of copies) told.add(copy);
    waiting.delete(path);
  };

  return {
    // The host's answer to opening `path`: the copies kept for it, if any.
    opened(path: string, copies: unknown) {
      if (!path) return;
      const named = Array.isArray(copies) ? copies.filter((copy): copy is string => typeof copy === "string" && copy !== "") : [];
      if (!named.length) {
        waiting.delete(path);
        return;
      }
      waiting.set(path, named);
      tell(path);
    },
    // Another file came on screen.
    shown(path: string | null | undefined) {
      if (path && waiting.has(path)) tell(path);
    },
  };
};
