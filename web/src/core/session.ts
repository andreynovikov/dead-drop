/**
 * An open drop: the keys derived from its password plus a session ticket. Opening runs the slow
 * key derivation and the proof of work in parallel; the drop's keys then mix in the drop secret
 * the session brings. When the ticket expires, `withTicket` quietly opens a new session (one new
 * proof of work, no new key derivation) and retries once.
 */

import {
  CHUNK_REQUESTS_AT_ONCE,
  type DropUsage,
  type FileInfo,
  type FilesResponse,
  type PowSolution,
  type PublicConfig,
  type SessionResponse,
} from '../../../shared/contract.ts';
import { type Bytes, base64urlDecode } from '../../../shared/encoding.ts';
import { type ApiClient, ApiClientError } from './api.ts';
import {
  CryptoError,
  type DropKeys,
  deriveDropKeys,
  derivePasswordKeys,
  type PasswordKeys,
} from './crypto.ts';
import type { CanonicalPassword } from './password.ts';
import { type PowSolver, solvePowInline } from './pow.ts';
import { type RetryPolicy, untilAborted, withRetries } from './retry.ts';
import { Slots } from './slots.ts';

export type { PowSolver };
export { solvePowInline };

/** The two slow steps of opening a drop, which run in parallel. */
export type OpenStep = 'keys' | 'pow';

export interface OpenDropOptions {
  readonly solvePow?: PowSolver;
  readonly signal?: AbortSignal;
  /** Called as each slow step finishes (for staged progress in the UI). */
  readonly onStep?: (step: OpenStep) => void;
}

async function solveChallenge(
  api: ApiClient,
  solve: PowSolver,
  signal: AbortSignal | undefined,
): Promise<PowSolution> {
  const { token, difficulty } = await api.pow(signal);
  return { token, nonce: await solve(token, difficulty, signal) };
}

/** The drop secret of a session reply; one from a server that sends none can't open the drop. */
function dropSecretOf(response: SessionResponse): Bytes {
  const text: unknown = response.dropSecret;
  if (typeof text !== 'string') throw new CryptoError('BAD_PARAMS', 'no drop secret');
  try {
    return base64urlDecode(text);
  } catch {
    throw new CryptoError('BAD_PARAMS', 'the drop secret is not base64url');
  }
}

/** A session renewal in progress, shared by everyone who needs a new ticket meanwhile. */
interface Renewal {
  readonly done: Promise<void>;
  readonly controller: AbortController;
  /** Callers still waiting for it; when none are left, it is stopped. */
  waiters: number;
}

export class DropSession {
  readonly api: ApiClient;
  readonly keys: DropKeys;
  private readonly solve: PowSolver;
  private current: SessionResponse;
  private renewal: Renewal | undefined;
  /** Uploads begun from this page that are still running. */
  /**
   * Every chunk request of this page's transfers runs in one of these, so uploads and downloads
   * together stay under the server's cap per ticket (CHUNK_REQUESTS_PER_TICKET).
   */
  readonly chunkSlots = new Slots(CHUNK_REQUESTS_AT_ONCE);
  private readonly uploading = new Set<string>();
  /** Uploads that stopped (failed or cancelled) whose release hasn't reached the server yet. */
  private readonly unreleased = new Set<string>();

  private constructor(api: ApiClient, keys: DropKeys, response: SessionResponse, solve: PowSolver) {
    this.api = api;
    this.keys = keys;
    this.current = response;
    this.solve = solve;
  }

  static async open(
    api: ApiClient,
    config: PublicConfig,
    password: CanonicalPassword,
    options: OpenDropOptions = {},
  ): Promise<DropSession> {
    const solve = options.solvePow ?? solvePowInline;
    const done =
      <T>(step: OpenStep) =>
      (value: T): T => {
        options.onStep?.(step);
        return value;
      };
    const [passwordKeys, pow] = await Promise.all([
      derivePasswordKeys(password, {
        iterations: config.kdf.iterations,
        salt: base64urlDecode(config.kdf.salt),
      }).then(done<PasswordKeys>('keys')),
      solveChallenge(api, solve, options.signal).then(done<PowSolution>('pow')),
    ]);
    options.signal?.throwIfAborted();
    const response = await api.session({ lookupId: passwordKeys.lookupId, pow }, options.signal);
    return DropSession.fromOpened(api, passwordKeys, response, solve);
  }

  /**
   * Completes a session someone else opened: the cover page (M13) derives the password's keys and
   * opens the session itself, then hands both to the app.
   */
  static async fromOpened(
    api: ApiClient,
    passwordKeys: PasswordKeys,
    response: SessionResponse,
    solve: PowSolver = solvePowInline,
  ): Promise<DropSession> {
    const keys = await deriveDropKeys(passwordKeys, dropSecretOf(response));
    return new DropSession(api, keys, response, solve);
  }

