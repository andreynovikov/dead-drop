/**
 * The page's language and its strings (decision 22). The page follows the browser's language list
 * on every load: no switcher, nothing remembered. Call sites read `strings`.
 */
import { directionOf, type Locale, pickLocale } from '../../core/locale.ts';
import { ar } from './ar.ts';
import { en, type Messages } from './en.ts';
import { es } from './es.ts';
import { ru } from './ru.ts';
import { zhHans } from './zh-Hans.ts';

const MESSAGES: Readonly<Record<Locale, Messages>> = { en, es, 'zh-Hans': zhHans, ar, ru };

/** The first of the browser's languages that we have, English when none matches. */
const locale: Locale = pickLocale([...navigator.languages, navigator.language]);

export const strings: Messages = MESSAGES[locale];

/**
 * Sets `<html lang>` (`zh-Hans` also makes browsers draw Chinese rather than Japanese glyph forms)
 * and `dir`. Runs before the first render, so the page never lays out in the wrong direction.
 */
export function applyLocale(root: HTMLElement): void {
  root.lang = locale;
  root.dir = directionOf(locale);
}
