// "The last save did not finish": a save was interrupted and the file changed
// by another app before TeX64 could settle it, so the host kept what that save
// was writing (project-file-writes.cjs). The editor says so once per launch
// for each such copy, while the file it belongs to is the one on screen; a
// file opened behind another tab waits until it is shown. Opening a file with
// nothing kept says nothing.
export const createKeptCopyNotices = (deps) => {
    const told = new Set();
    const waiting = new Map();
    const tell = (path) => {
        var _a;
        const copies = ((_a = waiting.get(path)) !== null && _a !== void 0 ? _a : []).filter((copy) => !told.has(copy));
        if (!copies.length) {
            waiting.delete(path);
            return;
        }
        waiting.set(path, copies);
        if (deps.activePath() !== path)
            return;
        if (!deps.show(path, copies[0]))
            return;
        for (const copy of copies)
            told.add(copy);
        waiting.delete(path);
    };
    return {
        // The host's answer to opening `path`: the copies kept for it, if any.
        opened(path, copies) {
            if (!path)
                return;
            const named = Array.isArray(copies) ? copies.filter((copy) => typeof copy === "string" && copy !== "") : [];
            if (!named.length) {
                waiting.delete(path);
                return;
            }
            waiting.set(path, named);
            tell(path);
        },
        // Another file came on screen.
        shown(path) {
            if (path && waiting.has(path))
                tell(path);
        },
    };
};
