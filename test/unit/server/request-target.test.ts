import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { canonicalPath } from '../../../server/http/request-target.ts';

describe('canonicalPath', () => {
  test('paths as browsers send them pass, without their query', () => {
    for (const path of [
      '/',
      '/app.js',
      '/api/v1/files/AbC_-/chunks/0',
      '/drop%2Fapp.js', // an encoded slash stays one segment: routing finds nothing
      '/a%20b',
      "/a'b|c;d~e",
    ]) {
      assert.equal(canonicalPath(path), path);
    }
    assert.equal(canonicalPath('/api/v1/config?x=1&y=/../'), '/api/v1/config');
  });

  const refused = {
    empty: '',
    'OPTIONS *': '*',
    'absolute form': 'http://example.com/api/v1/config',
    // nginx reads `\` as an ordinary character, the URL parser as `/`: different locations.
    backslash: '/api\\v1/session',
    'dot-dot segment': '/x/../api/v1/session',
    'dot segment': '/./app.js',
    'trailing dot-dot': '/..',
    'encoded dot-dot': '/%2e%2e/app.js',
    'mixed-case encoded dot-dot': '/%2E%2e/app.js',
    'half-encoded dot-dot': '/.%2e/app.js',
    'leading double slash (read as a host)': '//example.com/app.js',
    'unparsable host': '//[',
    fragment: '/app.js#x',
    'raw space': '/a b',
    'raw double quote': '/a"b',
    'raw non-ASCII': '/ä',
    'raw angle bracket': '/a<b',
  };
  for (const [name, target] of Object.entries(refused)) {
    test(`refuses ${name}: ${JSON.stringify(target)}`, () => {
      assert.equal(canonicalPath(target), null);
    });
  }
});
