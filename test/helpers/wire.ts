/**
 * An instrumented `fetch` for driving web/src/core against a real server over a bad network:
 * it records every request and can hold requests back, drop them, lose their replies or fake
 * server errors.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { API_PREFIX, type ErrorBody, type ErrorCode } from '../../shared/contract.ts';
import type { Fetch } from '../../web/src/core/api.ts';

export interface Call {
  readonly method: string;
  /** Path below /api/v1, e.g. `/uploads/<id>/chunks/0`. */
  readonly path: string;
  /** 1 for the first request with this method and path, 2 for the first retry… */
  readonly attempt: number;
  /** Sent to outlive the page (`keepalive`). */
  readonly keepalive: boolean;
}

/** What to do with a request: pass it on, fail it, fake a reply, or send it and lose the reply. */
export type Fault = undefined | 'network' | 'lost' | Response;

export const CHUNK_PATH = /\/chunks\/(\d+)$/;

/** The chunk index of a chunk request (PUT for uploads, GET for downloads). */
export function chunkOf(call: Call, method = 'PUT'): number | undefined {
  const match = CHUNK_PATH.exec(call.path);
  return call.method === method && match ? Number(match[1]) : undefined;
}

export function errorReply(
  status: number,
  code: ErrorCode | string,
  headers: Readonly<Record<string, string>> = {},
): Response {
  const body: ErrorBody = { error: { code: code as ErrorCode, message: code } };
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

/** A RATE_LIMITED refusal as nginx and the app send it, asking for `seconds`. */
export const rateLimited = (seconds: number): Response =>
  errorReply(429, 'RATE_LIMITED', { 'retry-after': String(seconds) });

export class Wire {
  readonly calls: Call[] = [];
  maxInFlightChunks = 0;
  /** Delay before each chunk request is passed on, so concurrent ones overlap visibly. */
  chunkDelayMs = 0;
  /** Holds a request back until the returned promise settles. */
  hold: (call: Call) => Promise<void> | undefined = () => undefined;
  fault: (call: Call) => Fault = () => undefined;
  onResponse: (call: Call, res: Response) => void = () => undefined;
  private inFlightChunks = 0;
  private readonly attempts = new Map<string, number>();

  readonly fetch: Fetch = async (url, init) => {
    const method = init.method ?? 'GET';
    const path = new URL(url).pathname.slice(API_PREFIX.length);
    const id = `${method} ${path}`;
    const attempt = (this.attempts.get(id) ?? 0) + 1;
    this.attempts.set(id, attempt);
    const call: Call = { method, path, attempt, keepalive: init.keepalive === true };
    this.calls.push(call);
    const isChunk = CHUNK_PATH.test(path);
    if (isChunk) this.maxInFlightChunks = Math.max(this.maxInFlightChunks, ++this.inFlightChunks);
    try {
      if (isChunk && this.chunkDelayMs > 0) await sleep(this.chunkDelayMs);
      await this.hold(call);
      const fault = this.fault(call);
      if (fault === 'network') throw new TypeError('fetch failed');
      if (fault instanceof Response) return fault;
      const res = await fetch(url, init);
      if (fault === 'lost') {
        await res.arrayBuffer();
        throw new TypeError('fetch failed');
      }
      this.onResponse(call, res);
      return res;
    } finally {
      if (isChunk) this.inFlightChunks--;
    }
  };

  count(method: string, pattern: RegExp): number {
    return this.calls.filter((c) => c.method === method && pattern.test(c.path)).length;
  }
}

/** A promise plus the function that resolves it (for `hold`). */
export function gate(): { readonly opened: Promise<void>; open(): void } {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}
