/**
 * Proof-of-work solver in a Web Worker, so opening a drop never freezes the page. The page posts
 * a PowRequest and gets back a PowReply; it terminates the worker to cancel.
 */
import { solvePow } from '../core/pow.ts';
import type { PowReply, PowRequest } from './pow-protocol.ts';

self.addEventListener('message', (event: MessageEvent<PowRequest>) => {
  const { token, difficulty } = event.data;
  solvePow(token, difficulty, { batchSize: 250_000 }).then(
    (nonce) => self.postMessage({ ok: true, nonce } satisfies PowReply),
    (err: unknown) =>
      self.postMessage({
        ok: false,
        error: err instanceof Error ? err.message : 'failed',
      } satisfies PowReply),
  );
});
