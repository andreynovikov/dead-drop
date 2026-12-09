/**
 * The page's language (decision 22): the first of the browser's languages that we have, English
 * when none matches. Chosen in the page from `navigator.languages` (the list the browser also sends
 * as Accept-Language), so the server, its caches and nginx never negotiate anything, and nothing
 * about the language is sent, stored or logged.
 */

/** The languages the page speaks, as BCP 47 tags (`<html lang>`, and every `Intl` call). */
export const LOCALES = ['en', 'es', 'zh-Hans', 'ar', 'ru'] as const;
export type Locale = (typeof LOCALES)[number];

export const DEFAULT_LOCALE: Locale = 'en';

/** Chinese regions whose readers use Traditional characters, which we don't have. */
const TRADITIONAL_REGIONS: ReadonlySet<string> = new Set(['TW', 'HK', 'MO']);

/** Our language for one tag, or null. Region and case don't matter; a malformed tag is null. */
function localeOf(tag: string): Locale | null {
  let parsed: Intl.Locale;
  try {
    parsed = new Intl.Locale(tag);
  } catch {
    return null; // not a well-formed tag ("*", "", "en_US"…)
  }
  switch (parsed.language) {
    case 'en':
    case 'es':
    case 'ar':
    case 'ru':
      return parsed.language;
    case 'zh':
      // zh-Hant-* is Traditional whatever the region; zh-Hans-* is Simplified whatever the region;
      // without a script, the region decides (zh-TW, zh-HK, zh-MO are Traditional).
      if (parsed.script === 'Hant') return null;
      if (parsed.script === 'Hans') return 'zh-Hans';
      return parsed.region !== undefined && TRADITIONAL_REGIONS.has(parsed.region)
        ? null
        : 'zh-Hans';
    default:
      return null;
  }
}

/** The first of `languages` (most preferred first) that we have, or English. */
export function pickLocale(languages: readonly unknown[]): Locale {
  for (const tag of languages) {
    if (typeof tag !== 'string') continue;
    const locale = localeOf(tag);
    if (locale !== null) return locale;
  }
  return DEFAULT_LOCALE;
}

/** Arabic is written right to left; the others left to right. */
export function directionOf(locale: Locale): 'ltr' | 'rtl' {
  return locale === 'ar' ? 'rtl' : 'ltr';
}
