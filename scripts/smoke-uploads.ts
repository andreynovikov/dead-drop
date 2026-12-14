/**
 * Smoke run against a live server: many clients upload into one drop at the same moment, through
 * web/src/core (real key derivation, proof-of-work and encryption). Each client opens its own
 * session from its own address (`X-Real-IP`, which the server honours only from
 * DD_TRUSTED_PROXIES: loopback and Docker networks), so the run tests quota accounting, not the
 * per-IP limits. Every upload must either publish or be refused with a quota error, and the drop
 * must hold exactly what was published. The files are deleted afterwards (unless --keep).
 *
 *   SMOKE_UPLOAD_KEY=ddk_… node scripts/smoke-uploads.ts http://127.0.0.1:8080 \
 *     [--uploads 20] [--size 1MB] [--expect-published N] [--keep]
 *
 * The key comes from the environment so it never shows in a process list.
 */
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parseBytes } from '../server/lib/units.ts';
import type { ErrorCode } from '../shared/contract.ts';
import { ApiClient, ApiClientError, type Fetch } from '../web/src/core/api.ts';
import { checkPassword, generateCode } from '../web/src/core/password.ts';
import { DropSession } from '../web/src/core/session.ts';
import { uploadFile } from '../web/src/core/upload.ts';

const QUOTA_CODES: ReadonlySet<string> = new Set<ErrorCode>([
  'QUOTA_DROP_BYTES',
  'QUOTA_DROP_FILES',
  'QUOTA_KEY_DAILY',
  'QUOTA_KEY_LIVE',
  'QUOTA_GLOBAL',
  'DISK_LOW',
]);

export interface SmokeOptions {
  readonly baseUrl: string;
  readonly key: string;
  readonly uploads: number;
  readonly size: number;
  /** Leave the files in the drop (by default they're deleted at the end). */
  readonly keep?: boolean;
  readonly fetch?: Fetch;
}

export interface SmokeReport {
  readonly published: number;
  /** Uploads refused with a quota error, by code. */
  readonly refused: Readonly<Record<string, number>>;
  /** Anything else that went wrong (these fail the run). */
  readonly failed: readonly string[];
  /** The drop's listing once every upload had settled. */
  readonly listed: { readonly files: number; readonly bytes: number };
  readonly seconds: number;
}

export async function smokeUploads(options: SmokeOptions): Promise<SmokeReport> {
  const started = Date.now();
  const baseFetch: Fetch = options.fetch ?? ((input, init) => fetch(input, init));
  // Documentation addresses (TEST-NET-2), one per client. Every request names its client, the
  // first one too: behind a proxy, a request without the header makes the server warn that the
  // proxy sends none, which it says only once per process.
  const address = (i: number): string => `198.51.100.${(i % 254) + 1}`;
  const fromIp =
    (ip: string): Fetch =>
    (input, init) => {
      const headers = new Headers(init.headers);
      headers.set('x-real-ip', ip);
      return baseFetch(input, { ...init, headers });
    };
  const configApi = new ApiClient({ baseUrl: options.baseUrl, fetch: fromIp(address(0)) });
  const config = await configApi.config();
  const check = checkPassword(generateCode());
  if (!check.ok) throw new Error('generated code was refused');

  const sessions = await Promise.all(
    Array.from({ length: options.uploads }, (_, i) => {
      const api = new ApiClient({ baseUrl: options.baseUrl, fetch: fromIp(address(i)) });
      return DropSession.open(api, config, check.password);
    }),
  );

  const results = await Promise.allSettled(
    sessions.map((session, i) =>
      uploadFile(
        session,
        new File([randomBytes(options.size)], `smoke-${i}.bin`, {
          type: 'application/octet-stream',
        }),
        { key: options.key, ttlSeconds: 3600, burn: false },
      ),
    ),
  );
  let published = 0;
  const refused: Record<string, number> = {};
  const failed: string[] = [];
  for (const result of results) {
    if (result.status === 'fulfilled') {
      published++;
      continue;
    }
    const code =
      result.reason instanceof ApiClientError ? result.reason.code : String(result.reason);
    if (QUOTA_CODES.has(code)) refused[code] = (refused[code] ?? 0) + 1;
    else failed.push(code);
  }

  const [first] = sessions;
  if (!first) throw new Error('no uploads');
  const { usage } = await first.refresh();
  if (!options.keep && usage.files > 0) await first.deleteAll(options.key);
  return {
    published,
    refused,
    failed,
    listed: { files: usage.files, bytes: usage.bytes },
    seconds: (Date.now() - started) / 1000,
  };
}

/** What must hold after any run; returns the broken rules (empty when the run passed). */
export function smokeProblems(
  report: SmokeReport,
  options: Pick<SmokeOptions, 'uploads' | 'size'> & { readonly expectPublished?: number },
): string[] {
  const problems: string[] = [];
  const refused = Object.values(report.refused).reduce((sum, n) => sum + n, 0);
  if (report.failed.length > 0) problems.push(`unexpected failures: ${report.failed.join(', ')}`);
  if (report.published + refused + report.failed.length !== options.uploads) {
    problems.push('some uploads never settled');
  }
  if (report.listed.files !== report.published) {
    problems.push(`${report.published} published, but the drop lists ${report.listed.files}`);
  }
  if (report.listed.bytes !== report.published * options.size) {
    problems.push(
      `the drop holds ${report.listed.bytes} bytes, expected ${report.published * options.size}`,
    );
  }
  if (options.expectPublished !== undefined && report.published !== options.expectPublished) {
    problems.push(`${report.published} published, expected ${options.expectPublished}`);
  }
  return problems;
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      uploads: { type: 'string', default: '20' },
      size: { type: 'string', default: '1MB' },
      'expect-published': { type: 'string' },
      keep: { type: 'boolean', default: false },
    },
  });
  const [baseUrl] = positionals;
  const key = process.env.SMOKE_UPLOAD_KEY ?? '';
  if (!baseUrl || key === '') {
    process.stderr.write(
      'usage: SMOKE_UPLOAD_KEY=ddk_… node scripts/smoke-uploads.ts <base URL> …\n',
    );
    return 2;
  }
  const uploads = Number(values.uploads);
  const size = parseBytes(values.size);
  const expect = values['expect-published'];
  const report = await smokeUploads({ baseUrl, key, uploads, size, keep: values.keep });
  process.stdout.write(`${JSON.stringify(report)}\n`);
  const problems = smokeProblems(report, {
    uploads,
    size,
    ...(expect !== undefined && { expectPublished: Number(expect) }),
  });
  for (const problem of problems) process.stderr.write(`FAIL: ${problem}\n`);
  return problems.length === 0 ? 0 : 1;
}

// Run as a script, not when a test imports it.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    },
  );
}
