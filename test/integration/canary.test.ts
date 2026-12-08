/**
 * Plaintext canary: upload files whose names, types and contents carry unique markers, through
 * the browser's own code, then scan every byte the server keeps (the data dir and its logs). If
 * any marker shows up, raw or encoded, the encryption path is broken: the failure this test
 * exists for is the silent kind, where everything "works" but nothing was encrypted. The same
 * scan looks for the password and for every key derived from it (derived here independently with
 * node:crypto).
 */
import assert from 'node:assert/strict';
import { hkdfSync, pbkdf2Sync, randomBytes } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { describe, test } from 'node:test';
import { CHUNK_SIZE, HKDF_INFO } from '../../shared/contract.ts';
import { base64urlDecode } from '../../shared/encoding.ts';
import { BlobSink, downloadFile } from '../../web/src/core/download.ts';
import { generateCode } from '../../web/src/core/password.ts';
import { uploadFile } from '../../web/src/core/upload.ts';
import { byteForms, filesUnder, textForms } from '../helpers/canary.ts';
import { addKeyWithCli } from '../helpers/cli.ts';
import { openDrop } from '../helpers/drops.ts';
import { startTestServer } from '../helpers/server.ts';

describe('plaintext canary', () => {
  test('the scanner finds a marker at any position in base64 text', () => {
    const marker = Buffer.from(`canary-${randomBytes(12).toString('hex')}`);
    for (let prefix = 0; prefix < 6; prefix++) {
      const blob = Buffer.concat([randomBytes(prefix), marker, randomBytes(5)]);
      for (const encoded of [blob.toString('base64url'), blob.toString('base64')]) {
        const hay = Buffer.from(encoded);
        assert.ok(
          byteForms(marker).some((f) => hay.includes(f)),
          `prefix ${prefix}`,
        );
      }
    }
  });

  test('no marker, password or key ever reaches the disk or the logs', async () => {
    const tag = randomBytes(9).toString('base64url');
    const markers = {
      nameAscii: `CANARY-NAME-${tag}-ascii.txt`,
      nameUnicode: `Канарейка-${tag}-名前-🐤.bin`,
      nameRtl: `קנרית-${tag}-ملف.dat`,
      type: `application/x-canary-${tag}`,
      contentAscii: `CANARY-CONTENT-${tag}-ascii`,
      contentUnicode: `СОДЕРЖИМОЕ-${tag}-内容-🐤`,
    };
    const content = Buffer.from(`${markers.contentAscii} ${markers.contentUnicode}\n`);

    // A multi-chunk file with markers at the start, across the chunk boundary and at the end.
    const big = randomBytes(2 * CHUNK_SIZE + 1000);
    for (const at of [0, CHUNK_SIZE - 20, 2 * CHUNK_SIZE + 1000 - content.length]) {
      content.copy(big, at);
    }
    const sources = [
      new File([content.toString().repeat(5)], markers.nameAscii, { type: markers.type }),
      new File([big], markers.nameUnicode, { type: markers.type }),
      new File([content], markers.nameRtl, { type: 'text/plain' }),
    ];

    let key = '';
    const server = await startTestServer({
      setup: async (dir) => {
        key = (await addKeyWithCli(dir, 'alice')).key;
      },
    });
    let stopped = false;
    try {
      const password = generateCode();
      const drop = await openDrop(server, { password });
      const infos = [];
      for (const [i, source] of sources.entries()) {
        infos.push(
          await uploadFile(drop.session, source, { key, ttlSeconds: 3600, burn: i === 2 }),
        );
      }
      // Positive control: the markers really are in what comes back out (and the burn file gets
      // claimed, so its record is rewritten too).
      for (const [i, info] of infos.entries()) {
        const sink = new BlobSink();
        const { meta } = await downloadFile(drop.session, info, () => sink);
        assert.equal(meta.name, sources[i]?.name);
        const bytes = Buffer.from(await sink.blob().arrayBuffer());
        assert.ok(bytes.includes(Buffer.from(markers.contentUnicode)));
      }

      // Every secret, derived independently of web/src/core.
      const config = await drop.api.config();
      const master = pbkdf2Sync(
        Buffer.from(password, 'utf8'),
        base64urlDecode(config.kdf.salt),
        config.kdf.iterations,
        32,
        'sha256',
      );
      const hkdf = (salt: Uint8Array, info: string) =>
        Buffer.from(hkdfSync('sha256', master, salt, Buffer.from(info), 32));
      const lookupId = hkdf(new Uint8Array(0), HKDF_INFO.lookup);
      assert.equal(lookupId.toString('base64url'), drop.session.keys.lookupId, 'same derivation');
      const keys = [
        master,
        lookupId,
        hkdf(new Uint8Array(0), HKDF_INFO.meta),
        ...infos.map((info) => hkdf(base64urlDecode(info.fileSalt), HKDF_INFO.file)),
      ];

      await server.stop(); // flushes everything the server writes on shutdown
      stopped = true;

      const forbidden: { readonly label: string; readonly forms: Buffer[] }[] = [
        ...Object.entries(markers).map(([label, text]) => ({ label, forms: textForms(text) })),
        { label: 'password', forms: textForms(password) },
        ...keys.map((k, i) => ({ label: `derived key ${i}`, forms: byteForms(k) })),
      ];
      const places = [
        { label: 'server logs', bytes: Buffer.from(server.logText()) },
        ...(await Promise.all(
          (
            await filesUnder(server.dataDir)
          ).map(async (path) => ({
            label: path.slice(server.dataDir.length),
            bytes: await readFile(path),
          })),
        )),
      ];
      const scanned = places.reduce((sum, p) => sum + p.bytes.length, 0);
      assert.ok(places.length >= 1 + 3 + 3 * 2, 'logs, instance, keys, usage and every file');
      assert.ok(scanned > big.length, 'the ciphertext itself was scanned');
      for (const place of places) {
        for (const { label, forms } of forbidden) {
          const leak = forms.find((form) => place.bytes.includes(form));
          assert.equal(leak, undefined, `${label} found in ${place.label}`);
        }
      }
    } finally {
      if (stopped) await rm(server.dataDir, { recursive: true, force: true });
      else await server.close();
    }
  });
});
