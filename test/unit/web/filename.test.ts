import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { displayName } from '../../../web/src/core/filename.ts';

/** Builds a string from code points, so invisible characters stay visible in this file. */
const cp = (...points: number[]): string => String.fromCodePoint(...points);
const RLO = cp(0x202e);

describe('displayName', () => {
  test('ordinary names pass through, including non-Latin and RTL scripts', () => {
    for (const name of [
      'report.pdf',
      'Отчёт 2026.docx',
      'تقرير.pdf',
      'שלום.txt',
      '日本語 ファイル.zip',
    ]) {
      assert.equal(displayName(name, '?'), name);
    }
  });

  test('bidi overrides, embeddings, isolates and marks are removed', () => {
    assert.equal(displayName(`invoice${RLO}fdp.exe`, '?'), 'invoicefdp.exe');
    assert.equal(
      displayName(
        `${cp(0x2066)}a${cp(0x2069, 0x2067)}b${cp(0x2068)}c${cp(0x200e, 0x200f, 0x61c)}`,
        '?',
      ),
      'abc',
    );
    assert.equal(displayName(`x${cp(0x202a, 0x202b, 0x202c, 0x202d)}y`, '?'), 'xy');
  });

  test('control characters and line separators are removed', () => {
    const name = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']
      .map((letter, i) => letter + cp([0x00, 0x0a, 0x09, 0x7f, 0x85, 0x2028, 0x2029, 0x1f][i] ?? 0))
      .join('');
    assert.equal(displayName(name, '?'), 'abcdefgh');
  });

  test('surrounding space is trimmed, and an empty result falls back', () => {
    assert.equal(displayName('  name.txt  ', '?'), 'name.txt');
    assert.equal(displayName('', 'unnamed'), 'unnamed');
    assert.equal(displayName(`${RLO}${cp(0)} `, 'unnamed'), 'unnamed');
  });

  test('astral characters survive intact', () => {
    assert.equal(displayName('🎉 party.png', '?'), '🎉 party.png');
  });
});
