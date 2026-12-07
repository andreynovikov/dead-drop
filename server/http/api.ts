/**
 * API v1 routes (implementation_plan.md §4). Handlers translate HTTP ↔ domain calls and nothing
 * else; validation failures and domain errors surface as ApiError → JSON error envelope.
 */
import type { IncomingMessage } from 'node:http';
import {
  type FilesResponse,
  FORMAT_VERSION,
  KDF_NAME,
  type KeyCheckResponse,
  LOOKUP_ID_PATTERN,
  type PublicConfig,
  ROUTES,
  type SessionResponse,
  UPLOAD_KEY_HEADER,
} from '../../shared/contract.ts';
import { base64urlDecode } from '../../shared/encoding.ts';
import { ApiError } from '../domain/errors.ts';
import type { RateLimiter } from '../domain/rate-limit.ts';
import type { Services } from '../domain/services.ts';
import { rateLimitKey } from '../lib/ip.ts';
import { readJsonBody } from './body.ts';
import { sendJson } from './respond.ts';
import { Router } from './router.ts';
import { asObject, intField, objectField, stringField } from './validate.ts';

const SMALL_BODY_BYTES = 4096;
const MAX_POW_TOKEN_LENGTH = 512;

export function createApiRouter(services: Services): Router {
  const { config, instance, logger, store, keys, keyUsage, pow, tickets, limiters } = services;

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

    .add('GET', ROUTES.files, ({ req, res }) => {
      const dropKey = requireDrop(req);
      const response: FilesResponse = {
        files: store.listFiles(dropKey),
        usage: store.usage(dropKey),
      };
      sendJson(res, 200, response);
    });
}
