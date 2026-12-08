import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { generateCode } from '../../../web/src/core/password.ts';
import { uploadKeyFormat } from '../../../web/src/core/upload-key.ts';

const KEY = `ddk_${'aZ09_-'.repeat(7)}x`;

describe('uploadKeyFormat', () => {
  test('a well-formed key is ok, also with surrounding space', () => {
    assert.equal(KEY.length, 47);
    assert.equal(uploadKeyFormat(KEY), 'ok');
    assert.equal(uploadKeyFormat(`  ${KEY}\n`), 'ok');
  });

  test('nothing typed is empty', () => {
    assert.equal(uploadKeyFormat(''), 'empty');
    assert.equal(uploadKeyFormat('   '), 'empty');
  });

  test('a generated drop code is recognised in every form it is accepted in', () => {
    const code = generateCode();
    for (const form of [code, code.toLowerCase(), code.replaceAll('-', ''), ` ${code} `]) {
      assert.equal(uploadKeyFormat(form), 'drop-code', form);
    }
  });

  test('anything else is malformed', () => {
    for (const value of [
      'correct horse battery staple',
      'ddk_',
      `${KEY}x`,
      KEY.slice(0, -1),
      KEY.replace('ddk_', 'DDK_'),
      `ddk_${'+'.repeat(43)}`,
    ]) {
      assert.equal(uploadKeyFormat(value), 'malformed', value);
    }
  });
});
