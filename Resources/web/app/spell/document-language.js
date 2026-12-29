// The language a document says it is written in: babel's main language,
// polyglossia's default language, or a language given to the class. "other" is
// a Latin-script language no bundled dictionary covers: its words must not be
// marked as misspelled English.
const LANGUAGES = new Map();
const add = (locale, names) => names.split(" ").forEach((name) => LANGUAGES.set(name, locale));
add("en", "english american usenglish british ukenglish canadian australian newzealand");
add("de", "german ngerman austrian naustrian swissgerman nswissgerman");
add("es", "spanish mexican");
add("other", "french francais acadian canadien italian portuguese portuges brazilian brazil dutch danish " +
    "swedish norsk nynorsk norwegian finnish icelandic polish czech slovak slovene slovenian croatian " +
    "hungarian magyar romanian turkish catalan galician basque latin estonian latvian lithuanian albanian " +
    "irish welsh esperanto indonesian malay vietnamese afrikaans breton");
const fromOptions = (options) => {
    var _a, _b;
    let last = null;
    for (const option of options.split(",")) {
        const [name, value] = option.split("=").map((part) => part.trim().toLowerCase());
        // `main=french` wins over the order of the other options
        if (name === "main" && value && LANGUAGES.has(value))
            return (_a = LANGUAGES.get(value)) !== null && _a !== void 0 ? _a : null;
        if (value === undefined && LANGUAGES.has(name))
            last = (_b = LANGUAGES.get(name)) !== null && _b !== void 0 ? _b : null;
    }
    return last;
};
export const documentLanguage = (text) => {
    var _a, _b, _c, _d, _e;
    const body = text.indexOf("\\begin{document}");
    const preamble = (body >= 0 ? text.slice(0, body) : text.slice(0, 50000))
        .replace(/(^|[^\\])%[^\n]*/g, "$1");
    const polyglossia = /\\set(?:default|main)language\s*(?:\[[^\]]*\])?\s*\{\s*([A-Za-z]+)\s*\}/.exec(preamble);
    if (polyglossia)
        return (_a = LANGUAGES.get(polyglossia[1].toLowerCase())) !== null && _a !== void 0 ? _a : null;
    const classOptions = (_c = (_b = /\\documentclass\s*\[([^\]]*)\]/.exec(preamble)) === null || _b === void 0 ? void 0 : _b[1]) !== null && _c !== void 0 ? _c : "";
    const babel = /\\(?:usepackage|RequirePackage)\s*(?:\[([^\]]*)\])?\s*\{[^}]*\bbabel\b[^}]*\}/.exec(preamble);
    return (_e = (babel ? fromOptions((_d = babel[1]) !== null && _d !== void 0 ? _d : "") : null)) !== null && _e !== void 0 ? _e : fromOptions(classOptions);
};
