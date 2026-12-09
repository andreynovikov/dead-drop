/**
 * Stopping the server (M8): requests in flight finish, idle keep-alive connections don't hold it
 * open, a request that outlasts the grace period is cut, and SIGTERM ends the real process
 * cleanly after flushing key usage.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { chargedBytes } from '../../server/domain/records.ts';
import { ROUTES } from '../../shared/contract.ts';
import type { Bytes } from '../../shared/encoding.ts';
import { ApiClient } from '../../web/src/core/api.ts';
import { checkPassword, generateCode } from '../../web/src/core/password.ts';
import { DropSession } from '../../web/src/core/session.ts';
import { addKeyWithCli } from '../helpers/cli.ts';
import {
  assertLogsFree,
  begin,
  type Drop,
  dropSecrets,
  fakeChunk,
  openDrop,
  publish,
} from '../helpers/drops.ts';
import { startTestServer, type TestServer } from '../helpers/server.ts';

const SIZE = 1000;

/** A chunk PUT whose body is sent in two halves: the second only when `finish()` is called. */
function halfSentChunk(baseUrl: string, ticket: string, uploadId: string, body: Bytes) {
  const { hostname, port } = new URL(baseUrl);
  let finish = (): void => undefined;
  const response = new Promise<{ status: number; connection: string | undefined }>(
    (resolvePut, reject) => {
      const req = httpRequest(
        {
          hostname,
          port,
          method: 'PUT',
          path: ROUTES.uploadChunk(uploadId, 0),
          headers: {
            authorization: `Bearer ${ticket}`,
            'content-type': 'application/octet-stream',
            'content-length': String(body.length),
          },
        },
        (res) => {
          res.resume();
          res.on('end', () =>
            resolvePut({ status: res.statusCode ?? 0, connection: res.headers.connection }),
          );
        },
      );
      req.on('error', reject);
      const half = Math.floor(body.length / 2);
      req.write(body.subarray(0, half));
      finish = () => req.end(body.subarray(half));
    },
  );
  return { response, finish: () => finish() };
}

describe('stopping the server', () => {
  const setup = async (): Promise<{ server: TestServer; drop: Drop; key: string }> => {
    let key = '';
    const server = await startTestServer({
      setup: async (dir) => {
        key = (await addKeyWithCli(dir, 'alice')).key;
      },
    });
    return { server, drop: await openDrop(server), key };
  };

  test('a request in flight when the server stops still completes', async () => {
    const { server, drop, key } = await setup();
    try {
      const { uploadId } = await begin(drop, key, SIZE);
      // 'request' fires once the headers are parsed: the handler is running.
      const arrived = once(server.server, 'request');
      const put = halfSentChunk(server.url, drop.session.ticket, uploadId, fakeChunk(SIZE, 0));
      await arrived;
      const started = Date.now();
      const stopped = server.stop();
      await new Promise((r) => setTimeout(r, 200));
      put.finish();
      assert.equal((await put.response).status, 204);
      await stopped;
      assert.ok(Date.now() - started < 2_000, 'stopped as soon as the request was done');
      assert.equal(
        server.logs.some((l) => l.event === 'server.shutdown_cut'),
        false,
      );
      assertLogsFree(server, [...dropSecrets(drop), key, uploadId]);
    } finally {
      await rm(server.dataDir, { recursive: true, force: true });
    }
  });

  test('idle keep-alive connections don’t hold the server open', async () => {
    const { server, drop } = await setup();
    try {
      // fetch keeps its connection alive after each response.
      await drop.api.config();
      await drop.session.refresh();
      const started = Date.now();
      await server.stop();
      assert.ok(Date.now() - started < 1_000, `took ${Date.now() - started} ms`);
    } finally {
      await rm(server.dataDir, { recursive: true, force: true });
    }
  });

  test('a request still running at the deadline is cut, and the server stops', async () => {
    const { server, drop, key } = await setup();
    try {
      const { uploadId } = await begin(drop, key, SIZE);
      const arrived = once(server.server, 'request');
      const put = halfSentChunk(server.url, drop.session.ticket, uploadId, fakeChunk(SIZE, 0));
      const outcome = put.response.then(
        () => 'answered',
        () => 'cut',
      );
      await arrived;
      const started = Date.now();
      await server.stop(300);
      const took = Date.now() - started;
      assert.ok(took >= 290 && took < 2_000, `took ${took} ms`);
      assert.equal(await outcome, 'cut');
      const cut = server.logs.find((l) => l.event === 'server.shutdown_cut');
      assert.deepEqual(cut && { level: cut.level, requests: cut.requests }, {
        level: 'warn',
        requests: 1,
      });
    } finally {
      await rm(server.dataDir, { recursive: true, force: true });
    }
  });

  test('SIGTERM (even twice) ends the process with code 0, after flushing key usage', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'dead-drop-sigterm-'));
    try {
      const { key, record } = await addKeyWithCli(dataDir, 'alice');
      const child = spawn(
        process.execPath,
        [resolve(import.meta.dirname, '../../server/cli.ts'), 'serve'],
        {
          env: {
            PATH: process.env.PATH,
            DD_HOST: '127.0.0.1',
            DD_PORT: '0',
            DD_DATA_DIR: dataDir,
            DD_WEB_DIR: join(dataDir, 'web'),
            DD_KDF_ITERATIONS: '100000',
            DD_POW_DIFFICULTY: '8',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let output = '';
      child.stdout.on('data', (d: Buffer) => {
        output += d.toString();
      });
      child.stderr.on('data', (d: Buffer) => {
        output += d.toString();
      });
      const exited = new Promise<number | null>((done) => child.once('exit', (code) => done(code)));
      const events = () =>
        output
          .split('\n')
          .filter((line) => line.startsWith('{'))
          .map((line) => JSON.parse(line) as Record<string, unknown>);
      let url = '';
      for (let i = 0; i < 200 && !url; i++) {
        url = String(events().find((e) => e.event === 'server.started')?.url ?? '');
        if (!url) await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(url, `the server didn't start:\n${output}`);

      const password = generateCode();
      const check = checkPassword(password);
      assert.ok(check.ok);
      const api = new ApiClient({ baseUrl: url });
      const session = await DropSession.open(api, await api.config(), check.password);
      const drop = { api, session, password, dropKey: '' } satisfies Drop;
      await publish(drop, key, SIZE);

      // A chunk upload in flight keeps the stop going while a second SIGTERM arrives (as when a
      // whole process group is signalled): it must not cut the stop short.
      const { uploadId } = await begin(drop, key, SIZE);
      const put = halfSentChunk(url, session.ticket, uploadId, fakeChunk(SIZE, 0));
      await new Promise((r) => setTimeout(r, 200));
      child.kill('SIGTERM');
      while (!events().some((e) => e.event === 'server.stopping')) {
        await new Promise((r) => setTimeout(r, 10));
      }
      child.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 200));
      put.finish();
      assert.equal((await put.response).status, 204);
      assert.equal(await exited, 0, output);
      assert.deepEqual(
        events()
          .map((e) => e.event)
          .filter((e) => String(e).startsWith('server.')),
        ['server.started', 'server.stopping', 'server.stopped'],
      );
      // Usage is flushed every 60 s, and at shutdown.
      const usage = JSON.parse(await readFile(join(dataDir, 'key-usage.json'), 'utf8')) as {
        keys: Record<string, { totalBytes: number }>;
      };
      assert.equal(usage.keys[record.id]?.totalBytes, chargedBytes(SIZE));
      for (const secret of [password, key, session.keys.lookupId, session.ticket]) {
        assert.equal(output.includes(secret), false, 'logs never contain secrets');
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
