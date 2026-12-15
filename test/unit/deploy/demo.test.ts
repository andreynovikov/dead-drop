/**
 * The public demo's app (deploy/demo/): compose.yml runs a released image and gives it its settings
 * only through dead-drop.yaml (M18), which loads as the image would load it, with the limits the
 * demo's README and landing page quote. A mistake here fails CI rather than the demo's next start.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadSettings } from '../../../server/config.ts';

const DEMO = fileURLToPath(new URL('../../../deploy/demo/', import.meta.url));
const COMPOSE = readFileSync(`${DEMO}compose.yml`, 'utf8');
/** What the image sets itself (Dockerfile), which the file can't override. */
const IMAGE_ENV = { DD_HOST: '0.0.0.0', DD_PORT: '8080', DD_DATA_DIR: '/data' };
const MiB = 1024 ** 2;

test('compose.yml runs a released image and mounts the settings file, read-only', () => {
  assert.match(COMPOSE, /^ {4}image: andreygnovikov\/dead-drop:\d+\.\d+\.\d+$/m);
  assert.match(COMPOSE, /^ {6}- \.\/dead-drop\.yaml:\/etc\/dead-drop\/config\.yaml:ro$/m);
});

test('compose.yml sets no setting but DD_CONFIG: the settings live in the file', () => {
  const variables = [...COMPOSE.matchAll(/^\s+(DD_[A-Z_]+):/gm)].map((m) => m[1]);
  assert.deepEqual(variables, ['DD_CONFIG']);
  assert.match(COMPOSE, /^ {6}DD_CONFIG: \/etc\/dead-drop\/config\.yaml$/m);
});

test('dead-drop.yaml loads, with the demo’s limits, and nothing overrides it', () => {
  const { config, file } = loadSettings({ ...IMAGE_ENV, DD_CONFIG: `${DEMO}dead-drop.yaml` });
  assert.deepEqual(file?.overridden, []);
  assert.deepEqual(config.trustedProxies, ['172.30.99.1/32']);
  assert.deepEqual(
    {
      maxFileBytes: config.limits.maxFileBytes,
      maxDropBytes: config.limits.maxDropBytes,
      maxDropFiles: config.limits.maxDropFiles,
      keyDailyBytes: config.limits.keyDailyBytes,
      keyLiveBytes: config.limits.keyLiveBytes,
      maxTotalBytes: config.limits.maxTotalBytes,
      maxTotalFiles: config.limits.maxTotalFiles,
      minFreeBytes: config.limits.minFreeBytes,
    },
    {
      maxFileBytes: MiB,
      maxDropBytes: 5 * MiB,
      maxDropFiles: 10,
      keyDailyBytes: 512 * MiB,
      keyLiveBytes: 256 * MiB,
      maxTotalBytes: 256 * MiB,
      maxTotalFiles: 1000,
      minFreeBytes: 2048 * MiB,
    },
  );
  assert.deepEqual(config.ttl, {
    choicesSeconds: [600, 1800, 3600],
    defaultSeconds: 600,
    maxSeconds: 3600,
  });
  assert.equal(config.rates.uploadsPerIpHour, 20);
  assert.equal(config.rates.activeUploadsPerIp, 2);
  // The compressor's cover would hide the demo, and its operator is the project.
  assert.equal(config.cover, false);
  assert.equal(config.operator, null);
});
