/**
 * Opt-in timing of what "Open drop" costs a browser: the PBKDF2 key derivation (WebCrypto) and
 * the proof-of-work worker's hash rate, from which the expected time at each difficulty follows.
 * The mobile projects emulate a screen, not a CPU, and Chromium's CPU throttling slows neither
 * workers nor WebCrypto, so phone times are scaled from these by single-core benchmark ratios.
 * The results tune DD_POW_DIFFICULTY and DD_KDF_ITERATIONS (implementation_plan.md §6, M8).
 *
 *   E2E_MEASURE=1 npx playwright test e2e/measure.spec.ts --workers=1
 */
import { test } from './fixtures.ts';

const KDF_ITERATIONS = 600_000;
/** Each sample solves at this difficulty; the hash rate comes from the nonces found. */
const SAMPLE_DIFFICULTY = 18;
const SAMPLES = 12;

test('measure: key derivation and proof-of-work timing', async ({ page }, testInfo) => {
  test.skip(!process.env.E2E_MEASURE, 'opt-in: E2E_MEASURE=1');
  test.setTimeout(600_000);
  await page.goto('/');
  const kdfMs = await page.evaluate(async (iterations) => {
    const times: number[] = [];
    for (let i = 0; i < 3; i++) {
      const started = performance.now();
      const key = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode('7KQ2-M9XA-PLWN-R4TD-H3VE'),
        'PBKDF2',
        false,
        ['deriveBits'],
      );
      await crypto.subtle.deriveBits(
        {
          name: 'PBKDF2',
          hash: 'SHA-256',
          salt: crypto.getRandomValues(new Uint8Array(16)),
          iterations,
        },
        key,
        256,
      );
      times.push(performance.now() - started);
    }
    return times.sort((a, b) => a - b)[1] ?? Number.NaN;
  }, KDF_ITERATIONS);
  const hashesPerSecond = await page.evaluate(
    async ({ difficulty, samples }) => {
      const worker = new Worker('/pow-worker.js');
      let attempts = 0;
      let ms = 0;
      for (let i = 0; i < samples; i++) {
        const token = crypto.randomUUID();
        const started = performance.now();
        const nonce = await new Promise<number>((resolve, reject) => {
          worker.onmessage = (e: MessageEvent<{ ok: boolean; nonce?: number; error?: string }>) =>
            e.data.ok ? resolve(e.data.nonce ?? 0) : reject(new Error(e.data.error));
          worker.postMessage({ token, difficulty });
        });
        ms += performance.now() - started;
        attempts += nonce + 1;
      }
      worker.terminate();
      return attempts / (ms / 1000);
    },
    { difficulty: SAMPLE_DIFFICULTY, samples: SAMPLES },
  );
  const at = (difficulty: number) => {
    const mean = 2 ** difficulty / hashesPerSecond;
    // Attempts are geometric: 90 % of solves need under ln(10) × the mean.
    return `d${difficulty} ${mean.toFixed(2)} s (p90 ${(mean * Math.LN10).toFixed(2)} s)`;
  };
  const report = [
    `${testInfo.project.name}:`,
    `PBKDF2 ${KDF_ITERATIONS / 1000}k ${(kdfMs / 1000).toFixed(2)} s;`,
    `PoW ${(hashesPerSecond / 1e6).toFixed(2)} M hashes/s →`,
    [18, 19, 20, 21, 22].map(at).join(', '),
  ].join(' ');
  console.log(report);
  await testInfo.attach('timing', { body: report, contentType: 'text/plain' });
});
