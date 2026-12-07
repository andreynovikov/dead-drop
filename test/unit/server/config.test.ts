import assert from 'node:assert/strict';
import { isAbsolute } from 'node:path';
import { describe, test } from 'node:test';
import { ConfigError, loadConfig, parsePort } from '../../../server/config.ts';

describe('parsePort', () => {
  test('accepts 0..65535', () => {
    assert.equal(parsePort('0'), 0);
    assert.equal(parsePort('8080'), 8080);
    assert.equal(parsePort('65535'), 65535);
  });

  for (const bad of ['', '-1', '65536', '80a', '1e3', ' 80', '999999']) {
    test(`rejects ${JSON.stringify(bad)}`, () => {
      assert.throws(() => parsePort(bad), ConfigError);
    });
  }
});

describe('loadConfig', () => {
  test('defaults bind to loopback with absolute paths', () => {
    const config = loadConfig({});
    assert.equal(config.host, '127.0.0.1');
    assert.equal(config.port, 8080);
    assert.ok(isAbsolute(config.dataDir));
    assert.ok(config.webDir.endsWith('/web/dist'));
  });

  test('reads DD_* overrides', () => {
    const config = loadConfig({ DD_HOST: '0.0.0.0', DD_PORT: '9000', DD_DATA_DIR: '/srv/dd' });
    assert.equal(config.host, '0.0.0.0');
    assert.equal(config.port, 9000);
    assert.equal(config.dataDir, '/srv/dd');
  });
});
