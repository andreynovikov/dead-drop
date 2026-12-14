/**
 * Typed client for API v1 (shared/contract.ts). It needs nothing but `fetch`, so the same code
 * runs in the browser and drives the real server from Node tests. It speaks either dialect: the
 * plain one, or cover mode's (M14), whose paths and key header differ and whose chunks travel as
 * PNG files.
 */
import {
  type ApiDialect,
  type ClaimResponse,
  type CompleteUploadResponse,
  type CreateUploadRequest,
  type CreateUploadResponse,
  type DeleteAllResponse,
  ERROR_CODES,
  ERROR_STATUS,
  type ErrorCode,
  type FilesResponse,
  type KeyCheckResponse,
  PLAIN_API,
  type PowChallenge,
  type PublicConfig,
  type SessionRequest,
  type SessionResponse,
  UPLOAD_KEY_PATTERN,
} from '../../../shared/contract.ts';
import type { Bytes } from '../../../shared/encoding.ts';
import { decodePngChunk, encodePngChunk, PngChunkError } from '../../../shared/png-chunk.ts';

/** Server error codes, plus NETWORK (no response) and UNEXPECTED (a response we can't read). */
export type ClientErrorCode = ErrorCode | 'NETWORK' | 'UNEXPECTED';

export class ApiClientError extends Error {
  override readonly name = 'ApiClientError';
  readonly code: ClientErrorCode;
  /** HTTP status; 0 when no response arrived. */
  readonly status: number;
  readonly retryAfterSeconds: number | undefined;

  constructor(code: ClientErrorCode, status: number, message: string, retryAfterSeconds?: number) {
    super(message);
    this.code = code;
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }

  /** Worth retrying unchanged: the network, or a transient server-side failure (not a full disk). */
  get retryable(): boolean {
    if (this.code === 'NETWORK' || this.code === 'INTERNAL') return true;
    return this.code === 'UNEXPECTED' && this.status >= 500 && this.status !== 507;
  }
}

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export interface ApiClientOptions {
  /**
   * The app's root URL: origin plus base path (DD_BASE_PATH), e.g. `https://example.com/drop/`.
   * Every API path is appended to it (trailing slashes ignored). Empty means the page's origin.
   */
  readonly baseUrl?: string;
  readonly fetch?: Fetch;
  /** PLAIN_API unless given; COVER_API in cover mode. */
  readonly dialect?: ApiDialect;
}

interface RequestOptions {
  readonly ticket?: string;
  readonly key?: string;
  readonly json?: unknown;
  readonly bytes?: Bytes;
  /** The type `bytes` are sent as. */
  readonly bytesType?: string;
  readonly signal?: AbortSignal | undefined;
  /** Resolve to the raw response body instead of parsed JSON. */
  readonly binary?: boolean;
  /** Let the request outlive the page (for a release sent as the page goes away). */
  readonly keepalive?: boolean;
}

const KNOWN_CODES: ReadonlySet<string> = new Set(ERROR_CODES);

export class ApiClient {
  private readonly baseUrl: string;
  private readonly fetchFn: Fetch;
  readonly dialect: ApiDialect;

  constructor(options: ApiClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
    this.fetchFn = options.fetch ?? ((input, init) => fetch(input, init));
    this.dialect = options.dialect ?? PLAIN_API;
  }

  private get routes() {
    return this.dialect.routes;
  }

  /** The public config; in cover mode the cover's page carries it instead, and this throws. */
  config(signal?: AbortSignal): Promise<PublicConfig> {
    if (this.dialect.config === null) throw new Error('this dialect has no config route');
    return this.request('GET', this.dialect.config, { signal });
  }

  pow(signal?: AbortSignal): Promise<PowChallenge> {
    // An empty JSON body: the server wants the JSON type, which no cross-site page can send.
    return this.request('POST', this.routes.pow, { json: {}, signal });
  }

  session(body: SessionRequest, signal?: AbortSignal): Promise<SessionResponse> {
    return this.request('POST', this.routes.session, { json: body, signal });
  }

  files(ticket: string, signal?: AbortSignal): Promise<FilesResponse> {
    return this.request('GET', this.routes.files, { ticket, signal });
  }

  checkKey(key: string, signal?: AbortSignal): Promise<KeyCheckResponse> {
    return this.request('POST', this.routes.keyCheck, { key, signal });
  }

  createUpload(
    ticket: string,
    key: string,
    body: CreateUploadRequest,
    signal?: AbortSignal,
  ): Promise<CreateUploadResponse> {
    return this.request('POST', this.routes.uploads, { ticket, key, json: body, signal });
  }

  putChunk(
    ticket: string,
    uploadId: string,
    index: number,
    data: Bytes,
    signal?: AbortSignal,
  ): Promise<void> {
    const png = this.dialect.pngChunks;
    return this.request('PUT', this.routes.uploadChunk(uploadId, index), {
      ticket,
      bytes: png ? encodePngChunk(data) : data,
      bytesType: png ? 'image/png' : 'application/octet-stream',
      signal,
    });
  }

