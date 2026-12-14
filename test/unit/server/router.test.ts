/** The router (server/http/router.ts): exact paths, `:name` segments, and suffixed ones (M14). */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Router } from '../../../server/http/router.ts';
import { COVER_ROUTES, ROUTES } from '../../../shared/contract.ts';

const handler = () => undefined;

function params(router: Router, method: string, path: string): Record<string, string> | string {
  const match = router.match(method, path);
  return match.kind === 'found' ? match.params : match.kind;
}

test('`:name` takes one whole segment; literals match exactly', () => {
  const router = new Router().add('GET', '/a.b/:id/c', handler);
  assert.deepEqual(params(router, 'GET', '/a.b/x1/c'), { id: 'x1' });
  for (const path of ['/aXb/x1/c', '/a.b//c', '/a.b/x/y/c', '/a.b/x1/c/', '/a.b/x1']) {
    assert.equal(params(router, 'GET', path), 'not-found', path);
  }
  assert.equal(params(router, 'POST', '/a.b/x1/c'), 'method-not-allowed');
});

test('a segment may end in a literal after its name: `:index.png`', () => {
  const router = new Router().add('GET', '/r/:id/:index.png', handler);
  assert.deepEqual(params(router, 'GET', '/r/abc/3.png'), { id: 'abc', index: '3' });
  assert.deepEqual(params(router, 'GET', '/r/abc/12.png'), { id: 'abc', index: '12' });
  // The name takes at least a character, the literal is literal, and the segment ends there.
  for (const path of [
    '/r/abc/.png',
    '/r/abc/3',
    '/r/abc/3xpng',
    '/r/abc/3.pngx',
    '/r/abc/3.png/',
  ]) {
    assert.equal(params(router, 'GET', path), 'not-found', path);
  }
});

test('the cover table’s routes sort out as the plain table’s do', () => {
  for (const routes of [ROUTES, COVER_ROUTES]) {
    const router = new Router()
      .add('PUT', routes.uploadChunk(':uploadId', ':index'), handler)
      .add('POST', routes.uploadComplete(':uploadId'), handler)
      .add('DELETE', routes.upload(':uploadId'), handler)
      .add('GET', routes.fileChunk(':fileId', ':index'), handler)
      .add('POST', routes.fileClaim(':fileId'), handler)
      .add('DELETE', routes.file(':fileId'), handler);
    const id = 'A'.repeat(22);
    assert.deepEqual(params(router, 'PUT', routes.uploadChunk(id, 7)), {
      uploadId: id,
      index: '7',
    });
    assert.deepEqual(params(router, 'POST', routes.uploadComplete(id)), { uploadId: id });
    assert.deepEqual(params(router, 'DELETE', routes.upload(id)), { uploadId: id });
    assert.deepEqual(params(router, 'GET', routes.fileChunk(id, 0)), { fileId: id, index: '0' });
    assert.deepEqual(params(router, 'POST', routes.fileClaim(id)), { fileId: id });
    assert.deepEqual(params(router, 'DELETE', routes.file(id)), { fileId: id });
    // Another route's path with this one's method is no route of its own.
    assert.equal(params(router, 'POST', routes.uploadChunk(id, 7)), 'method-not-allowed');
    assert.equal(params(router, 'GET', routes.fileClaim(id)), 'method-not-allowed');
  }
});
