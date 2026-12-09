/** Tools the language modules share: plural forms and bidi isolation. */
import { formatNumber } from '../../core/format.ts';
import type { Locale } from '../../core/locale.ts';

/**
 * A text in each plural form a language has (`Intl.PluralRules` categories: Russian has four,
 * Arabic six), `other` always. `#` stands for the number, in the language's digits; a form may
 * leave it out ("ملف واحد", one file).
 */
export type PluralForms = { readonly other: string } & {
  readonly [category in Exclude<Intl.LDMLPluralRule, 'other'>]?: string;
};

const rules = new Map<Locale, Intl.PluralRules>();

/** The form of `forms` that `n` takes in `locale`, with `#` replaced by the number. */
export function plural(locale: Locale, n: number, forms: PluralForms): string {
  let rule = rules.get(locale);
  if (!rule) {
    rule = new Intl.PluralRules(locale);
    rules.set(locale, rule);
  }
  const form = forms[rule.select(n)] ?? forms.other;
  return form.replace('#', formatNumber(n, locale));
}

export const FSI = String.fromCodePoint(0x2068);
export const PDI = String.fromCodePoint(0x2069);

/**
 * Wraps text from the user (a file name) for a sentence the page draws: first strong isolate …
 * pop directional isolate, so an Arabic name in an English sentence, or a Latin one in an Arabic
 * sentence, keeps its own direction and can't reorder the words around it. Labels that are
 * never drawn (`aria-label`) take names as they are: a screen reader reads them in order anyway.
 */
export function isolate(text: string): string {
  return `${FSI}${text}${PDI}`;
}