  get ticket(): string {
    return this.current.ticket;
  }

  get files(): readonly FileInfo[] {
    return this.current.files;
  }

  get usage(): DropUsage {
    return this.current.usage;
  }

  /**
   * Opens a fresh session for the same drop. Concurrent callers share one renewal. A caller whose
   * signal aborts stops waiting at once; the renewal itself stops only when no caller waits.
   */
  renew(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (!this.renewal || this.renewal.controller.signal.aborted) this.renewal = this.startRenewal();
    const renewal = this.renewal;
    renewal.waiters++;
    const waiting = signal ? untilAborted(renewal.done, signal) : renewal.done;
    return waiting.finally(() => {
      if (--renewal.waiters === 0) renewal.controller.abort(); // a no-op once it's done
    });
  }

  private startRenewal(): Renewal {
    const controller = new AbortController();
    const { signal } = controller;
    const renewal: Renewal = {
      controller,
      waiters: 0,
      done: (async () => {
        const pow = await solveChallenge(this.api, this.solve, signal);
        this.current = await this.api.session({ lookupId: this.keys.lookupId, pow }, signal);
      })().finally(() => {
        if (this.renewal === renewal) this.renewal = undefined;
      }),
    };
    return renewal;
  }

  /** Runs `call` with the ticket; on TICKET_INVALID renews once (unless already done) and retries. */
  async withTicket<T>(call: (ticket: string) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const used = this.ticket;
    try {
      return await call(used);
    } catch (err) {
      if (!(err instanceof ApiClientError) || err.code !== 'TICKET_INVALID') throw err;
      if (this.ticket === used) await this.renew(signal);
      return call(this.ticket);
    }
  }

  /** An upload began: if the page goes away first, `releaseOnExit()` releases it. */
  uploadBegun(uploadId: string): void {
    this.uploading.add(uploadId);
  }

  /** An upload was published: there's nothing left to release. */
  uploadPublished(uploadId: string): void {
    this.uploading.delete(uploadId);
  }

  /**
   * Releases an upload that stopped, since its reservation counts against every quota until the
   * server forgets it. Retried with backoff; a release that still doesn't get through (the
   * network is down) is tried again by `retryReleases()` and `releaseOnExit()`. Never throws.
   */
  async release(uploadId: string, policy: RetryPolicy = {}): Promise<void> {
    this.uploading.delete(uploadId);
    this.unreleased.add(uploadId);
    try {
      await withRetries(
        () =>
          this.withTicket((ticket) => this.api.cancelUpload(ticket, uploadId, { keepalive: true })),
        policy,
      );
    } catch (err) {
      // Only a failure that a later attempt could fix keeps it; NOT_FOUND means it's gone already.
      if (err instanceof ApiClientError && err.retryable) return;
    }
    this.unreleased.delete(uploadId);
  }

  /** Tries the releases that didn't get through again (when the browser is back online). */
  async retryReleases(policy: RetryPolicy = {}): Promise<void> {
    await Promise.all([...this.unreleased].map((uploadId) => this.release(uploadId, policy)));
  }

  /**
   * The page is going away: releases every upload begun here and not published, in requests that
   * outlive the page (`keepalive`). Synchronous, because nothing runs once the page is gone.
   */
  releaseOnExit(): void {
    for (const uploadId of [...this.uploading, ...this.unreleased]) {
      this.api.cancelUpload(this.ticket, uploadId, { keepalive: true }).catch(() => undefined);
    }
  }

  /** Deletes one file (needs any valid upload key, decision 19). */
  async deleteFile(key: string, fileId: string, signal?: AbortSignal): Promise<void> {
    await this.withTicket((ticket) => this.api.deleteFile(ticket, key, fileId, signal), signal);
    this.forget((f) => f.id === fileId);
  }

  /** Deletes every file in the drop; returns how many were deleted. */
  async deleteAll(key: string, signal?: AbortSignal): Promise<number> {
    const { deleted } = await this.withTicket(
      (ticket) => this.api.deleteAll(ticket, key, signal),
      signal,
    );
    this.forget(() => true);
    return deleted;
  }

  private forget(match: (file: FileInfo) => boolean): void {
    const files = this.current.files.filter((f) => !match(f));
    const bytes = files.reduce((sum, f) => sum + f.size, 0);
    this.current = { ...this.current, files, usage: { files: files.length, bytes } };
  }

  async refresh(signal?: AbortSignal): Promise<FilesResponse> {
    // No retries (a failed refresh says so, and the next one comes soon), but a short rate limit
    // is waited out: after a batch of uploads, the last refresh must get through (review L13).
    const response = await withRetries(
      () => this.withTicket((ticket) => this.api.files(ticket, signal), signal),
      { retries: 0 },
      signal,
    );
    this.current = { ...this.current, files: response.files, usage: response.usage };
    return response;
  }
}
