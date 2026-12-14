/**
 * Display formatting for numbers, sizes and durations, in the page's language (UI wording lives in
 * ui/i18n/). Every function takes the locale: none may fall back to the runtime's default, which
 * in Node is the machine's own language. Units come from `Intl.NumberFormat`, in whatever digits
 * it uses for the language.
 *
 * Sizes use binary multiples with the familiar KB/MB/GB labels (as Windows does), so a 1 GiB
 * server limit reads as "1 GB".
 */
import type { Locale } from './locale.ts';

const formats = new Map<string, Intl.NumberFormat>();

const NBSP = String.fromCodePoint(0xa0);

/** An amount and its unit never part at a line break: "59 мин", not "59" and "мин" on two lines. */
const unbroken = (text: string): string => text.replaceAll(' ', NBSP);

function numberFormat(locale: Locale, options: Intl.NumberFormatOptions): Intl.NumberFormat {
  const key = `${locale} ${JSON.stringify(options)}`;
  let format = formats.get(key);
  if (!format) {
    format = new Intl.NumberFormat(locale, options);
    formats.set(key, format);
  }
  return format;
}

/** A count, with the language's digits and grouping: "1,234", "1 234". */
export function formatNumber(n: number, locale: Locale): string {
  return numberFormat(locale, { maximumFractionDigits: 1 }).format(n);
}

/** A share as a whole percentage, in the language's digits and sign: "72%", "72 %", "٧٢٪". */
export function formatPercent(fraction: number, locale: Locale): string {
  return unbroken(
    numberFormat(locale, { style: 'percent', maximumFractionDigits: 0 }).format(fraction),
  );
}

/**
 * Arabic abbreviates units to single letters (س for an hour, د for a minute), which read as
 * cryptic; Arabic interfaces spell them out ("5 ساعات و3 دقائق", "1.5 كيلوبايت").
 */
const SPELLED_OUT: ReadonlySet<Locale> = new Set(['ar']);

const SIZE_UNITS = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte'] as const;

/**
 * CLDR writes English bytes as "byte" and kilobytes as the SI "kB" (Russian "кБ"); with binary
 * multiples, sizes show B and KB (КБ) as file managers do. Any other unit stays as Intl gives it.
 */
const SIZE_LABELS: Readonly<Record<string, string>> = { byte: 'B', kB: 'KB', кБ: 'КБ' };

export function formatBytes(bytes: number, locale: Locale): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < SIZE_UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  let rounded = unit === 0 ? bytes : value < 10 ? Math.round(value * 10) / 10 : Math.round(value);
  // Rounding can carry into the next unit (1023.9 KB → "1024 KB"); show it as 1 of the next.
  if (rounded >= 1024 && unit < SIZE_UNITS.length - 1) {
    rounded = 1;
    unit++;
  }
  const format = numberFormat(locale, {
    style: 'unit',
    unit: SIZE_UNITS[unit],
    unitDisplay: SPELLED_OUT.has(locale) ? 'long' : 'short',
    maximumFractionDigits: 1,
  });
  return unbroken(
    format
      .formatToParts(rounded)
      .map((part) => (part.type === 'unit' ? (SIZE_LABELS[part.value] ?? part.value) : part.value))
      .join(''),
  );
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

type TimeUnit = 'second' | 'minute' | 'hour' | 'day';

const lists = new Map<string, Intl.ListFormat>();

/** Amounts of time units, joined as the language joins them: "5h 3m", "5小时3分钟", "5 ч 3 мин". */
function joinUnits(parts: readonly [TimeUnit, number][], locale: Locale): string {
  const style = SPELLED_OUT.has(locale) ? 'long' : 'narrow';
  const texts = parts.map(([unit, amount]) =>
    unbroken(numberFormat(locale, { style: 'unit', unit, unitDisplay: style }).format(amount)),
  );
  const key = `${locale} ${style}`;
  let list = lists.get(key);
  if (!list) {
    list = new Intl.ListFormat(locale, { type: 'unit', style });
    lists.set(key, list);
  }
  return list.format(texts);
}

/**
 * Compact duration, at most two units: "45s", "12m", "5h", "5h 3m", "2d", "2d 4h" in English.
 * Negative values read as 0 seconds.
 */
export function formatDuration(ms: number, locale: Locale): string {
  if (!Number.isFinite(ms) || ms <= 0) return joinUnits([['second', 0]], locale);
  if (ms < MINUTE) return joinUnits([['second', Math.floor(ms / SECOND)]], locale);
  if (ms < HOUR) return joinUnits([['minute', Math.floor(ms / MINUTE)]], locale);
  const [big, small, bigMs, smallMs]: [TimeUnit, TimeUnit, number, number] =
    ms < DAY ? ['hour', 'minute', HOUR, MINUTE] : ['day', 'hour', DAY, HOUR];
  const first = Math.floor(ms / bigMs);
  const second = Math.floor((ms % bigMs) / smallMs);
  return joinUnits(
    second === 0
      ? [[big, first]]
      : [
          [big, first],
          [small, second],
        ],
    locale,
  );
}

/**
 * A whole number of days, hours or minutes, spelled out in the largest unit that divides it:
 * "1 hour", "3 days", "90 minutes"; "ساعة", "3 أيام"; "1 час", "3 дня". For expiry choices.
 */
export function formatPeriod(seconds: number, locale: Locale): string {
  const minutes = Math.round(seconds / 60);
  const [unit, amount]: [TimeUnit, number] =
    minutes % 1440 === 0
      ? ['day', minutes / 1440]
      : minutes % 60 === 0
        ? ['hour', minutes / 60]
        : ['minute', minutes];
  return unbroken(
    numberFormat(locale, { style: 'unit', unit, unitDisplay: 'long' }).format(amount),
  );
}
