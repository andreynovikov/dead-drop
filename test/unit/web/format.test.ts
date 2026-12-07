import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { formatBytes, formatDuration } from '../../../web/src/core/format.ts';

describe('formatBytes', () => {
  const cases: [number, string][] = [
    [0, '0 B'],
    [1, '1 B'],
    [1023, '1023 B'],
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
    test(`${bytes} → ${text}`, () => assert.equal(formatBytes(bytes), text));
  }

  test('invalid input renders a dash', () => {
    assert.equal(formatBytes(-1), '—');
    assert.equal(formatBytes(Number.NaN), '—');
  });
});

describe('formatDuration', () => {
  const s = 1000;
  const m = 60 * s;
  const h = 60 * m;
  const d = 24 * h;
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
    test(`${ms} ms → ${text}`, () => assert.equal(formatDuration(ms), text));
  }
});
