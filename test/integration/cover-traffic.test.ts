/**
 * Cover traffic (DD_COVER=on, M14): the API speaks COVER_API, whose paths look like an image
 * compressor's, whose key header is X-Api-Key, and whose chunks travel as PNG files both ways; the
 * cover's page carries the config. The plain names are unknown paths there, the cover's names
 * without cover mode, and a request without the ticket or key its route needs finds what an
 * unknown path finds, so a URL replayed from a proxy's log gives nothing away.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before, describe, test } from 'node:test';
import {
  type ApiRoutes,
  CHUNK_SIZE,
  COVER_API,
  COVER_ROUTES,
  COVER_SETTINGS_META,
  ROUTES,
  UPLOAD_KEY_HEADER,
} from '../../shared/contract.ts';
import { chunkCount, cipherChunkSize } from '../../shared/layout.ts';
import { decodePngChunk, encodePngChunk, pngChunkLength } from '../../shared/png-chunk.ts';
import type { Fetch } from '../../web/src/core/api.ts';
import { BlobSink, downloadFile } from '../../web/src/core/download.ts';
import { uploadFile } from '../../web/src/core/upload.ts';
import { addKeyWithCli } from '../helpers/cli.ts';
import { seedPage } from '../helpers/cover.ts';
import { assertLogsFree, begin, configOf, openDrop, rejectsWith } from '../helpers/drops.ts';
import { readPng } from '../helpers/pictures.ts';
import {
  type RawResponse,
  rawRequest,
  startTestServer,
  type TestServer,
} from '../helpers/server.ts';

const ID = 'A'.repeat(22);
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'DELETE'] as const;

/** Every route of a table, by method, with IDs and indexes filled in. */
function routesOf(routes: ApiRoutes): (readonly [string, string])[] {
  return [
    ['POST', routes.pow],
    ['POST', routes.session],
    ['POST', routes.keyCheck],
    ['GET', routes.files],
    ['DELETE', routes.files],
    ['POST', routes.uploads],
    ['DELETE', routes.upload(ID)],
    ['PUT', routes.uploadChunk(ID, 0)],
    ['POST', routes.uploadComplete(ID)],
    ['DELETE', routes.file(ID)],
    ['GET', routes.fileChunk(ID, 0)],
    ['POST', routes.fileClaim(ID)],
  ];
}

/** The cover table as patterns: what the page may ask for, and nothing else. */
const COVER_PATTERNS = routesOf(COVER_ROUTES).map(
  ([method, path]) =>
    [
      method,
      new RegExp(`^${path.replace(ID, '[A-Za-z0-9_-]{22}').replace(/\/0(\.png)?$/, '/\\d+$1')}$`),
    ] as const,
);

/** What a request for a path the server doesn't have gets, by method. */
async function unknownReply(server: TestServer, method: string): Promise<RawResponse> {
  return rawRequest(server.url, method, '/no/such/path', {});
}

function assertSameReply(actual: RawResponse, expected: RawResponse, what: string): void {
  assert.equal(actual.status, expected.status, what);
  assert.equal(actual.body, expected.body, what);
  assert.equal(actual.headers['content-type'], expected.headers['content-type'], what);
  assert.equal(actual.headers.allow, expected.headers.allow, what);
}

/** The chunk index a chunk's path ends in. */
const indexOf = ({ path }: { readonly path: string }) => Number(/(\d+)(\.png)?$/.exec(path)?.[1]);

interface Seen {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array | undefined;
  readonly status: number;
  readonly replyType: string | null;
  readonly cacheControl: string | null;
  readonly reply: Uint8Array | undefined;
}

