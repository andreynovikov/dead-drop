/** Retry and cancellation plumbing shared by uploads and downloads. */
import { ApiClientError } from './api.ts';

/** Retries per request after the first attempt (decision 21). */
export const DEFAULT_RETRIES = 3;

/**
 * A request refused as one too many (RATE_LIMITED) with a Retry-After of at most this many seconds
 * is sent again once that time has passed: nginx's general limit and the app's cap on transfers at
 * once ask for 1 s (review L13). A longer wait is a real budget running out, and the refusal stands.
 */
export const RATE_LIMIT_WAIT_MAX_SECONDS = 10;
/** Refusals one request waits out, besides its retries; then the refusal stands. */
export const RATE_LIMIT_WAITS = 10;

export interface RetryPolicy {
  /** Retries after the first attempt. */
  readonly retries?: number;
  /** Delay before retry number `attempt` (1-based). */
  readonly retryDelayMs?: (attempt: number) => number;
  /** Delay before sending again a request refused with `Retry-After: seconds`. */
  readonly rateLimitDelayMs?: (seconds: number) => number;
}

/** 0.5 s, 1 s, 2 s … with ±25 % jitter so many clients don't retry in lockstep. */
export function backoffDelay(attempt: number): number {
  return 500 * 2 ** (attempt - 1) * (0.75 + Math.random() * 0.5);
}

/** What Retry-After asks for, and up to a quarter more, so refused requests don't return together. */
export function rateLimitDelay(seconds: number): number {
  return seconds * 1000 * (1 + Math.random() * 0.25);
}

/**
 * Runs `attempt`, retrying transient API failures (ApiClientError.retryable) with backoff, and
 * waiting out short rate limits (RATE_LIMIT_WAIT_MAX_SECONDS). `retries: 0` keeps only the latter.
 */
export async function withRetries<T>(
  attempt: () => Promise<T>,
  policy: RetryPolicy,
  signal?: AbortSignal,
): Promise<T> {
  const retries = policy.retries ?? DEFAULT_RETRIES;
  const delay = policy.retryDelayMs ?? backoffDelay;
  const rateLimitDelayMs = policy.rateLimitDelayMs ?? rateLimitDelay;
  let failures = 0;
  let waits = 0;
  for (;;) {
    try {
      return await attempt();
    } catch (err) {
      if (signal?.aborted) throw err;
      const seconds = shortRateLimit(err);
      if (seconds !== undefined && waits < RATE_LIMIT_WAITS) {
        waits++;
        await sleep(rateLimitDelayMs(seconds), signal);
        continue;
      }
      const retryable = err instanceof ApiClientError && err.retryable;
      if (!retryable || failures >= retries) throw err;
      failures++;
      await sleep(delay(failures), signal);
    }
  }
}

/** The Retry-After of a RATE_LIMITED refusal worth waiting out, in seconds. */
function shortRateLimit(err: unknown): number | undefined {
  if (!(err instanceof ApiClientError) || err.code !== 'RATE_LIMITED') return undefined;
  const seconds = err.retryAfterSeconds;
  if (seconds === undefined || seconds < 0 || seconds > RATE_LIMIT_WAIT_MAX_SECONDS)
    return undefined;
  return seconds;
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Settles as `promise` does, or rejects with `signal`'s reason as soon as it aborts: for waits
 * that don't watch the signal themselves, such as a sink the browser stopped reading.
 */
export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/**
 * A controller of our own that also aborts when `outer` does, so a failing part of a transfer
 * can stop its siblings even if the caller never aborts. Call `dispose` when done.
 */
export function linkedController(outer: AbortSignal | undefined): {
  readonly controller: AbortController;
  dispose(): void;
} {
  const controller = new AbortController();
  const forward = () => controller.abort(outer?.reason);
  if (outer?.aborted) forward();
  else outer?.addEventListener('abort', forward, { once: true });
  return { controller, dispose: () => outer?.removeEventListener('abort', forward) };
}
