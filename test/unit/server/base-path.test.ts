import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { matchBasePath } from '../../../server/http/base-path.ts';

describe('matchBasePath', () => {
  test('at the root, every path is inside and unchanged', () => {
    for (const path of ['/', '/app.js', '/api/v1/config', '/healthz', '/a/b/']) {
      assert.deepEqual(matchBasePath('', path), { kind: 'inside', path });
    }
  });

  test('below a base path, the rest of the path is what the app routes', () => {
    const base = '/tools/drop';
    assert.deepEqual(matchBasePath(base, '/tools/drop/'), { kind: 'inside', path: '/' });
    assert.deepEqual(matchBasePath(base, '/tools/drop/app.js'), {
      kind: 'inside',
      path: '/app.js',
    });
    assert.deepEqual(matchBasePath(base, '/tools/drop/api/v1/files/x/chunks/0'), {
      kind: 'inside',
      path: '/api/v1/files/x/chunks/0',
    });
    // An empty segment stays visible to the static server, which refuses it.
    assert.deepEqual(matchBasePath(base, '/tools/drop//app.js'), {
      kind: 'inside',
      path: '//app.js',
    });
  });

  test('the base itself, without its slash, is told apart (the caller redirects it)', () => {
    assert.deepEqual(matchBasePath('/drop', '/drop'), { kind: 'base' });
  });

  test('anything else is outside, including look-alike prefixes', () => {
    const base = '/tools/drop';
    for (const path of [
      '/',
      '/healthz',
      '/api/v1/config',
      '/tools',
      '/tools/',
      '/tools/dropbox/app.js',
      '/tools/drop.js',
      '/tools/drop%2Fapp.js',
      '/TOOLS/DROP/',
      '/x/tools/drop/',
    ]) {
      assert.deepEqual(matchBasePath(base, path), { kind: 'outside' }, path);
    }
  });
});
