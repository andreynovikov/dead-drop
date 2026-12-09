import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  formatBytes,
  formatDuration,
  formatNumber,
  formatPeriod,
} from '../../../web/src/core/format.ts';
import type { Locale } from '../../../web/src/core/locale.ts';

/** Intl separates groups and units with no-break spaces (U+00A0, U+202F); compare them as spaces. */
const plain = (text: string): string => text.replace(/[  ]/g, ' ');

const s = 1000;
const m = 60 * s;
const h = 60 * m;
const d = 24 * h;

describe('formatBytes', () => {
  const cases: [number, string][] = [
    [0, '0 B'],
    [1, '1 B'],
    [1023, '1,023 B'],
    [1024, '1 KB'],
    [1536, '1.5 KB'],
    [840 * 1024, '840 KB'],
    [1024 * 1024 - 1, '1 MB'],
    [2.1 * 1024 * 1024, '2.1 MB'],
    [1024 ** 3, '1 GB'],
    [20 * 1024 ** 3, '20 GB'],
    [5 * 1024 ** 4, '5 TB'],
  ];
  for (const [bytes, text] of cases) {
    test(`${bytes} → ${text}`, () => assert.equal(plain(formatBytes(bytes, 'en')), text));
  }

  test('invalid input renders a dash', () => {
    assert.equal(formatBytes(-1, 'en'), '—');
    assert.equal(formatBytes(Number.NaN, 'ru'), '—');
  });

  test('each language: binary multiples, its own decimal mark and units', () => {
    const sizes = [1023, 1536, 2.1 * 1024 * 1024, 20 * 1024 ** 3];
    const expected: Record<Locale, string[]> = {
      en: ['1,023 B', '1.5 KB', '2.1 MB', '20 GB'],
      es: ['1023 B', '1,5 KB', '2,1 MB', '20 GB'],
      'zh-Hans': ['1,023 B', '1.5 KB', '2.1 MB', '20 GB'],
      // Spelled out: CLDR's Arabic abbreviations are single letters.
      ar: ['1,023 بايت', '1.5 كيلوبايت', '2.1 ميغابايت', '20 غيغابايت'],
      ru: ['1 023 Б', '1,5 КБ', '2,1 МБ', '20 ГБ'],
    };
    for (const [locale, texts] of Object.entries(expected) as [Locale, string[]][]) {
      assert.deepEqual(
        sizes.map((b) => plain(formatBytes(b, locale))),
        texts,
        locale,
      );
    }
  });
});

describe('formatDuration', () => {
  const cases: [number, string][] = [
    [-5, '0s'],
    [0, '0s'],
    [45 * s, '45s'],
    [12 * m + 30 * s, '12m'],
    [5 * h, '5h'],
    [5 * h + 3 * m, '5h 3m'],
    [2 * d, '2d'],
    [2 * d + 4 * h + 59 * m, '2d 4h'],
  ];
  for (const [ms, text] of cases) {
    test(`${ms} ms → ${text}`, () => assert.equal(plain(formatDuration(ms, 'en')), text));
  }

  test('each language joins two units its own way', () => {
    const expected: Record<Locale, [string, string]> = {
      en: ['12m', '5h 3m'],
      es: ['12min', '5h 3min'],
      'zh-Hans': ['12分钟', '5小时3分钟'],
      ar: ['12 دقيقة', '5 ساعات و3 دقائق'],
      ru: ['12 мин', '5 ч 3 мин'],
    };
    for (const [locale, texts] of Object.entries(expected) as [Locale, [string, string]][]) {
      assert.deepEqual(
        [12 * m, 5 * h + 3 * m].map((ms) => plain(formatDuration(ms, locale))),
        texts,
        locale,
      );
    }
  });
});

describe('formatPeriod', () => {
  test('the largest whole unit, spelled out', () => {
    const periods = [3600, 7200, 86400, 3 * 86400, 5400];
    const expected: Record<Locale, string[]> = {
      en: ['1 hour', '2 hours', '1 day', '3 days', '90 minutes'],
      es: ['1 hora', '2 horas', '1 día', '3 días', '90 minutos'],
      'zh-Hans': ['1小时', '2小时', '1天', '3天', '90分钟'],
      // One and two take no numeral: the dual says it.
      ar: ['ساعة', 'ساعتان', 'يوم', '3 أيام', '90 دقيقة'],
      ru: ['1 час', '2 часа', '1 день', '3 дня', '90 минут'],
    };
    for (const [locale, texts] of Object.entries(expected) as [Locale, string[]][]) {
      assert.deepEqual(
        periods.map((p) => plain(formatPeriod(p, locale))),
        texts,
        locale,
      );
    }
  });
});

test('an amount never parts from its unit at a line break (no-break spaces)', () => {
  const locales: Locale[] = ['en', 'es', 'zh-Hans', 'ar', 'ru'];
  for (const locale of locales) {
    for (const text of [
      formatBytes(1023, locale),
      formatBytes(1536, locale),
      formatDuration(59 * m, locale),
      formatPeriod(3 * 86_400, locale),
    ]) {
      assert.ok(!text.includes(' '), `${locale}: ${JSON.stringify(text)}`);
    }
    // Between two units, a line may break: "5 ч" / "3 мин".
    const two = formatDuration(5 * h + 3 * m, locale);
    assert.equal(two.split(' ').length, locale === 'zh-Hans' ? 1 : 2, `${locale}: ${two}`);
  }
});

describe('formatNumber', () => {
  test('groups digits as the language does, whatever the machine’s locale', () => {
    assert.equal(formatNumber(1234, 'en'), '1,234');
    assert.equal(plain(formatNumber(1234, 'ru')), '1 234');
    assert.equal(formatNumber(1234, 'es'), '1234');
  });
});
