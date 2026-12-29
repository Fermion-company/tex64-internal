// The language a document says it is written in: babel's main language,
// polyglossia's default language, or a language given to the class. "other" is
// a Latin-script language no bundled dictionary covers: its words must not be
// marked as misspelled English.

export type SpellLocale = "en" | "de" | "es";
export type DocumentLanguage = SpellLocale | "other" | null;

const LANGUAGES = new Map<string, SpellLocale | "other">();
const add = (locale: SpellLocale | "other", names: string) =>
  names.split(" ").forEach((name) => LANGUAGES.set(name, locale));
add("en", "english american usenglish british ukenglish canadian australian newzealand");
add("de", "german ngerman austrian naustrian swissgerman nswissgerman");
add("es", "spanish mexican");
add("other", "french francais acadian canadien italian portuguese portuges brazilian brazil dutch danish " +
  "swedish norsk nynorsk norwegian finnish icelandic polish czech slovak slovene slovenian croatian " +
  "hungarian magyar romanian turkish catalan galician basque latin estonian latvian lithuanian albanian " +
  "irish welsh esperanto indonesian malay vietnamese afrikaans breton");

const fromOptions = (options: string): DocumentLanguage => {
  let last: DocumentLanguage = null;
  for (const option of options.split(",")) {
    const [name, value] = option.split("=").map((part) => part.trim().toLowerCase());
    // `main=french` wins over the order of the other options
    if (name === "main" && value && LANGUAGES.has(value)) return LANGUAGES.get(value) ?? null;
    if (value === undefined && LANGUAGES.has(name)) last = LANGUAGES.get(name) ?? null;
  }
  return last;
};

export const documentLanguage = (text: string): DocumentLanguage => {
  const body = text.indexOf("\\begin{document}");
  const preamble = (body >= 0 ? text.slice(0, body) : text.slice(0, 50_000))
    .replace(/(^|[^\\])%[^\n]*/g, "$1");
  const polyglossia =
    /\\set(?:default|main)language\s*(?:\[[^\]]*\])?\s*\{\s*([A-Za-z]+)\s*\}/.exec(preamble);
  if (polyglossia) return LANGUAGES.get(polyglossia[1].toLowerCase()) ?? null;
  const classOptions = /\\documentclass\s*\[([^\]]*)\]/.exec(preamble)?.[1] ?? "";
  const babel =
    /\\(?:usepackage|RequirePackage)\s*(?:\[([^\]]*)\])?\s*\{[^}]*\bbabel\b[^}]*\}/.exec(preamble);
  return (babel ? fromOptions(babel[1] ?? "") : null) ?? fromOptions(classOptions);
};
