/**
 * The operator's details (M17, shared/operator.ts): what the server accepts at startup, and what
 * the page draws. A link with any other scheme never reaches an href.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  checkOperatorName,
  checkOperatorUrl,
  drawableOperator,
  OPERATOR_LINKS,
  OPERATOR_NAME_MAX,
  OPERATOR_URL_MAX,
} from '../../../shared/operator.ts';

describe('checkOperatorName', () => {
  test('one line of text, trimmed, at most 100 characters', () => {
    assert.equal(checkOperatorName('  Müller & Partner  '), 'Müller & Partner');
    assert.equal(
      checkOperatorName('<b>Acme</b> ООО «Ромашка» شركة'),
      '<b>Acme</b> ООО «Ромашка» شركة',
    );
    // Characters, not UTF-16 units: 100 emoji are 200 units.
    const emoji = '🙂'.repeat(OPERATOR_NAME_MAX);
    assert.equal(checkOperatorName(emoji), emoji);
    assert.throws(() => checkOperatorName(`${emoji}a`), /at most 100 characters/);
  });

  test('refuses an empty name, control characters and line breaks', () => {
    assert.throws(() => checkOperatorName('   '), /must not be empty/);
    for (const code of [0x00, 0x07, 0x0a, 0x0d, 0x1b, 0x7f, 0x85, 0x2028, 0x2029]) {
      const name = `Acme${String.fromCodePoint(code)}Ltd`;
      assert.throws(() => checkOperatorName(name), /one line of text/, `U+${code.toString(16)}`);
    }
  });
});

describe('checkOperatorUrl', () => {
  test('an https: page for every link, written as the URL parser writes it', () => {
    for (const link of OPERATOR_LINKS) {
      assert.equal(
        checkOperatorUrl(link, 'https://example.org/privacy'),
        'https://example.org/privacy',
      );
      assert.equal(checkOperatorUrl(link, ' HTTPS://Example.ORG '), 'https://example.org/');
      assert.equal(
        checkOperatorUrl(link, 'https://example.org/a b?q="x"#<y>'),
        'https://example.org/a%20b?q=%22x%22#%3Cy%3E',
      );
    }
  });

  test('mailto: only for the contact, and only with an address', () => {
    const mail = 'mailto:office@example.org';
    assert.equal(checkOperatorUrl('contactUrl', mail), mail);
    assert.throws(() => checkOperatorUrl('contactUrl', 'mailto:'), /needs an address/);
    assert.throws(() => checkOperatorUrl('contactUrl', 'mailto:?subject=hi'), /needs an address/);
    assert.throws(() => checkOperatorUrl('privacyUrl', mail), /an absolute https: URL/);
    assert.throws(() => checkOperatorUrl('imprintUrl', mail), /an absolute https: URL/);
  });

  test('refuses other schemes, relative URLs, credentials and long ones', () => {
    const refused = [
      'http://example.org/',
      'javascript:alert(1)',
      'JavaScript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:x',
      'file:///etc/passwd',
      'ftp://example.org/',
      'blob:https://example.org/x',
      '//example.org/privacy',
      '/privacy',
      'privacy.html',
      'https://',
      '',
    ];
    for (const link of OPERATOR_LINKS) {
      for (const raw of refused) {
        assert.throws(() => checkOperatorUrl(link, raw), /must be an absolute/, `${link}: ${raw}`);
      }
      assert.throws(
        () => checkOperatorUrl(link, 'https://user:secret@example.org/'),
        /user name or password/,
      );
      assert.throws(() => checkOperatorUrl(link, 'https://user@example.org/'), /user name/);
      const long = `https://example.org/${'a'.repeat(OPERATOR_URL_MAX)}`;
      assert.throws(() => checkOperatorUrl(link, long), /at most 2048 characters/);
      const longest = `https://example.org/${'a'.repeat(OPERATOR_URL_MAX - 20)}`;
      assert.equal(checkOperatorUrl(link, longest).length, OPERATOR_URL_MAX);
    }
  });
});

describe('drawableOperator', () => {
  test('keeps what the server sends', () => {
    const details = {
      name: 'Müller & Partner',
      privacyUrl: 'https://example.org/privacy',
      imprintUrl: 'https://example.org/imprint',
      contactUrl: 'mailto:office@example.org',
    };
    assert.deepEqual(drawableOperator(details), details);
    assert.deepEqual(drawableOperator({ imprintUrl: 'https://example.org/i' }), {
      imprintUrl: 'https://example.org/i',
    });
  });

  test('drops a link it wouldn’t accept, even from the server', () => {
    assert.equal(drawableOperator(undefined), null);
    assert.equal(drawableOperator({}), null);
    assert.equal(drawableOperator({ privacyUrl: 'javascript:alert(1)' }), null);
    assert.deepEqual(
      drawableOperator({
        name: 'Acme',
        privacyUrl: 'javascript:alert(1)',
        imprintUrl: 'mailto:a@example.org',
        contactUrl: 'http://example.org/',
      }),
      { name: 'Acme' },
    );
    // Only exactly what the URL parser writes, as the server sends it.
    assert.equal(drawableOperator({ privacyUrl: 'HTTPS://example.org' }), null);
    assert.equal(drawableOperator({ name: ' Acme ' }), null);
    assert.equal(drawableOperator({ name: 'Acme\nLtd' }), null);
    // A config isn't checked for types on the way in.
    const odd = { name: 42, privacyUrl: ['https://example.org/'] } as unknown as Parameters<
      typeof drawableOperator
    >[0];
    assert.equal(drawableOperator(odd), null);
  });
});
