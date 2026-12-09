import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  contentDisposition,
  displayName,
  nameDirection,
  safeFileName,
  splitExtension,
} from '../../../web/src/core/filename.ts';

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

describe('displayName against invisible padding (review L7)', () => {
  /** Invisible or blank-looking characters that aren't spaces. */
  const FILLERS = [
    0x00ad, 0x034f, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x180e, 0x200b, 0x2060, 0x2061, 0x2062, 0x2063,
    0x2064, 0x206a, 0x206f, 0x2800, 0x3164, 0xfeff, 0xffa0,
  ];

  test('fillers that push an extension out of view are removed', () => {
    for (const filler of FILLERS) {
      const name = `Invoice.pdf${cp(filler).repeat(40)}.exe`;
      assert.equal(displayName(name, '?'), 'Invoice.pdf.exe', filler.toString(16));
      assert.equal(safeFileName(name), 'Invoice.pdf.exe', 'and saved as shown');
    }
    assert.equal(displayName(cp(0x3164, 0x2800, 0x200b), 'unnamed'), 'unnamed');
  });

  test('each run of white space is cut to its first character', () => {
    assert.equal(displayName(`Invoice.pdf${' '.repeat(40)}.exe`, '?'), 'Invoice.pdf .exe');
    assert.equal(displayName(`a${cp(0x3000, 0x3000, 0x20)}b`, '?'), `a${cp(0x3000)}b`);
    assert.equal(displayName(`a${cp(0xa0, 0x20, 0x2003)}b c`, '?'), `a${cp(0xa0)}b c`);
  });

  test('the joiners and selectors that names need stay', () => {
    const family = cp(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467);
    const persian = `می${cp(0x200c)}خواهم.txt`;
    const heart = cp(0x2764, 0xfe0f);
    for (const name of [`${family}.png`, persian, `${heart} card.jpg`]) {
      assert.equal(displayName(name, '?'), name);
    }
  });
});

describe('splitExtension', () => {
  test('keeps a short last extension apart, and nothing else', () => {
    const cases: [string, string, string][] = [
      ['report.pdf', 'report', '.pdf'],
      ['archive.tar.gz', 'archive.tar', '.gz'],
      ['Invoice.pdf .exe', 'Invoice.pdf ', '.exe'],
      [`a.${'x'.repeat(15)}`, 'a', `.${'x'.repeat(15)}`],
      [`a.${'x'.repeat(16)}`, `a.${'x'.repeat(16)}`, ''],
      ['.bashrc', '.bashrc', ''],
      ['name.', 'name.', ''],
      ['README', 'README', ''],
      ['', '', ''],
    ];
    for (const [name, base, extension] of cases) {
      assert.deepEqual(splitExtension(name), { base, extension }, name);
    }
  });
});

describe('nameDirection (M11)', () => {
  test('with an extension: the direction of the base’s last letter', () => {
    assert.equal(nameDirection('quarterly-report.pdf'), 'ltr');
    assert.equal(nameDirection('تقرير الربع الثالث.pdf'), 'rtl');
    assert.equal(nameDirection('تقرير Q3 report.txt'), 'ltr'); // ".txt" follows "report"
    assert.equal(nameDirection('Q3 report تقرير.txt'), 'rtl');
    assert.equal(nameDirection('דוח שנתי 2026.pdf'), 'rtl'); // Hebrew; digits don't count
    assert.equal(nameDirection('Отчёт.docx'), 'ltr');
    assert.equal(nameDirection('报告.pdf'), 'ltr');
  });

  test('one box (no extension, or no letter): auto, as for any text', () => {
    assert.equal(nameDirection('تقرير'), 'auto');
    assert.equal(nameDirection('README'), 'auto');
    assert.equal(nameDirection('2026-12-09.tar'), 'auto');
    assert.equal(nameDirection('🎉 ١٢٣.bin'), 'auto');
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
