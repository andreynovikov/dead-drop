import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  API_PREFIX,
  ERROR_CODES,
  ERROR_STATUS,
  ID_BYTES,
  ID_PATTERN,
  LOOKUP_ID_BYTES,
  LOOKUP_ID_PATTERN,
  META_MAX_ENCODED_LENGTH,
  ROUTES,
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
});
