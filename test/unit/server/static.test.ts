import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { resolveStaticPath } from '../../../server/http/static.ts';

const WEB = '/srv/web';

describe('resolveStaticPath', () => {
  test('maps / to index.html', () => {
    assert.equal(resolveStaticPath(WEB, '/'), '/srv/web/index.html');
  });

  test('serves known asset types, including nested paths', () => {
    assert.equal(resolveStaticPath(WEB, '/app.js'), '/srv/web/app.js');
    assert.equal(resolveStaticPath(WEB, '/styles.css'), '/srv/web/styles.css');
    assert.equal(resolveStaticPath(WEB, '/assets/icon.svg'), '/srv/web/assets/icon.svg');
  });

  const rejected: Record<string, string> = {
    'parent traversal': '/../package.json',
    'encoded traversal': '/%2e%2e/package.json',
    'encoded slash traversal': '/assets%2f..%2f..%2fpackage.json',
    'backslash traversal': '/..%5cpackage.json',
    'hidden file': '/.env.js',
    'hidden directory': '/.git/config.json',
    'empty segment': '//app.js',
    'trailing slash': '/assets/',
    'NUL byte': '/app.js%00.css',
    'malformed escape': '/%E0%A4%A.js',
    'unknown extension': '/server.ts',
    'no extension': '/README',
    'prototype key as extension': '/x.constructor',
  };
  for (const [label, path] of Object.entries(rejected)) {
    test(`rejects ${label}: ${path}`, () => {
      assert.equal(resolveStaticPath(WEB, path), null);
    });
  }
});