describe('cover mode’s API (M14)', () => {
  let server: TestServer;
  let key: string;
  const sent: string[] = [];
  before(async () => {
    server = await startTestServer({ env: { DD_COVER: 'on' }, setup: seedPage });
    key = (await addKeyWithCli(server.dataDir, 'cover')).key;
    await server.services.keys.reload(); // not the 50 ms poll: CI's runners outpace it
    sent.push(key);
  });
  after(() => server.close());

  test('a whole exchange: every request on the cover table, every chunk a PNG both ways', async () => {
    const seen: Seen[] = [];
    const record: Fetch = async (input, init) => {
      const response = await fetch(input, init);
      const { pathname } = new URL(input);
      const png = response.headers.get('content-type') === 'image/png';
      seen.push({
        method: init.method ?? 'GET',
        path: pathname,
        headers: (init.headers ?? {}) as Record<string, string>,
        body: init.body instanceof Uint8Array ? init.body : undefined,
        status: response.status,
        replyType: response.headers.get('content-type'),
        cacheControl: response.headers.get('cache-control'),
        reply: png ? new Uint8Array(await response.clone().arrayBuffer()) : undefined,
      });
      return response;
    };

    // Two chunks: a full one, and a short last one.
    const size = CHUNK_SIZE + 1000;
    const bytes = new Uint8Array(randomBytes(size));
    const sender = await openDrop(server, { fetch: record });
    const source = new File([bytes], 'scan.tiff', { type: 'image/tiff', lastModified: 0 });
    const info = await uploadFile(sender.session, source, { key, ttlSeconds: 3600, burn: false });
    sent.push(sender.password, sender.session.keys.lookupId, sender.session.ticket, info.id);

    const recipient = await openDrop(server, { password: sender.password, fetch: record });
    const [file] = recipient.session.files;
    assert.ok(file);
    let sink: BlobSink | undefined;
    await downloadFile(recipient.session, file, (meta) => {
      sink = new BlobSink(meta.type);
      return sink;
    });
    const blob = (sink as BlobSink | undefined)?.blob();
    assert.ok(blob && Buffer.from(await blob.arrayBuffer()).equals(Buffer.from(bytes)));
    sent.push(recipient.session.ticket);

    // Every request is on the cover table, with the cover's key header and nothing of the API's,
    // and no reply may be kept.
    for (const { method, path, headers, cacheControl } of seen) {
      assert.ok(
        COVER_PATTERNS.some(([m, pattern]) => m === method && pattern.test(path)),
        `${method} ${path} is not on the cover table`,
      );
      assert.equal(headers[UPLOAD_KEY_HEADER], undefined);
      assert.equal(cacheControl, 'no-store', `${method} ${path}`);
    }
    assert.ok(seen.some(({ headers }) => headers[COVER_API.keyHeader] === key));

    // Up: a PNG per chunk, whose pixels are the ciphertext the server stored, byte for byte.
    // Chunks go in parallel: in index order, by their paths.
    const byIndex = (a: Seen, b: Seen) => indexOf(a) - indexOf(b);
    const puts = seen.filter(({ method }) => method === 'PUT').sort(byIndex);
    assert.equal(puts.length, chunkCount(size));
    const stored = await readFile(server.services.store.paths(sender.dropKey, info.id).bin);
    const uploaded: Uint8Array[] = [];
    for (const [index, put] of puts.entries()) {
      assert.equal(put.headers['content-type'], 'image/png');
      assert.ok(put.body);
      assert.equal(put.body.length, pngChunkLength(cipherChunkSize(size, index)));
      uploaded.push(decodePngChunk(put.body, cipherChunkSize(size, index)));
    }
    assert.ok(Buffer.concat(uploaded).equals(stored), 'the .bin is the ciphertext sent');

    // Down: a PNG that an independent reader reads, a grey image whose pixels are the chunk.
    const gets = seen.filter(({ path }) => path.endsWith('.png')).sort(byIndex);
    assert.equal(gets.length, chunkCount(size));
    let offset = 0;
    for (const [index, get] of gets.entries()) {
      assert.equal(get.replyType, 'image/png');
      assert.ok(get.reply);
      const image = readPng(get.reply);
      assert.deepEqual(image.chunks, ['IHDR', 'IDAT', 'IEND']);
      assert.equal(image.colourType, 0);
      assert.equal(image.bitDepth, 8);
      assert.equal(image.width, 2048);
      const length = cipherChunkSize(size, index);
      assert.equal(image.height, Math.ceil(length / 2048));
      const pixels = Buffer.from(image.data.filter((_, i) => i % 4 === 0));
      assert.ok(pixels.subarray(0, length).equals(stored.subarray(offset, offset + length)));
      assert.ok(
        pixels.subarray(length).every((byte) => byte === 0),
        'the padding is zeros',
      );
      offset += length;
    }
  });

  test('the plain names are unknown paths, even with a ticket and a key', async () => {
    const drop = await openDrop(server);
    sent.push(drop.password, drop.session.keys.lookupId, drop.session.ticket);
    const headers = {
      authorization: `Bearer ${drop.session.ticket}`,
      [UPLOAD_KEY_HEADER]: key,
      [COVER_API.keyHeader]: key,
      'content-type': 'application/json',
    };
    for (const [method, path] of [...routesOf(ROUTES), ['GET', ROUTES.config] as const]) {
      const body = method === 'POST' || method === 'PUT' ? '{}' : undefined;
      const reply = await rawRequest(server.url, method, path, headers, body);
      assertSameReply(reply, await unknownReply(server, method), `${method} ${path}`);
    }
  });

  test('a request without the ticket or key its route needs finds what an unknown path finds', async () => {
    for (const [route, path] of routesOf(COVER_ROUTES)) {
      for (const method of METHODS) {
        // Opening a drop needs neither: only its own method gets past the path.
        const opening = path === COVER_ROUTES.pow || path === COVER_ROUTES.session;
        if (opening && method === route) continue;
        const reply = await rawRequest(server.url, method, path, {});
        assertSameReply(reply, await unknownReply(server, method), `${method} ${path}`);
      }
    }
    // A request from another site's page, which the cover's page never sends, ticket or not.
    const drop = await openDrop(server);
    sent.push(drop.password, drop.session.keys.lookupId, drop.session.ticket);
    const crossSite: readonly Record<string, string>[] = [
      { 'sec-fetch-site': 'cross-site' },
      { origin: 'https://elsewhere.example' },
    ];
    for (const [method, path] of routesOf(COVER_ROUTES)) {
      for (const from of crossSite) {
        const headers = {
          ...from,
          authorization: `Bearer ${drop.session.ticket}`,
          [COVER_API.keyHeader]: key,
          'content-type': 'application/json',
        };
        const body = method === 'POST' || method === 'PUT' ? '{}' : undefined;
        const reply = await rawRequest(server.url, method, path, headers, body);
        assertSameReply(reply, await unknownReply(server, method), `${method} ${path} cross-site`);
      }
    }
    // A ticket that is there but no longer valid is the API's to answer: the page renews it.
    const stale = await rawRequest(server.url, 'GET', COVER_ROUTES.files, {
      authorization: 'Bearer t1.x.y',
    });
    assert.equal(stale.status, 401);
    assert.equal(JSON.parse(stale.body).error.code, 'TICKET_INVALID');
  });

  test('an upload chunk that isn’t exactly the PNG the page writes is BAD_CHUNK', async () => {
    const drop = await openDrop(server);
    sent.push(drop.password, drop.session.keys.lookupId, drop.session.ticket);
    const size = 5000; // one chunk, three rows of the image
    const length = cipherChunkSize(size, 0);
    const chunk = new Uint8Array(randomBytes(length));
    const png = encodePngChunk(chunk);
    const end = png.length;
    const put = (uploadId: string, body: Uint8Array) =>
      rawRequest(
        server.url,
        'PUT',
        COVER_ROUTES.uploadChunk(uploadId, 0),
        { authorization: `Bearer ${drop.session.ticket}`, 'content-type': 'image/png' },
        body,
      );
    const flipped = (at: number) => {
      const copy = png.slice();
      copy[at] = (copy[at] ?? 0) ^ 0x01;
      return copy;
    };
    const bad: [string, Uint8Array][] = [
      ['the signature', flipped(1)],
      ['the IHDR height', flipped(23)],
      ['the IHDR CRC', flipped(30)],
      ['the zlib header', flipped(42)],
      ['a block length', flipped(44)],
      ['a filter byte', flipped(48)],
      ['a pixel', flipped(60)], // the CRC and the Adler-32 no longer match
      ['the padding', flipped(end - 21)],
      ['the Adler-32', flipped(end - 20)],
      ['the IDAT CRC', flipped(end - 16)],
      ['IEND', flipped(end - 5)],
      ['a byte short', png.subarray(0, end - 1)],
      ['a byte more', Buffer.concat([png, Buffer.from([0])])],
      ['the raw chunk', chunk],
    ];
    // An upload each: a chunk may be sent only a few times before its upload is cancelled.
    for (const [what, body] of bad) {
      const { uploadId } = await begin(drop, key, size);
      const reply = await put(uploadId, body);
      assert.equal(reply.status, 400, what);
      assert.equal(JSON.parse(reply.body).error.code, 'BAD_CHUNK', what);
      // It didn't count.
      await rejectsWith(
        drop.session.withTicket((t) => drop.api.completeUpload(t, key, uploadId)),
        'UPLOAD_INCOMPLETE',
      );
      await drop.session.withTicket((t) => drop.api.cancelUpload(t, uploadId));
    }
    const { uploadId } = await begin(drop, key, size);
    assert.equal((await put(uploadId, png)).status, 204);
    const { file } = await drop.session.withTicket((t) =>
      drop.api.completeUpload(t, key, uploadId),
    );
    const stored = await readFile(server.services.store.paths(drop.dropKey, file.id).bin);
    assert.ok(stored.equals(chunk));
  });

  test('the cover’s page carries the config, and no route does', async () => {
    const config = await configOf(server);
    assert.equal(config.version, undefined);
    assert.equal(config.uploadsEnabled, true);
    assert.equal(config.kdf.salt, server.services.instance.kdfSalt);
    const page = await rawRequest(server.url, 'GET', '/', {});
    assert.match(page.body, new RegExp(`<meta name="${COVER_SETTINGS_META}" content="[\\w-]+" />`));
    const again = await rawRequest(server.url, 'GET', '/', {
      'if-none-match': String(page.headers.etag),
    });
    assert.equal(again.status, 304);
    assertSameReply(
      await rawRequest(server.url, 'GET', ROUTES.config, {}),
      await unknownReply(server, 'GET'),
      'config',
    );
  });

  test('logs never contain the key, the password, the lookup ID, the ticket or a file id', () => {
    assertLogsFree(server, sent);
  });
});

describe('without cover mode', () => {
  let server: TestServer;
  before(async () => {
    server = await startTestServer({ setup: seedPage });
  });
  after(() => server.close());

  test('the cover’s names are unknown paths', async () => {
    for (const [method, path] of routesOf(COVER_ROUTES)) {
      for (const asked of new Set([method, 'GET'])) {
        const reply = await rawRequest(server.url, asked, path, {
          'content-type': 'application/json',
        });
        assertSameReply(reply, await unknownReply(server, asked), `${asked} ${path}`);
      }
    }
  });
});
