/**
 * The cover page (M13, web/src/cover/): its encoded names are the format's, its key derivation is
 * the core's, its words are in every language, and nothing it serves names the project. The last
 * is the build's own check (scripts/cover-check.ts), run here on a bundle made in memory.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, test } from 'node:test';
import { build } from 'esbuild';
import { COVER_MARKERS, coverMarkers } from '../../../scripts/cover-check.ts';
import { HKDF_INFO, KDF_SALT_BYTES, UPLOAD_KEY_PREFIX } from '../../../shared/contract.ts';
import { derivePasswordKeys, type WebCryptoKey } from '../../../web/src/core/crypto.ts';
import { formatPercent } from '../../../web/src/core/format.ts';
import { LOCALES } from '../../../web/src/core/locale.ts';
import { checkPassword, codePassword, generateCode } from '../../../web/src/core/password.ts';
import { keyPrefix, lookupLabel } from '../../../web/src/cover/hidden.ts';
import { lookupKeys } from '../../../web/src/cover/lookup.ts';
import { COVER_STRINGS, type CoverStrings } from '../../../web/src/cover/strings.ts';

const root = resolve(import.meta.dirname, '../../..');
const ITERATIONS = 100_000;

/** 32 bytes the master key gives under an HKDF label: equal masters give equal bytes. */
async function probe(master: WebCryptoKey): Promise<string> {
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new Uint8Array([1, 2, 3]) },
    master,
    256,
  );
  return Buffer.from(bits).toString('hex');
}

describe('cover: the format', () => {
  test('its encoded names are the frozen label and the key prefix', () => {
    assert.equal(lookupLabel(), HKDF_INFO.lookup);
    assert.equal(keyPrefix(), UPLOAD_KEY_PREFIX);
  });

  test('its key derivation is the core’s: the same lookup ID and master key', async () => {
    const salt = crypto.getRandomValues(new Uint8Array(KDF_SALT_BYTES));
    const password = codePassword(generateCode());
    assert.ok(password);
    const params = { iterations: ITERATIONS, salt };
    const [cover, core] = await Promise.all([
      lookupKeys(password, params),
      derivePasswordKeys(password, params),
    ]);
    assert.equal(cover.lookupId, core.lookupId);
    assert.equal(await probe(cover.master), await probe(core.master));
    assert.equal(cover.master.extractable, false);
  });

  test('it refuses the parameters the core refuses', async () => {
    const password = codePassword(generateCode());
    assert.ok(password);
    const salt = new Uint8Array(KDF_SALT_BYTES);
    for (const params of [
      { iterations: 99_999, salt },
      { iterations: 10_000_001, salt },
      { iterations: 100_000.5, salt },
      { iterations: ITERATIONS, salt: new Uint8Array(KDF_SALT_BYTES - 1) },
    ]) {
      await assert.rejects(lookupKeys(password, params), RangeError);
    }
  });

  test('a code reads as checkPassword reads it; anything else is no code', () => {
    for (let i = 0; i < 20; i++) {
      const code = generateCode();
      const check = checkPassword(code.replaceAll('-', '').toLowerCase());
      assert.ok(check.ok);
      assert.equal(codePassword(code.replaceAll('-', '').toLowerCase()), check.password);
    }
    assert.equal(codePassword('a long custom passphrase'), null);
    assert.equal(codePassword(''), null);
  });
});

describe('cover: the words', () => {
  const textsOf = (strings: CoverStrings): Map<string, string> =>
    new Map(
      Object.entries(strings).map(([key, value]) => [
        key,
        typeof value === 'function' ? value(0.72) : value,
      ]),
    );
  const english = textsOf(COVER_STRINGS.en);

  for (const locale of LOCALES) {
    test(`${locale}: every text there, unpadded, translated, and the share shown`, () => {
      const texts = textsOf(COVER_STRINGS[locale]);
      assert.deepEqual([...texts.keys()].sort(), [...english.keys()].sort());
      for (const [key, text] of texts) {
        assert.ok(text.length > 0, key);
        assert.equal(text, text.trim(), key);
        if (locale !== 'en') assert.notEqual(text, english.get(key), `${key} is the English text`);
        assert.deepEqual(coverMarkers(text), [], key);
      }
      assert.ok(texts.get('smaller')?.includes(formatPercent(0.72, locale)));
    });
  }
});

describe('cover: nothing it serves names the project', () => {
  test('the markers are found where they are', () => {
    const favicon = 'M18.274 11.255c-.065-.127';
    for (const text of [
      'Dead Drop',
      'dead-drop/v1/lookup',
      'DEADDROP',
      'x dd1',
      'ddk_x',
      favicon,
    ]) {
      assert.notDeepEqual(coverMarkers(text), [], text);
    }
    assert.deepEqual(coverMarkers('a drop of rain; d-d-1; ddk'), []);
    assert.equal(COVER_MARKERS.length, 4);
  });

  test('the app’s own files would fail the check (it is no empty check)', async () => {
    const favicon = await readFile(resolve(root, 'web/favicon.svg'), 'utf8');
    assert.deepEqual(coverMarkers(favicon).sort(), ['the logo', 'the project’s name']);
  });

  test('the script, its worker and its static files, built as the build builds them', async () => {
    const result = await build({
      entryPoints: {
        compress: resolve(root, 'web/src/cover/main.ts'),
        worker: resolve(root, 'web/src/workers/pow.ts'),
      },
      bundle: true,
      write: false,
      outdir: '/out',
      platform: 'browser',
      target: ['es2022'],
      format: 'esm',
      minify: true,
      legalComments: 'none',
      charset: 'utf8',
      logLevel: 'silent',
    });
    assert.equal(result.outputFiles.length, 2);
    const files = new Map(result.outputFiles.map((f) => [f.path, f.text]));
    for (const name of ['index.html', 'compress.css', 'icon.svg']) {
      files.set(name, await readFile(resolve(root, 'web/cover', name), 'utf8'));
    }
    for (const [name, text] of files) assert.deepEqual(coverMarkers(text), [], name);
    // The app is loaded at run time, never bundled in: its strings name the project.
    const script = files.get('/out/compress.js') ?? '';
    assert.ok(script.includes('app.js'));
    assert.ok(script.length < 40_000, `the cover's script grew to ${script.length} bytes`);
  });
});
