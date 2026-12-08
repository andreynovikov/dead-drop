import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { contentDisposition, displayName, safeFileName } from '../../../web/src/core/filename.ts';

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

  test('lone surrogates (which JSON can carry) become U+FFFD; pairs stay', () => {
    const high = String.fromCharCode(0xd83c);
    const low = String.fromCharCode(0xdf89);
    const replacement = cp(0xfffd);
    assert.equal(displayName(`a${high}b.txt`, '?'), `a${replacement}b.txt`);
    assert.equal(displayName(`a${low}b.txt`, '?'), `a${replacement}b.txt`);
    // Reversed, they are two lone surrogates; in order, one astral character.
    assert.equal(displayName(`${low}${high}.txt`, '?'), `${replacement}${replacement}.txt`);
    assert.equal(displayName(`${high}${low}.txt`, '?'), '🎉.txt');
    assert.ok(displayName(`x${high}`, '?').isWellFormed());
  });
});

describe('safeFileName', () => {
  test('ordinary names are kept as they are', () => {
    for (const name of ['report.pdf', 'Отчёт 2026 — final.pdf', 'photo 🎉.png', '.env', 'a b']) {
      assert.equal(safeFileName(name), name);
    }
  });

  test('path separators and characters Windows rejects become underscores', () => {
    assert.equal(safeFileName('../../etc/passwd'), '.._.._etc_passwd');
    assert.equal(safeFileName('C:\\Windows\\evil.exe'), 'C__Windows_evil.exe');
    assert.equal(safeFileName('a<b>c:"d"|e?f*g'), 'a_b_c__d__e_f_g');
  });

  test('bidi overrides and control characters are removed, as for display', () => {
    assert.equal(safeFileName(`invoice${RLO}fdp.exe`), 'invoicefdp.exe');
    assert.equal(safeFileName(`a${cp(0, 10, 0x7f)}b`), 'ab');
  });

  test('trailing dots and spaces go; names of only dots or spaces fall back', () => {
    assert.equal(safeFileName('name.txt. . '), 'name.txt');
    for (const name of ['', '.', '..', ' . ', RLO]) assert.equal(safeFileName(name), 'download');
    assert.equal(safeFileName('..', 'file'), 'file');
  });

  test('Windows device names get a prefix', () => {
    for (const name of ['CON', 'nul.txt', 'com1', 'LPT9.tar.gz']) {
      assert.equal(safeFileName(name), `_${name}`);
    }
    assert.equal(safeFileName('console.log'), 'console.log');
  });

  test('long names are cut to 240 UTF-8 bytes, keeping the extension', () => {
    const long = safeFileName(`${'я'.repeat(300)}.tar.gz`);
    assert.ok(new TextEncoder().encode(long).length <= 240);
    assert.ok(long.endsWith('я.gz'));
    const emoji = safeFileName(`${'🎉'.repeat(100)}.png`);
    assert.ok(new TextEncoder().encode(emoji).length <= 240);
    assert.ok(emoji.endsWith('🎉.png'), 'cut on a code point boundary');
    const noExtension = safeFileName('x'.repeat(500));
    assert.equal(noExtension, 'x'.repeat(240));
  });
});

describe('contentDisposition', () => {
  test('an ASCII name appears in both forms', () => {
    assert.equal(
      contentDisposition('report.pdf'),
      `attachment; filename="report.pdf"; filename*=UTF-8''report.pdf`,
    );
  });

  test('a Unicode name is percent-encoded in filename* and replaced in filename', () => {
    assert.equal(
      contentDisposition('Отчёт (1).pdf'),
      `attachment; filename="_____ (1).pdf"; filename*=UTF-8''%D0%9E%D1%82%D1%87%D1%91%D1%82%20%281%29.pdf`,
    );
  });

  test('quotes, backslashes, percent signs and apostrophes cannot break out', () => {
    const header = contentDisposition(`a"b\\c%41'd*.txt`);
    assert.equal(
      header,
      `attachment; filename="a_b_c_41'd_.txt"; filename*=UTF-8''a_b_c%2541%27d_.txt`,
    );
    assert.doesNotMatch(header, /[\r\n]/);
  });

  test('the header never carries control characters', () => {
    assert.doesNotMatch(contentDisposition(`x${cp(13, 10)}Set-Cookie: a=b`), /[\r\n]/);
  });

  test('a name with a lone surrogate still gets a header (encodeURIComponent would throw)', () => {
    const lone = `a${String.fromCharCode(0xd800)}b.txt`;
    assert.throws(() => encodeURIComponent(lone), URIError);
    assert.equal(
      contentDisposition(lone),
      `attachment; filename="a_b.txt"; filename*=UTF-8''a%EF%BF%BDb.txt`,
    );
  });
});
