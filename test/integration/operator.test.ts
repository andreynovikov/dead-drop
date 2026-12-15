/**
 * The operator's details (DD_OPERATOR_*, M17) reach the page through the config, exactly as they
 * were checked, and only when set; cover mode refuses to start with them.
 */
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { ConfigError } from '../../server/config.ts';
import { seedPage } from '../helpers/cover.ts';
import { configOf } from '../helpers/drops.ts';
import { startTestServer, type TestServer } from '../helpers/server.ts';

const SETTINGS = {
  DD_OPERATOR_NAME: ' <b>Müller</b> & شركاء ',
  DD_OPERATOR_PRIVACY_URL: 'https://example.org/privacy?lang=de',
  DD_OPERATOR_IMPRINT_URL: 'HTTPS://EXAMPLE.org/impressum',
  DD_OPERATOR_CONTACT_URL: 'mailto:office@example.org',
};

const EXPECTED = {
  name: '<b>Müller</b> & شركاء',
  privacyUrl: 'https://example.org/privacy?lang=de',
  imprintUrl: 'https://example.org/impressum',
  contactUrl: 'mailto:office@example.org',
};

describe('the operator’s details in the config', () => {
  let server: TestServer;
  let sub: TestServer;
  let plain: TestServer;

  before(async () => {
    server = await startTestServer({ env: SETTINGS });
    sub = await startTestServer({
      env: { DD_BASE_PATH: '/tools/drop', DD_OPERATOR_CONTACT_URL: 'https://example.org/c' },
    });
    plain = await startTestServer();
  });

  after(async () => {
    await server.close();
    await sub.close();
    await plain.close();
  });

  test('as they were checked: trimmed, and each URL as the URL parser writes it', async () => {
    const config = await configOf(server);
    assert.deepEqual(config.operator, EXPECTED);
    assert.equal(config.version, '0.0.0-test');
  });

  test('only those that are set, under a base path too', async () => {
    const config = await configOf(sub);
    assert.deepEqual(config.operator, { contactUrl: 'https://example.org/c' });
  });

  test('none set, no field: the config is what it was before', async () => {
    const config = await configOf(plain);
    assert.equal('operator' in config, false);
  });
});

describe('cover mode and the operator’s details', () => {
  test('refuses to start with any of them', async () => {
    for (const [key, value] of Object.entries(SETTINGS)) {
      await assert.rejects(
        startTestServer({ env: { DD_COVER: 'on', [key]: value } }),
        (err: unknown) =>
          err instanceof ConfigError &&
          err.message === `DD_COVER=on shows no operator details: unset ${key}`,
      );
    }
  });

  test('starts with them all empty, and its page carries none', async () => {
    const empty = Object.fromEntries(Object.keys(SETTINGS).map((key) => [key, '']));
    const cover = await startTestServer({ env: { DD_COVER: 'on', ...empty }, setup: seedPage });
    try {
      const config = await configOf(cover);
      assert.equal('operator' in config, false);
    } finally {
      await cover.close();
    }
  });
});
