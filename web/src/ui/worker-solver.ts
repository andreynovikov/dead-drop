/**
 * Runs the proof of work in a Web Worker (web/src/workers/pow.ts) so the page stays responsive. If
 * the worker can't start, it solves on the page's thread instead. Aborting terminates the worker.
 * The app's worker is pow-worker.js (pow-client.ts); the cover page (M13) has one of its own.
 */
import { type PowSolver, solvePowInline } from '../core/pow.ts';
import type { PowReply, PowRequest } from '../workers/pow-protocol.ts';

export function workerSolver(url: string): PowSolver {
  return (token, difficulty, signal) => {
    let worker: Worker;
    try {
      worker = new Worker(url);
    } catch {
      return solvePowInline(token, difficulty, signal);
    }
    return new Promise<number>((resolve, reject) => {
      const finish = (): void => {
        worker.terminate();
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = (): void => {
        finish();
        reject(signal?.reason);
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      worker.addEventListener('message', (event: MessageEvent<PowReply>) => {
        finish();
        if (event.data.ok) resolve(event.data.nonce);
        else reject(new Error(event.data.error));
      });
      worker.addEventListener('error', (event) => {
        // The script failed to load or crashed: fall back to the page's thread.
        event.preventDefault();
        finish();
        solvePowInline(token, difficulty, signal).then(resolve, reject);
      });
      worker.postMessage({ token, difficulty } satisfies PowRequest);
    });
  };
}
