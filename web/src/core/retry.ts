/** Retry and cancellation plumbing shared by uploads and downloads. */
import { ApiClientError } from './api.ts';

/** Retries per request after the first attempt (decision 21). */
export const DEFAULT_RETRIES = 3;

export interface RetryPolicy {
  /** Retries after the first attempt. */
  readonly retries?: number;
  /** Delay before retry number `attempt` (1-based). */
  readonly retryDelayMs?: (attempt: number) => number;
}

/** 0.5 s, 1 s, 2 s … with ±25 % jitter so many clients don't retry in lockstep. */
export function backoffDelay(attempt: number): number {
  return 500 * 2 ** (attempt - 1) * (0.75 + Math.random() * 0.5);
}

/** Runs `attempt`, retrying transient API failures (ApiClientError.retryable) with backoff. */
export async function withRetries<T>(
  attempt: () => Promise<T>,
  policy: RetryPolicy,
  signal?: AbortSignal,
): Promise<T> {
  const retries = policy.retries ?? DEFAULT_RETRIES;
  const delay = policy.retryDelayMs ?? backoffDelay;
  for (let failures = 0; ; failures++) {
    try {
      return await attempt();
    } catch (err) {
      const retryable = err instanceof ApiClientError && err.retryable;
      if (signal?.aborted || !retryable || failures >= retries) throw err;
      await sleep(delay(failures + 1), signal);
    }
  }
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
