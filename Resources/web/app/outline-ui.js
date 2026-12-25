import { getUiLocale, onUiLocaleChange } from "./i18n.js";
import { dedupeByKey, dedupeByKeyAndLocation, dedupeSections, pickCitationEntries, } from "./index-utils.js";
export const initOutlineUi = (context, deps) => {
    const { outlineEmpty, outlineModeCurrent, outlineModeProject, outlineSections, outlineTodos, outlineLabels, outlineCitations, } = context.dom;
    const modeControls = outlineModeCurrent === null || outlineModeCurrent === void 0 ? void 0 : outlineModeCurrent.parentElement;
    const outlineModeKey = "tex64.outline.mode";
    let outlineMode = "current";
    try {
        const stored = localStorage.getItem(outlineModeKey);
        if (stored === "project") {
            outlineMode = "project";
        }
    }
    catch {
        outlineMode = "current";
    }
    const filterEntriesForCurrent = (entries) => {
        const activePath = deps.getActiveFilePath();
        if (!activePath) {
            return [];
        }
        return entries.filter((entry) => entry.path === activePath);
    };
    const filterEntries = (entries) => {
        if (outlineMode === "project") {
            return entries;
        }
        return filterEntriesForCurrent(entries);
    };
    // English for every locale except Japanese: the old non-en branch served
    // machine-mangled English ("measure", "small paragraph") to all six locales.
    const resolveSectionLabels = () => getUiLocale() === "ja"
        ? ["章", "節", "小節", "項", "小項", "段落", "小段落"]
        : ["Chapter", "Section", "Subsection", "Item", "Subitem", "Paragraph", "Subparagraph"];
    const renderModeButtons = () => {
        if (outlineModeCurrent instanceof HTMLButtonElement) {
            const isActive = outlineMode === "current";
            outlineModeCurrent.setAttribute("aria-pressed", isActive ? "true" : "false");
            outlineModeCurrent.classList.toggle("is-active", isActive);
        }
        if (outlineModeProject instanceof HTMLButtonElement) {
            const isActive = outlineMode === "project";
            outlineModeProject.setAttribute("aria-pressed", isActive ? "true" : "false");
            outlineModeProject.classList.toggle("is-active", isActive);
        }
    };
    const renderOutlineList = (container, entries, kind, options = {}) => {
        container.innerHTML = "";
        if (entries.length === 0) {
            return;
        }
        entries.forEach((entry) => {
            const item = document.createElement("button");
            item.type = "button";
            item.className = "outline-item";
            if (kind) {
                item.dataset.kind = kind;
            }
            const key = document.createElement("div");
            key.textContent = entry.key;
            item.append(key);
            if (options.showLocation) {
                const meta = document.createElement("span");
                meta.className = "outline-item-meta";
                meta.textContent = entry.path ? `${entry.path}:${entry.line}` : "";
                item.append(meta);
            }
            item.addEventListener("click", () => {
                deps.onJumpToLocation(entry);
            });
            container.appendChild(item);
        });
    };
    const renderSectionList = (container, entries, options = {}) => {
        container.innerHTML = "";
        if (entries.length === 0) {
            return;
        }
        const showNumbering = options.showNumbering !== false;
        const sectionLabels = resolveSectionLabels();
        // Latin-script locales use the "Section 1.2 Title" prefix style; CJK
        // (ja/zh/ko) use the "1.2節 Title" suffix style which reads more
        // naturally in those languages.
        const LATIN_PREFIX_LOCALES = new Set(["en", "de", "fr", "es"]);
        const isLatinStyle = LATIN_PREFIX_LOCALES.has(getUiLocale());
        const baseLevelsByPath = new Map();
        if (showNumbering) {
            entries.forEach((entry) => {
                var _a;
                const state = (_a = baseLevelsByPath.get(entry.path)) !== null && _a !== void 0 ? _a : {
                    hasChapter: false,
                    minSectionOrLowerLevel: Number.POSITIVE_INFINITY,
                    hasNonPart: false,
                };
                if (entry.level === 2) {
                    state.hasChapter = true;
                }
                if (entry.level >= 3 && entry.level < state.minSectionOrLowerLevel) {
                    state.minSectionOrLowerLevel = entry.level;
                }
                if (entry.level !== 1) {
                    state.hasNonPart = true;
                }
                baseLevelsByPath.set(entry.path, state);
            });
        }
        const stateByPath = new Map();
        const getStateForPath = (path) => {
            var _a, _b, _c;
            const existing = stateByPath.get(path);
            if (existing) {
                return existing;
            }
            const baseInfo = baseLevelsByPath.get(path);
            const hasChapter = (_a = baseInfo === null || baseInfo === void 0 ? void 0 : baseInfo.hasChapter) !== null && _a !== void 0 ? _a : false;
            const minSectionOrLowerLevel = (_b = baseInfo === null || baseInfo === void 0 ? void 0 : baseInfo.minSectionOrLowerLevel) !== null && _b !== void 0 ? _b : Number.POSITIVE_INFINITY;
            const hasNonPart = (_c = baseInfo === null || baseInfo === void 0 ? void 0 : baseInfo.hasNonPart) !== null && _c !== void 0 ? _c : false;
            const baseLevel = hasChapter
                ? 2
                : Number.isFinite(minSectionOrLowerLevel)
                    ? minSectionOrLowerLevel
                    : 2;
            const countPart = !hasNonPart;
            const state = {
                baseLevel,
                labelOffset: Math.max(baseLevel - 2, 0),
                countPart,
                counters: new Array(8).fill(0),
            };
            stateByPath.set(path, state);
            return state;
        };
        entries.forEach((entry) => {
            var _a, _b, _c;
            let prefix = "";
            const state = showNumbering ? getStateForPath(entry.path) : null;
            const depth = showNumbering
                ? Math.max(entry.level - ((_a = state === null || state === void 0 ? void 0 : state.baseLevel) !== null && _a !== void 0 ? _a : 0), 0)
                : entry.level;
            if (showNumbering) {
                const shouldCount = state.countPart || entry.level >= state.baseLevel;
                if (shouldCount) {
                    state.counters[depth] = ((_b = state.counters[depth]) !== null && _b !== void 0 ? _b : 0) + 1;
                    for (let i = depth + 1; i < state.counters.length; i += 1) {
                        state.counters[i] = 0;
                    }
                }
                const numberParts = state.counters
                    .slice(0, depth + 1)
                    .filter((value) => value > 0);
                if (numberParts.length > 0) {
                    const label = (_c = sectionLabels[Math.max(depth + state.labelOffset, 0)]) !== null && _c !== void 0 ? _c : "section";
                    prefix = isLatinStyle
                        ? `${label} ${numberParts.join(".")} `
                        : `${numberParts.join(".")}${label} `;
                }
            }
            const item = document.createElement("button");
            item.type = "button";
            item.className = "outline-item";
            item.dataset.kind = "section";
            item.style.paddingLeft = `${8 + depth * 12}px`;
            const title = document.createElement("div");
            title.textContent = `${prefix}${entry.title}`;
            title.setAttribute("data-no-i18n", "");
            item.append(title);
            if (options.showLocation) {
                const meta = document.createElement("span");
                meta.className = "outline-item-meta";
                meta.textContent = `${entry.path}:${entry.line}`;
                item.append(meta);
            }
            item.addEventListener("click", () => {
                deps.onJumpToSection(entry);
            });
            container.appendChild(item);
        });
    };
    const render = () => {
        if (!(outlineLabels instanceof HTMLElement) ||
            !(outlineCitations instanceof HTMLElement) ||
            !(outlineSections instanceof HTMLElement) ||
            !(outlineTodos instanceof HTMLElement)) {
            return;
        }
        if (modeControls) {
            const current = deps.getActiveFilePath();
            modeControls.hidden = !deps.getWorkspaceFiles().some(path => path !== current && /\.tex$/i.test(path));
        }
        const sectionEntries = dedupeSections(filterEntries(deps.getIndexSections()));
        const todoEntries = dedupeByKeyAndLocation(filterEntries(deps.getIndexTodos()));
        const labelEntries = dedupeByKey(filterEntries(deps.getIndexLabels()));
        const citationEntries = pickCitationEntries(filterEntries(deps.getIndexCitations()));
        const showLocation = outlineMode === "project";
        renderSectionList(outlineSections, sectionEntries, {
            showLocation,
            showNumbering: outlineMode === "current",
        });
        renderOutlineList(outlineTodos, todoEntries, "todo", { showLocation });
        renderOutlineList(outlineLabels, labelEntries, undefined, { showLocation });
        renderOutlineList(outlineCitations, citationEntries, undefined, { showLocation });
        if (outlineEmpty instanceof HTMLElement) {
            const hasItems = sectionEntries.length > 0 ||
                todoEntries.length > 0 ||
                labelEntries.length > 0 ||
                citationEntries.length > 0;
            outlineEmpty.classList.toggle("is-hidden", hasItems);
            if (!hasItems) {
                outlineEmpty.textContent =
                    deps.getWorkspaceRootKey() === null
                        // For en, show the slightly more terse "No workspace selected.";
                        // for other locales the dictionary key is "No workspace is selected.".
                        ? (getUiLocale() === "en" ? "No workspace selected." : "No workspace is selected.")
                        : outlineMode === "current" && deps.getActiveFilePath() === null
                            ? "No file selected."
                            : "No index entries found.";
            }
        }
    };
    onUiLocaleChange(() => {
        renderModeButtons();
        render();
    });
    if (outlineModeCurrent instanceof HTMLButtonElement) {
        outlineModeCurrent.addEventListener("click", () => {
            outlineMode = "current";
            try {
                localStorage.setItem(outlineModeKey, outlineMode);
            }
            catch {
                // ignore
            }
            renderModeButtons();
            render();
        });
    }
    if (outlineModeProject instanceof HTMLButtonElement) {
        outlineModeProject.addEventListener("click", () => {
            outlineMode = "project";
            try {
                localStorage.setItem(outlineModeKey, outlineMode);
            }
            catch {
                // ignore
            }
            renderModeButtons();
            render();
        });
    }
    renderModeButtons();
    return { render };
};
