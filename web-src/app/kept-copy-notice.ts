// "The last save did not finish": a save was interrupted and the file changed
// by another app before TeX64 could settle it, so the host kept what that save
// was writing (project-file-writes.cjs). Each time such a file is opened, the
// editor says so once, while the file is the one on screen; a file opened
// behind another tab waits until it is shown. It stops saying so for a copy
// once "Show in Finder" was pressed for it, until the next launch: by then
// the host has removed a copy whose text it could write out, and one it could
// not is told of again. Opening a file with nothing kept says nothing.

// What the notice says of `path`: the file's name, without its folders, before
// the sentence. The notice stays up while another file comes on screen, and
// without the name it reads as being about that one. `sentence` is "The last
// save did not finish." in the reader's language.
export const keptCopyNoticeText = (path: string, sentence: string) => {
  const name = path.split(/[\\/]/).pop() || path;
  return name ? `${name}: ${sentence}` : sentence;
};

export type KeptCopyNoticeDeps = {
  activePath: () => string | null | undefined;
  // Shows the notice for `path` and the host's copy `copy`; false when it
  // could not be shown (another notice holds the place), so it is tried again.
  show: (path: string, copy: string) => boolean;
};

export const createKeptCopyNotices = (deps: KeptCopyNoticeDeps) => {
  // the copies "Show in Finder" was pressed for, this launch
  const revealed = new Set<string>();
  // per file, the copy to tell of at its next showing: one per opening
  const waiting = new Map<string, string>();

  const tell = (path: string) => {
    const copy = waiting.get(path);
    if (copy === undefined) return;
    if (revealed.has(copy)) {
      waiting.delete(path);
      return;
    }
    if (deps.activePath() !== path) return;
    if (!deps.show(path, copy)) return;
    waiting.delete(path);
  };

  return {
    // The host's answer to opening `path`: the copies kept for it, if any.
    opened(path: string, copies: unknown) {
      if (!path) return;
      const named = Array.isArray(copies) ? copies.filter((copy): copy is string => typeof copy === "string" && copy !== "") : [];
      const copy = named.find((name) => !revealed.has(name));
      if (copy === undefined) {
        waiting.delete(path);
        return;
      }
      waiting.set(path, copy);
      tell(path);
    },
    // Another file came on screen.
    shown(path: string | null | undefined) {
      if (path && waiting.has(path)) tell(path);
    },
    // "Show in Finder" was pressed for `copy`.
    revealed(copy: string) {
      revealed.add(copy);
      for (const [path, waitingCopy] of waiting) if (waitingCopy === copy) waiting.delete(path);
    },
  };
};
