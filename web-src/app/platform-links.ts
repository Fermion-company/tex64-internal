export const TEX64_WEB_BASE_URL = "https://tex64.com";

// tex64.com serves these path prefixes in every UI language under /{locale}
// (de, es, fr, ja, ko, zh). Everything else (e.g. /pricing, /releases,
// /feedback) exists only at the root and is served in English.
const LOCALIZED_PREFIXES = ["/terms", "/privacy", "/legal", "/download", "/docs"] as const;

const isLocalizablePath = (path: string): boolean =>
  LOCALIZED_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));

// Build an absolute tex64.com URL, routing to the localized variant when the
// site has one for the given locale; otherwise the root (English) path.
export const tex64Url = (path: string, locale = "en"): string => {
  const clean = path.startsWith("/") ? path : `/${path}`;
  const localePrefix = locale && locale !== "en" && isLocalizablePath(clean) ? `/${locale}` : "";
  return `${TEX64_WEB_BASE_URL}${localePrefix}${clean}`;
};

// The help item on a save that did not finish (tex64-internal #135): a
// question on the FAQ page. The docs pages are localized; the anchor is the
// item's id on the page.
export const INTERRUPTED_SAVE_HELP_PATH = "/docs/faq#interrupted-save";

export const TEX64_LINKS = {
  pricing: tex64Url("/pricing"),
  download: tex64Url("/download"),
  docsTexDistribution: tex64Url("/docs/tex-distribution"),
} as const;
