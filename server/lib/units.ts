/** Parsers for human-friendly config values: sizes ("1GiB", "500MB", "1024") and durations ("7d"). */

const SIZE_UNITS: Readonly<Record<string, number>> = {
  b: 1,
  kb: 1000,
  mb: 1000 ** 2,
  gb: 1000 ** 3,
  tb: 1000 ** 4,
  kib: 1024,
  mib: 1024 ** 2,
  gib: 1024 ** 3,
  tib: 1024 ** 4,
};

const DURATION_UNITS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

const NUMBER_WITH_UNIT = /^(\d+(?:\.\d+)?)\s*([a-z]*)$/i;

/** Bytes. A bare integer means bytes; KB/MB/GB are decimal, KiB/MiB/GiB binary. */
export function parseBytes(text: string): number {
  const match = NUMBER_WITH_UNIT.exec(text.trim());
  if (!match) throw new RangeError(`not a size: "${text}"`);
  const [, num = '', unit = ''] = match;
  const factor = SIZE_UNITS[unit.toLowerCase() || 'b'];
  if (factor === undefined) throw new RangeError(`unknown size unit in "${text}"`);
  const bytes = Number(num) * factor;
  if (!Number.isSafeInteger(bytes))
    throw new RangeError(`size is not a whole number of bytes: "${text}"`);
  return bytes;
}

/** Milliseconds. A unit is required (ms, s, m, h, d) so "7" can't be misread. */
export function parseDuration(text: string): number {
  const match = NUMBER_WITH_UNIT.exec(text.trim());
  if (!match) throw new RangeError(`not a duration: "${text}"`);
  const [, num = '', unit = ''] = match;
  const factor = DURATION_UNITS[unit.toLowerCase()];
  if (factor === undefined)
    throw new RangeError(`duration needs a unit (ms, s, m, h, d): "${text}"`);
  const ms = Number(num) * factor;
  if (!Number.isSafeInteger(ms))
    throw new RangeError(`duration is not a whole number of ms: "${text}"`);
  return ms;
}

const IEC = ['B', 'KiB', 'MiB', 'GiB', 'TiB'] as const;

/** "0 B", "512 B", "1.5 MiB", "5 GiB": for operator output, not parsing round trips. */
export function formatBytes(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < IEC.length - 1) {
    value /= 1024;
    unit++;
  }
  const text = unit === 0 || value >= 100 ? value.toFixed(0) : value.toFixed(1).replace(/\.0$/, '');
  return `${text} ${IEC[unit]}`;
}
