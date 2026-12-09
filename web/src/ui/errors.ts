/** Turns any failure into a sentence for the user. Raw server messages are never shown. */
import { ApiClientError } from '../core/api.ts';
import { CryptoError } from '../core/crypto.ts';
import type { UploadKeyFormat } from '../core/upload-key.ts';
import { strings } from './i18n/index.ts';

export function isAbort(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

/** The browser stopped reading a streamed download (web/src/ui/stream-download.ts). */
function isStall(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'TimeoutError';
}

export function messageFor(err: unknown): string {
  if (err instanceof ApiClientError) {
    if (err.code === 'RATE_LIMITED' && err.retryAfterSeconds !== undefined) {
      return strings.rateLimitedFor(err.retryAfterSeconds);
    }
    return strings.errors[err.code];
  }
  if (err instanceof CryptoError) return strings.cryptoErrors[err.code];
  if (isStall(err)) return strings.downloadStalled;
  return strings.unknownError;
}

/** Why a value in an upload-key field wasn't sent, or null if it is a well-formed key. */
export function keyFormatProblem(format: UploadKeyFormat): string | null {
  if (format === 'drop-code') return strings.keyIsDropCode;
  if (format === 'malformed') return strings.keyMalformed;
  return format === 'empty' ? strings.keyNeeded : null;
}

/** The error code, for `data-error` attributes the tests and styles can match on. */
export function codeOf(err: unknown): string {
  if (err instanceof ApiClientError || err instanceof CryptoError) return err.code;
  if (isStall(err)) return 'STALLED';
  return isAbort(err) ? 'ABORTED' : 'UNKNOWN';
}
