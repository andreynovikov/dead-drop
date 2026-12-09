import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { directionOf, LOCALES, pickLocale } from '../../../web/src/core/locale.ts';

describe('pickLocale', () => {
  test('a language we have, region and case ignored', () => {
    assert.equal(pickLocale(['es-MX']), 'es');
    assert.equal(pickLocale(['ar-EG']), 'ar');
    assert.equal(pickLocale(['RU-ru']), 'ru');
    assert.equal(pickLocale(['en-GB']), 'en');
    assert.equal(pickLocale(['es-419']), 'es');
  });

  test('the first match wins, in the browser’s order', () => {
    assert.equal(pickLocale(['fr', 'ru', 'es']), 'ru');
    assert.equal(pickLocale(['de-DE', 'en-US', 'ar']), 'en');
    assert.equal(pickLocale(['ar', 'en']), 'ar');
  });

  test('Simplified Chinese: zh, zh-CN, zh-SG and zh-Hans-*', () => {
    for (const tag of ['zh', 'zh-CN', 'zh-SG', 'zh-Hans', 'zh-Hans-HK', 'zh-hans-tw']) {
      assert.equal(pickLocale([tag]), 'zh-Hans', tag);
    }
  });

  test('Traditional Chinese is passed over: zh-TW, zh-HK, zh-MO and zh-Hant-*', () => {
    for (const tag of ['zh-TW', 'zh-HK', 'zh-MO', 'zh-Hant', 'zh-Hant-CN']) {
      assert.equal(pickLocale([tag]), 'en', tag);
      assert.equal(pickLocale([tag, 'ru']), 'ru', tag);
    }
  });

  test('malformed tags and non-strings are skipped', () => {
    assert.equal(pickLocale(['*', '', 'en_US', 'x', 'ru']), 'ru');
    assert.equal(pickLocale([42, null, undefined, 'es']), 'es');
  });

  test('no match, or no list, means English', () => {
    assert.equal(pickLocale([]), 'en');
    assert.equal(pickLocale(['fr-FR', 'de', 'ja']), 'en');
  });

  test('only Arabic is right to left', () => {
    assert.deepEqual(
      LOCALES.map((l) => directionOf(l)),
      ['ltr', 'ltr', 'ltr', 'rtl', 'ltr'],
    );
  });
});
