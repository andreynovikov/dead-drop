/**
 * API v1 routes (implementation_plan.md §4). Handlers translate HTTP ↔ domain calls and nothing
 * else; validation failures and domain errors surface as ApiError → JSON error envelope.
 */
import type { IncomingMessage } from 'node:http';
import {
  type CompleteUploadResponse,
  type CreateUploadResponse,
  type FilesResponse,
  FORMAT_VERSION,
  ID_PATTERN,
  KDF_NAME,
  type KeyCheckResponse,
  LOOKUP_ID_PATTERN,
  type PublicConfig,
  ROUTES,
  type SessionResponse,
  UPLOAD_KEY_HEADER,
} from '../../shared/contract.ts';
import { base64urlDecode } from '../../shared/encoding.ts';
import { chunkCount } from '../../shared/layout.ts';
import { ApiError } from '../domain/errors.ts';
import type { RateLimiter } from '../domain/rate-limit.ts';
import { isValidFileSalt, isValidMeta } from '../domain/records.ts';
import type { Services } from '../domain/services.ts';
import { rateLimitKey } from '../lib/ip.ts';
import { readJsonBody } from './body.ts';
import { sendJson, sendNoContent } from './respond.ts';
import { Router } from './router.ts';
import { asObject, boolField, intField, objectField, stringField } from './validate.ts';

const SMALL_BODY_BYTES = 4096;
/** Upload init: mostly the encrypted metadata (≤ META_MAX_ENCODED_LENGTH). */
const UPLOAD_INIT_BODY_BYTES = 8192;
const MIN_TTL_SECONDS = 60;
const MAX_POW_TOKEN_LENGTH = 512;

export function createApiRouter(services: Services): Router {
  const { config, instance, logger, store, keys, keyUsage, uploads, pow, tickets, limiters } =
    services;

  const enforce = (limiter: RateLimiter, ip: string, bucket: string): void => {
    const result = limiter.take(rateLimitKey(ip));
    if (!result.ok) {
      logger.info('rate.limited', { bucket });
      throw new ApiError(
        'RATE_LIMITED',
        'Too many requests; try again later',
        result.retryAfterSeconds,
      );
    }
  };

  const requireDrop = (req: IncomingMessage): string => {
    const match = /^Bearer ([A-Za-z0-9._-]{1,1024})$/.exec(req.headers.authorization ?? '');
    if (!match?.[1])
      throw new ApiError('TICKET_INVALID', 'Missing session ticket; open the drop first');
    return tickets.verify(match[1]);
  };

  /** Upload IDs are random; anything else can't be one, so it's simply unknown. */
  const uploadIdParam = (params: Readonly<Record<string, string>>): string => {
    const id = params.uploadId ?? '';
    if (!ID_PATTERN.test(id)) throw new ApiError('NOT_FOUND', 'Unknown or finished upload');
    return id;
  };

  const publicConfig: Omit<PublicConfig, 'uploadsEnabled'> = {
    version: services.version,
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
  };

  return new Router()
    .add('GET', ROUTES.config, ({ res }) => {
      const body: PublicConfig = { ...publicConfig, uploadsEnabled: keys.uploadsEnabled };
      sendJson(res, 200, body);
    })

    .add('POST', ROUTES.pow, ({ res, ip }) => {
      enforce(limiters.pow, ip, 'pow');
      sendJson(res, 200, pow.issue());
    })

    .add('POST', ROUTES.session, async ({ req, res, ip }) => {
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
      const files = store.listFiles(dropKey);
      logger.info('session.opened', { files: files.length });
      const response: SessionResponse = { ticket, expiresAt, files, usage: store.usage(dropKey) };
      sendJson(res, 200, response);
    })

    .add('POST', ROUTES.keyCheck, ({ req, res, ip }) => {
      enforce(limiters.keyCheck, ip, 'keyCheck');
      const key = keys.authorize(req.headers[UPLOAD_KEY_HEADER]);
      const dailyLimit = key.quota.dailyBytes ?? config.limits.keyDailyBytes;
      const liveLimit = key.quota.liveBytes ?? config.limits.keyLiveBytes;
      const response: KeyCheckResponse = {
        ok: true,
        remainingDailyBytes: Math.max(0, dailyLimit - keyUsage.dailyBytes(key.id)),
        remainingLiveBytes: Math.max(0, liveLimit - store.keyQuotaUsage(key.id).bytes),
        expiresAt: key.expiresAt ?? null,
      };
      sendJson(res, 200, response);
    })

    .add('POST', ROUTES.uploads, async ({ req, res, ip }) => {
      const client = rateLimitKey(ip);
      enforce(limiters.uploads, ip, 'uploads');
      const dropKey = requireDrop(req);
      const key = keys.authorize(req.headers[UPLOAD_KEY_HEADER]);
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
      const created: CreateUploadResponse = await uploads.begin({
        dropKey,
        keyId: key.id,
        client,
        size,
        fileSalt,
        meta,
        ttlSeconds,
        burn,
      });
      sendJson(res, 200, created);
    })

    .add('PUT', ROUTES.uploadChunk(':uploadId', ':index'), async ({ req, res, params }) => {
      const dropKey = requireDrop(req);
      const uploadId = uploadIdParam(params);
      const indexText = params.index ?? '';
      if (!/^\d{1,9}$/.test(indexText)) throw new ApiError('BAD_CHUNK', 'Invalid chunk index');
      const lengthText = req.headers['content-length'] ?? '';
      if (!/^\d{1,10}$/.test(lengthText)) {
        throw new ApiError('BAD_CHUNK', 'Chunks need a Content-Length header');
      }
      await uploads.writeChunk(dropKey, uploadId, Number(indexText), Number(lengthText), req);
      sendNoContent(res);
    })

    .add('POST', ROUTES.uploadComplete(':uploadId'), async ({ req, res, params }) => {
      const dropKey = requireDrop(req);
      const header = req.headers[UPLOAD_KEY_HEADER];
      const file = await uploads.complete(
        dropKey,
        uploadIdParam(params),
        typeof header === 'string' ? header : undefined,
      );
      const response: CompleteUploadResponse = { file };
      sendJson(res, 200, response);
    })

    .add('DELETE', ROUTES.upload(':uploadId'), async ({ req, res, params }) => {
      const dropKey = requireDrop(req);
      await uploads.cancel(dropKey, uploadIdParam(params));
      sendNoContent(res);
    })

    .add('GET', ROUTES.files, ({ req, res }) => {
      const dropKey = requireDrop(req);
      const response: FilesResponse = {
        files: store.listFiles(dropKey),
        usage: store.usage(dropKey),
      };
      sendJson(res, 200, response);
    });
}
