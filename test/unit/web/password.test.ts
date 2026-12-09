import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  CODE_ALPHABET,
  checkPassword,
  generateCode,
  MAX_PASSWORD_LENGTH,
} from '../../../web/src/core/password.ts';

const CODE_RE = /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){4}$/;

function canonical(input: string): string {
  const result = checkPassword(input);
  assert.ok(result.ok, `expected ${JSON.stringify(input)} to be accepted`);
  return result.password;
}

describe('generateCode', () => {
  test('produces 5 dashed groups of 4 Crockford symbols', () => {
    for (let i = 0; i < 200; i++) assert.match(generateCode(), CODE_RE);
  });

  test('maps random bytes onto the alphabet without bias (byte & 31)', () => {
    const bytes = Uint8Array.from({ length: 20 }, (_, i) => i + 32 * (i % 8));
    assert.equal(
      generateCode(() => bytes),
      '0123-4567-89AB-CDEF-GHJK',
    );
  });

  test('uses all 32 symbols and codes are unique', () => {
    const seen = new Set<string>();
    const codes = new Set<string>();
    for (let i = 0; i < 500; i++) {
      const code = generateCode();
      codes.add(code);
      for (const ch of code.replaceAll('-', '')) seen.add(ch);
    }
    assert.equal(seen.size, CODE_ALPHABET.length);
    assert.equal(codes.size, 500);
  });

  test('a generated code is accepted as a code', () => {
    const code = generateCode();
    assert.deepEqual(checkPassword(code), { ok: true, password: code, kind: 'code' });
  });
});

