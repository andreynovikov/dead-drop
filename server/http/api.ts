/**
 * API v1 routes (docs/PLAN.md §4). Handlers translate HTTP ↔ domain calls and nothing
 * else; validation failures and domain errors surface as ApiError → JSON error envelope.
 *
 * In cover mode (M14) the same handlers speak COVER_API: the cover's paths, its key header, and
 * chunks as PNG files both ways. A request without the ticket or key its route needs is then an
 * UnknownPath, answered as any unknown path is.
 */
import type { IncomingMessage } from 'node:http';
import { pipeline } from 'node:stream/promises';
import {
  CHUNK_REQUESTS_PER_TICKET,
  type ClaimResponse,
  COVER_API,
  type CompleteUploadResponse,
  type CreateUploadResponse,
  type DeleteAllResponse,
  type FilesResponse,
  FORMAT_VERSION,
  ID_PATTERN,
  KDF_NAME,
  type KeyCheckResponse,
  LOOKUP_ID_PATTERN,
  PLAIN_API,
  type PublicConfig,
  type SessionResponse,
} from '../../shared/contract.ts';
import { base64urlDecode, base64urlEncode } from '../../shared/encoding.ts';
import { chunkCount } from '../../shared/layout.ts';
import { pngChunkLength } from '../../shared/png-chunk.ts';
import { ApiError } from '../domain/errors.ts';
import type { LayeredLimiter } from '../domain/rate-limit.ts';
import { isValidFileSalt, isValidMeta } from '../domain/records.ts';
import type { Services } from '../domain/services.ts';
import { rateLimitKey, rateLimitKeys } from '../lib/ip.ts';
import { errorCode } from '../lib/logger.ts';
import { readJsonBody, requireJsonType } from './body.ts';
import { setCoverCookie, UnknownPath } from './cover.ts';
import { unwrapPngChunk, wrapPngChunk } from './png-chunks.ts';
import { sendJson, sendNoContent } from './respond.ts';
import { Router } from './router.ts';
import { asObject, boolField, intField, objectField, stringField } from './validate.ts';

const SMALL_BODY_BYTES = 4096;
/** Upload init: mostly the encrypted metadata (≤ META_MAX_ENCODED_LENGTH). */
const UPLOAD_INIT_BODY_BYTES = 8192;
const MIN_TTL_SECONDS = 60;
const MAX_POW_TOKEN_LENGTH = 512;
/**
 * How a download ends when the connection goes first: the client left, or the server cut an idle
 * or lingering connection. Any other code is a failed read.
 */
const CLIENT_GONE: ReadonlySet<string> = new Set([
  'ERR_STREAM_PREMATURE_CLOSE',
  'ERR_STREAM_DESTROYED',
  'ECONNRESET',
  'EPIPE',
]);

/** What GET /api/v1/config answers, and the cover's page carries in cover mode. */
export function publicConfig(services: Services): PublicConfig {
  const { config, instance } = services;
  return {
    ...(!config.cover && { version: services.version }),
    formatVersion: FORMAT_VERSION,
    kdf: { name: KDF_NAME, iterations: instance.kdfIterations, salt: instance.kdfSalt },
    limits: {
      maxFileBytes: config.limits.maxFileBytes,
      maxDropBytes: config.limits.maxDropBytes,
      maxDropFiles: config.limits.maxDropFiles,
      ttlChoicesSeconds: config.ttl.choicesSeconds,
      defaultTtlSeconds: config.ttl.defaultSeconds,
      blobFallbackWarnBytes: config.blobFallbackWarnBytes,
    },
    pow: { difficulty: config.powDifficulty },
    uploadsEnabled: services.keys.uploadsEnabled,
    // Cover mode refuses the operator's details at startup; this keeps them off its page regardless.
    ...(!config.cover && config.operator && { operator: config.operator }),
  };
}

