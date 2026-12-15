/**
 * The five languages' strings (web/src/ui/i18n/): the type check proves each has every string in
 * the right shape; these tests check what types can't. Every plural form a language's rules use,
 * every parameter shown, names isolated where the page draws them, nothing left in English.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  formatBytes,
  formatDuration,
  formatNumber,
  formatPeriod,
} from '../../../web/src/core/format.ts';
import { LOCALES, type Locale } from '../../../web/src/core/locale.ts';
import { ar } from '../../../web/src/ui/i18n/ar.ts';
import { en, type Messages } from '../../../web/src/ui/i18n/en.ts';
import { es } from '../../../web/src/ui/i18n/es.ts';
import { ru } from '../../../web/src/ui/i18n/ru.ts';
import { FSI, isolate, PDI, plural } from '../../../web/src/ui/i18n/text.ts';
import { zhHans } from '../../../web/src/ui/i18n/zh-Hans.ts';

const LANGUAGES: Readonly<Record<Locale, Messages>> = { en, es, 'zh-Hans': zhHans, ar, ru };

/** A name in two scripts, as a file might be called. */
const NAME = 'تقرير Q3 report.pdf';
const MiB = 1024 * 1024;

/**
 * Sample arguments for a string function: `name` is drawn in a sentence (isolated); `label` goes
 * into an aria-label (as it is); the others are numbers the text must show, formatted.
 */
type Sample =
  | { readonly name: string }
  | { readonly label: string }
  | { readonly count: number }
  | { readonly bytes: number }
  | { readonly ms: number }
  | { readonly minutes: number }
  | { readonly period: number }
  | { readonly waitSeconds: number };

type FunctionKey = {
  [K in keyof Messages]: Messages[K] extends (...args: never[]) => string ? K : never;
}[keyof Messages];

// Counts of 7 and 50 take a numeral in every language (Arabic: few and many; Russian: many).
const SAMPLES: Readonly<Record<FunctionKey, readonly Sample[]>> = {
  dropUsage: [{ count: 7 }, { bytes: 1.5 * MiB }, { count: 50 }],
  lockedIdle: [{ minutes: 15 }],
  pictureSavedAs: [{ name: 'IMG_20261214_153012.png' }],
  fileSize: [{ bytes: 2.1 * MiB }],
  expiresIn: [{ ms: 5 * 3_600_000 + 3 * 60_000 }],
  downloadFile: [{ label: NAME }],
  cancelDownload: [{ label: NAME }],
  deleteFile: [{ label: NAME }],
  saveAgainFile: [{ label: NAME }],
  dismissFile: [{ label: NAME }],
  downloadProgress: [{ bytes: 1.5 * MiB }, { bytes: 20 * 1024 ** 3 }],
  downloadedBurned: [{ name: NAME }],
  blobWarnBody: [{ bytes: 300 * MiB }],
  deleteTitle: [{ name: NAME }],
  deleteAllBody: [{ count: 7 }],
  deleted: [{ name: NAME }],
  deletedAll: [{ count: 50 }],
  keyOk: [{ bytes: 20 * 1024 ** 3 }],
  ttlOption: [{ period: 3 * 86_400 }],
  maxFileSize: [{ bytes: 1024 ** 3 }],
  uploadProgress: [{ bytes: 840 * 1024 }, { bytes: 2.1 * MiB }],
  retryUpload: [{ label: NAME }],
  cancelUpload: [{ label: NAME }],
  rateLimitedFor: [{ waitSeconds: 150 }],
  operatorRunBy: [{ name: 'شركة Müller & Partner' }],
};

const argOf = (sample: Sample): string | number => {
  if ('name' in sample) return sample.name;
  if ('label' in sample) return sample.label;
  if ('count' in sample) return sample.count;
  if ('bytes' in sample) return sample.bytes;
  if ('ms' in sample) return sample.ms;
  if ('minutes' in sample) return sample.minutes;
  if ('period' in sample) return sample.period;
  return sample.waitSeconds;
};

