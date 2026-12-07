/**
 * HTTP contract shared by the server and the browser client.
 * Only types and constants live here: no runtime dependencies on Node or the DOM.
 * The full v1 API (sessions, uploads, downloads, keys) is added in M1.
 */

export const API_PREFIX = '/api/v1';
export const HEALTH_PATH = '/healthz';

export interface HealthResponse {
  readonly ok: true;
  readonly version: string;
}

export const ERROR_CODES = ['NOT_FOUND', 'METHOD_NOT_ALLOWED', 'INTERNAL'] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ErrorBody {
  readonly error: {
    readonly code: ErrorCode;
    readonly message: string;
  };
}