export function createApiRouter(services: Services): Router {
  const { config, logger, store, keys, uploads, files, pow, tickets, limiters, rateLog } = services;
  const dialect = config.cover ? COVER_API : PLAIN_API;
  const { routes, keyHeader } = dialect;

  /**
   * Charges the client's budget. Routes first check what a page on another site can't send
   * without a CORS preflight (a JSON type, a ticket, an upload key), so such a page can't spend it.
   */
  const enforce = (limiter: LayeredLimiter, ip: string, bucket: string): void => {
    const result = limiter.take(rateLimitKeys(ip));
    if (!result.ok) {
      // Logged once a minute per bucket, with a count. Refusals by the shared overflow bucket
      // mean the limiter's table is full, which an operator should see.
      rateLog.add(result.overflow ? `${bucket}.overflow` : bucket);
      throw new ApiError(
        'RATE_LIMITED',
        'Too many requests; try again later',
        result.retryAfterSeconds,
      );
    }
  };

  const requireDrop = (req: IncomingMessage): string => {
    if (config.cover && req.headers.authorization === undefined) throw new UnknownPath();
    const match = /^Bearer ([A-Za-z0-9._-]{1,1024})$/.exec(req.headers.authorization ?? '');
    if (!match?.[1])
      throw new ApiError('TICKET_INVALID', 'Missing session ticket; open the drop first');
    return tickets.verify(match[1]);
  };

  /** Without the header, the answer `keys.authorize` would give after the limit (it throws). */
  const requireKeyHeader = (req: IncomingMessage): void => {
    if (req.headers[keyHeader] !== undefined) return;
    if (config.cover) throw new UnknownPath();
    keys.authorize(undefined);
  };

  /** Chunk requests in progress per ticket (in memory only; a ticket is never logged). */
  const chunkRequests = new Map<string, number>();

  /**
   * Runs a chunk transfer, at most CHUNK_REQUESTS_PER_TICKET at once per ticket, so someone with
   * a password can't hold connections and file handles open without bound by reading or writing
   * slowly (review L3). Call after `requireDrop`, so only valid tickets are counted.
   */
  const chunkRequest = async (req: IncomingMessage, run: () => Promise<void>): Promise<void> => {
    const ticket = req.headers.authorization ?? '';
    const count = chunkRequests.get(ticket) ?? 0;
    if (count >= CHUNK_REQUESTS_PER_TICKET) {
      throw new ApiError('RATE_LIMITED', 'Too many transfers at once', 1);
    }
    chunkRequests.set(ticket, count + 1);
    try {
      await run();
    } finally {
      const left = (chunkRequests.get(ticket) ?? 1) - 1;
      if (left > 0) chunkRequests.set(ticket, left);
      else chunkRequests.delete(ticket);
    }
  };

  /** Upload IDs are random; anything else can't be one, so it's simply unknown. */
  const uploadIdParam = (params: Readonly<Record<string, string>>): string => {
    const id = params.uploadId ?? '';
    if (!ID_PATTERN.test(id)) throw new ApiError('NOT_FOUND', 'Unknown or finished upload');
    return id;
  };

  const fileIdParam = (params: Readonly<Record<string, string>>): string => {
    const id = params.fileId ?? '';
    if (!ID_PATTERN.test(id)) throw new ApiError('NOT_FOUND', 'No such file');
    return id;
  };

  /** Plain decimal digits only: no signs, exponents, hex or leading-space tricks. */
  const chunkIndexParam = (params: Readonly<Record<string, string>>): number => {
    const text = params.index ?? '';
    if (!/^\d{1,9}$/.test(text)) throw new ApiError('BAD_CHUNK', 'Invalid chunk index');
    return Number(text);
  };

  const router = new Router();
  if (dialect.config !== null) {
    router.add('GET', dialect.config, ({ res }) => sendJson(res, 200, publicConfig(services)));
  }

  return router
    .add('POST', routes.pow, ({ req, res, ip }) => {
      requireJsonType(req);
      enforce(limiters.pow, ip, 'pow');
      sendJson(res, 200, pow.issue());
    })

    .add('POST', routes.session, async ({ req, res, ip }) => {
      requireJsonType(req);
      enforce(limiters.session, ip, 'session');
      const body = asObject(await readJsonBody(req, SMALL_BODY_BYTES));
      const lookupIdText = stringField(body, 'lookupId', { pattern: LOOKUP_ID_PATTERN });
      const solution = objectField(body, 'pow');
      const token = stringField(solution, 'token', { maxLength: MAX_POW_TOKEN_LENGTH });
      const nonce = intField(solution, 'nonce', 0, Number.MAX_SAFE_INTEGER);
      let lookupId: Uint8Array;
      try {
        lookupId = base64urlDecode(lookupIdText);
      } catch {
        throw new ApiError('BAD_REQUEST', '"lookupId" has an invalid format');
      }
      pow.verify(token, nonce);

      const dropKey = services.secrets.dropKeyFor(lookupId);
      const { ticket, expiresAt } = tickets.issue(dropKey);
      const files = await store.listFiles(dropKey);
      if (files.length === 0) pow.openedEmpty(); // a guess that missed, or a new drop (review M6)
      logger.info('session.opened', { files: files.length });
      const response: SessionResponse = {
        ticket,
        expiresAt,
        dropSecret: base64urlEncode(services.secrets.dropSecretFor(lookupId)),
        files,
        usage: store.usage(dropKey),
      };
      // Only a drop with files lets the browser in (M13): any password opens an empty one, and a
      // claimed burn file is as good as gone.
      if (config.cover && files.some((f) => !f.claimed)) {
        setCoverCookie(req, res, services.coverPasses);
      }
      sendJson(res, 200, response);
    })

    .add('POST', routes.keyCheck, ({ req, res, ip }) => {
      requireKeyHeader(req);
      enforce(limiters.keyCheck, ip, 'keyCheck');
      const key = keys.authorize(req.headers[keyHeader]);
      // Uploads in progress count: they hold their reservations until they finish or are released.
      const room = uploads.keyRoom(key);
      const response: KeyCheckResponse = {
        ok: true,
        remainingDailyBytes: Math.max(0, room.dailyBytes),
        remainingLiveBytes: Math.max(0, room.liveBytes),
        remainingLiveFiles: Math.max(0, room.liveFiles),
        expiresAt: key.expiresAt ?? null,
      };
      // authorize() refused a revoked, expired or unknown key, so this one is valid (M13).
      if (config.cover) setCoverCookie(req, res, services.coverPasses);
      sendJson(res, 200, response);
    })

    .add('POST', routes.uploads, async ({ req, res, ip }) => {
      const client = rateLimitKey(ip);
      const dropKey = requireDrop(req);
      requireKeyHeader(req);
      requireJsonType(req);
      enforce(limiters.uploads, ip, 'uploads');
      const key = keys.authorize(req.headers[keyHeader]);
      const body = asObject(await readJsonBody(req, UPLOAD_INIT_BODY_BYTES));
      const size = intField(body, 'size', 0, Number.MAX_SAFE_INTEGER);
      if (intField(body, 'chunkCount', 1, Number.MAX_SAFE_INTEGER) !== chunkCount(size)) {
        throw new ApiError('BAD_REQUEST', '"chunkCount" does not match "size"');
      }
      const fileSalt = body.fileSalt;
      if (!isValidFileSalt(fileSalt)) throw new ApiError('BAD_REQUEST', '"fileSalt" is invalid');
      const meta = body.meta;
      if (!isValidMeta(meta)) throw new ApiError('BAD_REQUEST', '"meta" is invalid');
      const ttlSeconds = body.ttlSeconds;
      if (
        typeof ttlSeconds !== 'number' ||
        !Number.isInteger(ttlSeconds) ||
        ttlSeconds < MIN_TTL_SECONDS ||
        ttlSeconds > config.ttl.maxSeconds
      ) {
        throw new ApiError(
          'TTL_INVALID',
          `"ttlSeconds" must be a whole number from ${MIN_TTL_SECONDS} to ${config.ttl.maxSeconds}`,
        );
      }
      const burn = boolField(body, 'burn');
      const requestId = body.requestId;
      if (
        requestId !== undefined &&
        (typeof requestId !== 'string' || !ID_PATTERN.test(requestId))
      ) {
        throw new ApiError('BAD_REQUEST', '"requestId" is invalid');
      }
      const created: CreateUploadResponse = await uploads.begin({
        dropKey,
        keyId: key.id,
        client,
        size,
        fileSalt,
        meta,
        ttlSeconds,
        burn,
        ...(requestId !== undefined && { requestId }),
      });
      sendJson(res, 200, created);
    })

    .add('PUT', routes.uploadChunk(':uploadId', ':index'), async ({ req, res, params }) => {
      const dropKey = requireDrop(req);
      const uploadId = uploadIdParam(params);
      const index = chunkIndexParam(params);
      const lengthText = req.headers['content-length'] ?? '';
      if (!/^\d{1,10}$/.test(lengthText)) {
        throw new ApiError('BAD_CHUNK', 'Chunks need a Content-Length header');
      }
      if (!dialect.pngChunks) {
        await chunkRequest(req, () =>
          uploads.writeChunk(dropKey, uploadId, index, Number(lengthText), req),
        );
        return sendNoContent(res);
      }
      // A PNG's length follows from its chunk's, so the exact length check stays (M14).
      const length = uploads.chunkLength(dropKey, uploadId, index);
      if (Number(lengthText) !== pngChunkLength(length)) {
        throw new ApiError(
          'BAD_CHUNK',
          `Chunk ${index} must be exactly ${pngChunkLength(length)} bytes`,
        );
      }
      await chunkRequest(req, () =>
        uploads.writeChunk(dropKey, uploadId, index, length, unwrapPngChunk(req, length)),
      );
      sendNoContent(res);
    })

    .add('POST', routes.uploadComplete(':uploadId'), async ({ req, res, params }) => {
      const dropKey = requireDrop(req);
      const header = req.headers[keyHeader];
      const file = await uploads.complete(
        dropKey,
        uploadIdParam(params),
        typeof header === 'string' ? header : undefined,
      );
      const response: CompleteUploadResponse = { file };
      sendJson(res, 200, response);
    })

    .add('DELETE', routes.upload(':uploadId'), async ({ req, res, params }) => {
      const dropKey = requireDrop(req);
      await uploads.cancel(dropKey, uploadIdParam(params));
      sendNoContent(res);
    })

    .add('GET', routes.files, async ({ req, res }) => {
      const dropKey = requireDrop(req);
      const response: FilesResponse = {
        files: await store.listFiles(dropKey),
        usage: store.usage(dropKey),
      };
      sendJson(res, 200, response);
    })

    .add('DELETE', routes.files, async ({ req, res }) => {
      const dropKey = requireDrop(req);
      keys.authorize(req.headers[keyHeader]);
      const response: DeleteAllResponse = { deleted: await files.deleteAll(dropKey) };
      sendJson(res, 200, response);
    })

    .add('GET', routes.fileChunk(':fileId', ':index'), async ({ req, res, params }) => {
      const dropKey = requireDrop(req);
      const fileId = fileIdParam(params);
      const index = chunkIndexParam(params);
      await chunkRequest(req, async () => {
        const { stream, length } = await files.openChunk(dropKey, fileId, index);
        const png = dialect.pngChunks;
        res.writeHead(200, {
          'Content-Type': png ? 'image/png' : 'application/octet-stream',
          'Content-Length': png ? pngChunkLength(length) : length,
          'Cache-Control': 'no-store',
        });
        try {
          if (png) {
            await pipeline(
              stream,
              (source: AsyncIterable<Uint8Array>) => wrapPngChunk(source, length),
              res,
            );
          } else {
            await pipeline(stream, res);
          }
        } catch (err) {
          // Either way the response is cut short, and the client sees a network error it retries.
          const error = errorCode(err);
          if (CLIENT_GONE.has(error)) logger.debug('chunk.download_cut', { error });
          else logger.error('chunk.read_failed', { error }); // EIO …: the disk needs a look (M8)
        }
      });
    })

    .add('POST', routes.fileClaim(':fileId'), async ({ req, res, params }) => {
      const dropKey = requireDrop(req);
      const response: ClaimResponse = await files.claim(dropKey, fileIdParam(params));
      sendJson(res, 200, response);
    })

    .add('DELETE', routes.file(':fileId'), async ({ req, res, params }) => {
      const dropKey = requireDrop(req);
      const fileId = fileIdParam(params);
      keys.authorize(req.headers[keyHeader]);
      await files.delete(dropKey, fileId);
      sendNoContent(res);
    });
}
