import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { formatBytes, parseBytes, parseDuration } from '../../../server/lib/units.ts';

describe('parseBytes', () => {
  const ok: [string, number][] = [
    ['0', 0],
    ['1024', 1024],
    ['1KB', 1000],
    ['1kib', 1024],
    ['500MiB', 500 * 1024 ** 2],
    ['1.5GiB', 1.5 * 1024 ** 3],
    ['5GB', 5e9],
    [' 2 TiB ', 2 * 1024 ** 4],
    ['10b', 10],
  ];
  for (const [text, bytes] of ok)
    test(`${JSON.stringify(text)} → ${bytes}`, () => assert.equal(parseBytes(text), bytes));

  for (const text of ['', 'GiB', '-1', '1.5', '0.3KiB', '1PB', '1 2', '1e9', '9007199254740993']) {
    test(`rejects ${JSON.stringify(text)}`, () =>
      assert.throws(() => parseBytes(text), RangeError));
  }
});

describe('parseDuration', () => {
  const ok: [string, number][] = [
    ['250ms', 250],
    ['90s', 90_000],
    ['5m', 300_000],
    ['1h', 3_600_000],
    ['1.5h', 5_400_000],
    ['7d', 604_800_000],
    ['7D', 604_800_000],
  ];
  for (const [text, ms] of ok)
    test(`${JSON.stringify(text)} → ${ms}`, () => assert.equal(parseDuration(text), ms));

  for (const text of ['7', '', '1w', '-1h', 'h', '0.5ms']) {
    test(`rejects ${JSON.stringify(text)}`, () =>
      assert.throws(() => parseDuration(text), RangeError));
  }
});

describe('formatBytes', () => {
  const cases: [number, string][] = [
    [0, '0 B'],
    [1023, '1023 B'],
    [1024, '1 KiB'],
    [1536, '1.5 KiB'],
    [100 * 1024 ** 2, '100 MiB'],
    [5 * 1024 ** 3, '5 GiB'],
    [1.25 * 1024 ** 3, '1.3 GiB'],
    [3 * 1024 ** 5, '3072 TiB'],
  ];
  for (const [bytes, text] of cases)
    test(`${bytes} → ${text}`, () => assert.equal(formatBytes(bytes), text));
});