  completeUpload(
    ticket: string,
    key: string,
    uploadId: string,
    signal?: AbortSignal,
  ): Promise<CompleteUploadResponse> {
    return this.request('POST', this.routes.uploadComplete(uploadId), { ticket, key, signal });
  }

  cancelUpload(
    ticket: string,
    uploadId: string,
    options: { readonly signal?: AbortSignal; readonly keepalive?: boolean } = {},
  ): Promise<void> {
    return this.request('DELETE', this.routes.upload(uploadId), { ticket, ...options });
  }

  /**
   * One ciphertext chunk of a published file. `length`, the chunk's (shared/layout.ts), is needed
   * to read it out of its PNG in cover mode; a PNG that isn't exactly the one for that length is
   * UNEXPECTED, as any reply the page can't read.
   */
  async getChunk(
    ticket: string,
    fileId: string,
    index: number,
    signal?: AbortSignal,
    length?: number,
  ): Promise<Bytes> {
    const raw: Bytes = await this.request('GET', this.routes.fileChunk(fileId, index), {
      ticket,
      signal,
      binary: true,
    });
    if (!this.dialect.pngChunks) return raw;
    if (length === undefined) throw new RangeError('a chunk in a PNG needs its length');
    try {
      return decodePngChunk(raw, length);
    } catch (err) {
      if (!(err instanceof PngChunkError)) throw err;
      throw new ApiClientError('UNEXPECTED', 200, 'The server sent an unreadable chunk');
    }
  }

  claim(ticket: string, fileId: string, signal?: AbortSignal): Promise<ClaimResponse> {
    return this.request('POST', this.routes.fileClaim(fileId), { ticket, signal });
  }

  deleteFile(ticket: string, key: string, fileId: string, signal?: AbortSignal): Promise<void> {
    return this.request('DELETE', this.routes.file(fileId), { ticket, key, signal });
  }

  deleteAll(ticket: string, key: string, signal?: AbortSignal): Promise<DeleteAllResponse> {
    return this.request('DELETE', this.routes.files, { ticket, key, signal });
  }

  private async request<T>(method: string, path: string, options: RequestOptions): Promise<T> {
    // Never send what isn't an upload key: it could be a drop password pasted by mistake.
    if (options.key !== undefined && !UPLOAD_KEY_PATTERN.test(options.key)) {
      throw new ApiClientError('KEY_INVALID', ERROR_STATUS.KEY_INVALID, 'malformed key, not sent');
    }
    const headers: Record<string, string> = {};
    let body: string | Bytes | undefined;
    if (options.ticket !== undefined) headers.authorization = `Bearer ${options.ticket}`;
    if (options.key !== undefined) headers[this.dialect.keyHeader] = options.key;
    if (options.json !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(options.json);
    } else if (options.bytes !== undefined) {
      headers['content-type'] = options.bytesType ?? 'application/octet-stream';
      body = options.bytes;
    }

    let res: Response;
    let text = '';
    let raw: Bytes | undefined;
    try {
      res = await this.fetchFn(`${this.baseUrl}${path}`, {
        method,
        headers,
        body,
        signal: options.signal,
        ...(options.keepalive && { keepalive: true }),
      });
      // Reading the body is part of the try: a connection cut mid-body is a network error.
      if (res.ok && options.binary) raw = new Uint8Array(await res.arrayBuffer());
      else text = await res.text();
    } catch (err) {
      if (options.signal?.aborted) throw options.signal.reason;
      throw new ApiClientError('NETWORK', 0, err instanceof Error ? err.message : 'network error');
    }
    if (!res.ok) throw errorFrom(res, text);
    if (raw !== undefined) return raw as T;
    if (text === '') return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ApiClientError('UNEXPECTED', res.status, 'The server sent an unreadable response');
    }
  }
}

function errorFrom(res: Response, text: string): ApiClientError {
  const retryAfter = Number(res.headers.get('retry-after') ?? Number.NaN);
  const retryAfterSeconds = Number.isFinite(retryAfter) ? retryAfter : undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null && 'error' in parsed) {
      const { error } = parsed as { error: unknown };
      if (typeof error === 'object' && error !== null && 'code' in error && 'message' in error) {
        const { code, message } = error as { code: unknown; message: unknown };
        if (typeof code === 'string' && KNOWN_CODES.has(code) && typeof message === 'string') {
          return new ApiClientError(code as ErrorCode, res.status, message, retryAfterSeconds);
        }
      }
    }
  } catch {
    // not JSON (e.g. a proxy's error page)
  }
  return new ApiClientError('UNEXPECTED', res.status, `HTTP ${res.status}`, retryAfterSeconds);
}
