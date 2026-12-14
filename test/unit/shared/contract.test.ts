import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { coverMarkers } from '../../../scripts/cover-check.ts';
import {
  API_PREFIX,
  COVER_API,
  COVER_APP_SCRIPT,
  COVER_APP_STYLES,
  COVER_DOWNLOAD_SCOPE,
  COVER_DOWNLOAD_WORKER,
  COVER_ROUTES,
  ERROR_CODES,
  ERROR_STATUS,
  ID_BYTES,
  ID_PATTERN,
  LOOKUP_ID_BYTES,
  LOOKUP_ID_PATTERN,
  META_MAX_ENCODED_LENGTH,
  PLAIN_API,
  ROUTES,
  UPLOAD_KEY_HEADER,
} from '../../../shared/contract.ts';
import { base64urlEncode } from '../../../shared/encoding.ts';

describe('contract', () => {
  test('every error code maps to a 4xx/5xx status', () => {
    assert.ok(ERROR_CODES.length > 0);
    for (const code of ERROR_CODES) {
      const status = ERROR_STATUS[code];
      assert.ok(status >= 400 && status < 600, `${code} → ${status}`);
    }
  });

  test('error codes required by the plan exist', () => {
    for (const code of [
      'RATE_LIMITED',
      'POW_INVALID',
      'TICKET_INVALID',
      'UPLOADS_DISABLED',
      'KEY_REQUIRED',
      'KEY_INVALID',
      'KEY_EXPIRED',
      'QUOTA_FILE_SIZE',
      'QUOTA_DROP_BYTES',
      'QUOTA_DROP_FILES',
      'QUOTA_KEY_DAILY',
      'QUOTA_KEY_LIVE',
      'QUOTA_GLOBAL',
      'DISK_LOW',
      'BAD_CHUNK',
      'NOT_FOUND',
      'GONE',
      'TTL_INVALID',
      'PAYLOAD_TOO_LARGE',
    ]) {
      assert.ok((ERROR_CODES as readonly string[]).includes(code), code);
    }
  });

  test('route builders stay under the API prefix', () => {
    const id = 'A'.repeat(22);
    assert.equal(ROUTES.uploadChunk(id, 3), `${API_PREFIX}/uploads/${id}/chunks/3`);
    assert.equal(ROUTES.fileChunk(id, 0), `${API_PREFIX}/files/${id}/chunks/0`);
    assert.equal(ROUTES.fileClaim(id), `${API_PREFIX}/files/${id}/claim`);
    for (const value of Object.values(ROUTES)) {
      const path = typeof value === 'function' ? value(id, 0) : value;
      assert.ok(path.startsWith(`${API_PREFIX}/`), path);
    }
  });

  test('identifier patterns match their encoded byte lengths exactly', () => {
    const id = base64urlEncode(new Uint8Array(ID_BYTES).fill(0xff));
    assert.match(id, ID_PATTERN);
    assert.doesNotMatch(`${id}A`, ID_PATTERN);
    assert.doesNotMatch(id.replace('_', '/'), ID_PATTERN);
    const lookup = base64urlEncode(new Uint8Array(LOOKUP_ID_BYTES).fill(0xab));
    assert.match(lookup, LOOKUP_ID_PATTERN);
    assert.doesNotMatch(lookup.slice(1), LOOKUP_ID_PATTERN);
  });

  test('meta size bound leaves room for a maximal name', () => {
    // 255 four-byte code points + 127-char type + JSON overhead, then iv + tag + base64 growth.
    const json = 255 * 4 + 127 + 100;
    const encoded = Math.ceil(((12 + json + 16) * 4) / 3);
    assert.ok(encoded <= META_MAX_ENCODED_LENGTH, `${encoded}`);
  });

  test('the cover table (M14) names every route once, none of them the project', () => {
    const id = 'A'.repeat(22);
    const { config, ...routes } = ROUTES;
    assert.deepEqual(Object.keys(COVER_ROUTES).sort(), Object.keys(routes).sort());
    assert.equal(COVER_ROUTES.uploadChunk(id, 3), `/images/${id}/3`);
    assert.equal(COVER_ROUTES.fileChunk(id, 0), `/results/${id}/0.png`);
    const paths = Object.values(COVER_ROUTES).map((value) =>
      typeof value === 'function' ? value(':id', ':index') : value,
    );
    assert.equal(new Set(paths).size, paths.length, 'a path named twice');
    const files = [
      'index.html',
      'compress.css',
      'compress.js',
      'icon.svg',
      'worker.js',
      COVER_APP_SCRIPT,
      COVER_APP_STYLES,
      COVER_DOWNLOAD_WORKER,
      COVER_DOWNLOAD_SCOPE,
    ];
    for (const path of paths) {
      assert.ok(path.startsWith('/') && !path.startsWith(`${API_PREFIX}/`), path);
      assert.deepEqual(coverMarkers(path), [], path);
      // Nothing under a name the cover's files or the app's take.
      const top = path.split('/')[1] ?? '';
      for (const file of files) assert.notEqual(file.split('/')[0], top, `${path}: ${file}`);
    }
    assert.notEqual(COVER_API.keyHeader, UPLOAD_KEY_HEADER);
    for (const name of [COVER_API.keyHeader, ...files])
      assert.deepEqual(coverMarkers(name), [], name);
    assert.equal(COVER_API.routes, COVER_ROUTES);
    assert.equal(COVER_API.config, null, 'the cover page carries the config: no route');
    assert.equal(PLAIN_API.config, config);
  });
});