describe('checkPassword canonicalisation', () => {
  const code = '7KQ2-M9XA-PRWN-R4TD-H3VE';

  test('sloppy variants of a code all open the same drop', () => {
    for (const variant of [
      code,
      code.toLowerCase(),
      code.replaceAll('-', ''),
      code.replaceAll('-', ' '),
      `  ${code}  `,
      '7kq2m9xaprwnr4tdh3ve',
      '7KQ2 - M9XA - PRWN - R4TD - H3VE',
    ]) {
      assert.equal(canonical(variant), code, variant);
    }
  });

  test('Crockford look-alikes: O→0, I→1, L→1', () => {
    assert.equal(canonical('O0OO-IIII-LLLL-0000-1111'), '0000-1111-1111-0000-1111');
    assert.equal(canonical('o0oo-iiii-llll-0000-1111'), '0000-1111-1111-0000-1111');
  });

  describe('a code typed on another keyboard opens its drop (M11)', () => {
    // Each case is the code 7KQ2-M9XA-PRWN-R4TD-H3VE, typed as someone on that keyboard might.
    const fullWidth = (text: string): string =>
      [...text]
        .map((ch) =>
          ch === ' '
            ? String.fromCodePoint(0x3000)
            : String.fromCodePoint((ch.codePointAt(0) ?? 0) + 0xfee0),
        )
        .join('');
    const arabicIndic = (text: string, zero: number): string =>
      text.replace(/[0-9]/g, (d) => String.fromCodePoint(zero + Number(d)));

    test('full-width forms (a Chinese input method), the ideographic space included', () => {
      assert.equal(canonical(fullWidth(code)), code);
      assert.equal(canonical(fullWidth('7kq2 m9xa prwn r4td h3ve')), code);
    });

    test('Arabic-Indic and Extended Arabic-Indic (Persian, Urdu) digits', () => {
      assert.equal(canonical(arabicIndic(code, 0x0660)), code);
      assert.equal(canonical(arabicIndic(code, 0x06f0)), code);
      assert.equal(canonical(arabicIndic('7kq2m9xaprwnr4tdh3ve', 0x0660)), code);
    });

    test('Cyrillic letters drawn like the Latin ones, either case', () => {
      // К, М, Х, А, Р, Т, Н, Е are Cyrillic here; Q, 9, W, N, D, V have no look-alike.
      const cyrillic = '7КQ2-М9ХА-РRWN-R4ТD-Н3VЕ';
      assert.equal(canonical(cyrillic), code);
      assert.equal(canonical(cyrillic.toLowerCase()), code);
      // О (Cyrillic) is O, so 0; С is C, У is Y, В is B.
      assert.equal(canonical('ОСУВ-0000-0000-0000-0000'), '0CYB-0000-0000-0000-0000');
    });

    test('other dashes: en dash, em dash, minus, full-width hyphen', () => {
      for (const dash of [0x2013, 0x2014, 0x2212, 0x2010, 0xff0d].map((c) =>
        String.fromCodePoint(c),
      )) {
        assert.equal(canonical(code.replaceAll('-', dash)), code, dash);
      }
    });

    test('a custom password in those characters stays as typed: only the code check folds', () => {
      for (const password of [
        'كلمة سر ٧٣٩ للصندوق',
        'Ｐａｓｓｗｏｒｄ ｆｏｒ ｔｈｅ ｄｒｏｐ ７',
        'Мой тайный пароль 2026',
        '秘密的投递箱密码 ２０２６ 年',
      ]) {
        const result = checkPassword(password);
        assert.deepEqual(result, { ok: true, password, kind: 'custom' }, password);
      }
    });

    test('a look-alike that isn’t in the alphabet keeps it a custom password', () => {
      // Ы and Ж look like nothing in the code: 20 characters, but not a code.
      const result = checkPassword('ЫЖQ2-M9XA-PRWN-R4TD-H3VE');
      assert.equal(result.ok && result.kind, 'custom');
    });
  });

  test('strings with non-alphabet symbols are custom passwords, kept verbatim', () => {
    const result = checkPassword('UQ2V-M9XA-PRWN-R4TD-H3VE');
    assert.deepEqual(result, { ok: true, password: 'UQ2V-M9XA-PRWN-R4TD-H3VE', kind: 'custom' });
  });

  test('custom passwords: NFC + trim only (case and inner spaces preserved)', () => {
    const composed = 'Café au lait 2026';
    const decomposed = 'Café au lait 2026';
    assert.notEqual(composed, decomposed);
    assert.equal(canonical(decomposed), composed);
    assert.equal(canonical(`\t ${composed}\n`), composed);
    assert.equal(canonical('My  Secret  Phrase'), 'My  Secret  Phrase');
    assert.notEqual(canonical('My Secret Phrase'), canonical('my secret phrase'));
  });

  test('length rules count code points', () => {
    assert.deepEqual(checkPassword(''), { ok: false, reason: 'EMPTY' });
    assert.deepEqual(checkPassword('   \n'), { ok: false, reason: 'EMPTY' });
    assert.deepEqual(checkPassword('tvq7 hum zap'.slice(0, 11)), {
      ok: false,
      reason: 'TOO_SHORT',
    });
    assert.equal(checkPassword('tvq7 hum zap').ok, true);
    // 11 emoji = 22 UTF-16 units but only 11 characters → too short.
    const emoji = [...'😀🐙🌵🎲🚲🍋🧭🦉🎈🪁🌶🧩'];
    assert.deepEqual(checkPassword(emoji.slice(0, 11).join('')), {
      ok: false,
      reason: 'TOO_SHORT',
    });
    assert.equal(checkPassword(emoji.join('')).ok, true);
    const long = 'fjord kettle violet 42 '.repeat(12).slice(0, MAX_PASSWORD_LENGTH - 1);
    assert.equal(checkPassword(`${long}x`).ok, true);
    assert.deepEqual(checkPassword(`${long}xy`), { ok: false, reason: 'TOO_LONG' });
  });

  describe('the strength floor for custom passwords (review L9)', () => {
    const weak: [string, string][] = [
      ['aaaaaaaaaaaa', 'one character'],
      ['aaaaaaaaaaab', 'fewer than 5 different characters'],
      ['121212121212', 'fewer than 5 different characters'],
      ['passwordpassword', 'a repeated word'],
      ['abcxyzabcxyz', 'a repeated unit'],
      ['abcdefghijkl', 'the alphabet'],
      ['lkjihgfedcba', 'the alphabet backwards'],
      ['123456789012', 'digits, wrapping around'],
      ['098765432109', 'digits backwards'],
      ['qwertyuiopas', 'a keyboard row'],
      ['qwertzuiopas', 'a German keyboard row'],
      ['azertyuiopqs', 'a French keyboard row'],
      ['1qaz2wsx3edc', 'keyboard columns'],
      ['abc-def-ghi-jkl', 'a sequence with separators'],
      ['qwerty123456', 'a sequence padded with digits'],
      ['abcd!!!!2024', 'a short sequence padded'],
      ['Password1234', 'a common password padded with digits'],
      ['Summer2024!!', 'a common word padded'],
      ['2024iloveyou', 'padded in front'],
      ['P@ssw0rd2024', 'letter swaps'],
      ['trustno1 2024', 'trustno1, padded'],
      ['correct horse battery staple', 'a famous example passphrase'],
      ['hellohello12', 'a repeated word, padded'],
      ['пароль123456', 'a common password in Cyrillic'],
      ['йцукенгшщзхъ', 'a Cyrillic keyboard row'],
    ];
    for (const [password, why] of weak) {
      test(`refuses ${JSON.stringify(password)} (${why})`, () => {
        assert.deepEqual(checkPassword(password), { ok: false, reason: 'TOO_WEAK' });
      });
    }

    const fine = [
      'violet kettle fjord 42',
      'Café au lait 2026',
      'My  Secret  Phrase',
      'tvq7 hum zap',
      '493827160534', // random digits: no rule matches
      'passwordsafe vault 7', // a common word inside a longer phrase
      'Ünïcödé pässwörd 🔐 with spaces',
    ];
    for (const password of fine) {
      test(`accepts ${JSON.stringify(password)}`, () => {
        assert.equal(checkPassword(password).ok, true);
      });
    }

    test('generated codes are never checked against it', () => {
      // Five different symbols at most would be "weak" as a custom password.
      assert.deepEqual(checkPassword('AAAA-AAAA-AAAA-AAAA-AAAA'), {
        ok: true,
        password: 'AAAA-AAAA-AAAA-AAAA-AAAA',
        kind: 'code',
      });
    });
  });
});