/** What the text must contain for one argument. */
const shownAs = (sample: Sample, locale: Locale): string => {
  if ('name' in sample) return isolate(sample.name);
  if ('label' in sample) return sample.label;
  if ('count' in sample) return formatNumber(sample.count, locale);
  if ('bytes' in sample) return formatBytes(sample.bytes, locale);
  if ('ms' in sample) return formatDuration(sample.ms, locale);
  if ('minutes' in sample) return formatPeriod(sample.minutes * 60, locale);
  if ('period' in sample) return formatPeriod(sample.period, locale);
  return formatDuration(sample.waitSeconds * 1000, locale);
};

const call = (messages: Messages, key: FunctionKey): string => {
  const fn = messages[key] as (...args: (string | number)[]) => string;
  return fn(...SAMPLES[key].map(argOf));
};

/** Every text of a language, by a dotted key: strings as they are, functions with samples. */
function texts(messages: Messages): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(messages)) {
    if (typeof value === 'string') out.set(key, value);
    else if (typeof value === 'function') out.set(key, call(messages, key as FunctionKey));
    else if (key === 'plurals') {
      for (const [name, forms] of Object.entries(value)) out.set(`plurals.${name}`, forms.other);
    } else {
      for (const [code, text] of Object.entries(value)) out.set(`${key}.${code}`, String(text));
    }
  }
  return out;
}

/** Same in every language: the brand, the key's prefix, and a size, which is only formatting. */
const SAME_AS_ENGLISH: ReadonlySet<string> = new Set(['appName', 'keyPlaceholder', 'fileSize']);

for (const locale of LOCALES) {
  const messages = LANGUAGES[locale];

  describe(`strings: ${locale}`, () => {
    test('a form for every plural category its rules list, and no other', () => {
      const categories = new Intl.PluralRules(locale).resolvedOptions().pluralCategories;
      for (const [name, forms] of Object.entries(messages.plurals)) {
        assert.deepEqual(Object.keys(forms).sort(), [...categories].sort(), `plurals.${name}`);
      }
    });

    test('a plural form shows its number, unless one number is all it ever means', () => {
      const rules = new Intl.PluralRules(locale);
      const numbersOf = new Map<string, number[]>();
      for (let n = 0; n <= 1000; n++) {
        const category = rules.select(n);
        numbersOf.set(category, [...(numbersOf.get(category) ?? []), n]);
      }
      for (const [name, forms] of Object.entries(messages.plurals)) {
        for (const [category, numbers] of numbersOf) {
          if (numbers.length === 1) continue; // Arabic zero, one and two say their number in words
          for (const n of numbers.slice(0, 30)) {
            const text = plural(locale, n, forms);
            assert.ok(
              text.includes(formatNumber(n, locale)),
              `plurals.${name} (${category}) for ${n}: ${text}`,
            );
          }
        }
      }
    });

    test('every string function shows each of its arguments; drawn names are isolated', () => {
      for (const key of Object.keys(SAMPLES) as FunctionKey[]) {
        const text = call(messages, key);
        for (const sample of SAMPLES[key]) {
          const expected = shownAs(sample, locale);
          assert.ok(text.includes(expected), `${key}: ${JSON.stringify(text)} lacks ${expected}`);
        }
        // An aria-label is never drawn, so nothing in it needs isolating.
        if (SAMPLES[key].some((s) => 'label' in s)) {
          assert.ok(!text.includes(FSI) && !text.includes(PDI), `${key} isolates a label`);
        }
      }
    });

    test('no text is empty or padded with spaces', () => {
      for (const [key, text] of texts(messages)) {
        assert.ok(text.length > 0, key);
        assert.equal(text, text.trim(), key);
      }
    });

    if (locale !== 'en') {
      test('nothing is left in English', () => {
        const english = texts(en);
        for (const [key, text] of texts(messages)) {
          if (SAME_AS_ENGLISH.has(key)) continue;
          assert.notEqual(text, english.get(key), `${key} is the English text`);
        }
      });
    }
  });
}

test('every function key has samples, and only those', () => {
  const functions = Object.entries(en)
    .filter(([, value]) => typeof value === 'function')
    .map(([key]) => key)
    .sort();
  assert.deepEqual(Object.keys(SAMPLES).sort(), functions);
});
