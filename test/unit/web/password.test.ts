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

  test('strings with non-alphabet symbols are custom passwords, kept verbatim', () => {
    const result = checkPassword('UUUU-UUUU-UUUU-UUUU-UUUU');
    assert.deepEqual(result, { ok: true, password: 'UUUU-UUUU-UUUU-UUUU-UUUU', kind: 'custom' });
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
    assert.deepEqual(checkPassword('a'.repeat(11)), { ok: false, reason: 'TOO_SHORT' });
    assert.equal(checkPassword('a'.repeat(12)).ok, true);
    // 11 emoji = 22 UTF-16 units but only 11 characters → too short.
    assert.deepEqual(checkPassword('😀'.repeat(11)), { ok: false, reason: 'TOO_SHORT' });
    assert.equal(checkPassword('😀'.repeat(12)).ok, true);
    assert.equal(checkPassword('a'.repeat(MAX_PASSWORD_LENGTH)).ok, true);
    assert.deepEqual(checkPassword('a'.repeat(MAX_PASSWORD_LENGTH + 1)), {
      ok: false,
      reason: 'TOO_LONG',
    });
  });
});
