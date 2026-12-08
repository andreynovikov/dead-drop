import type { IncomingMessage } from 'node:http';
import { ApiError } from '../domain/errors.ts';

/**
 * Refuses a request that isn't declared as JSON. A page on another site can't send that type
 * without a CORS preflight (which we never grant), so checking it before a rate limit keeps such
 * pages from spending a visitor's budget. Looks at the header only; the body stays unread.
 */
export function requireJsonType(req: IncomingMessage): void {
  const type = req.headers['content-type'] ?? '';
  if (!/^application\/json\s*(;|$)/i.test(type)) {
    throw new ApiError('BAD_REQUEST', 'Content-Type must be application/json');
  }
}

/**
 * Reads a JSON request body of at most `maxBytes` (see `requireJsonType`). The stream isn't
 * destroyed on overflow, so the error response can still be sent; Node discards the rest of the
 * body.
 */
export function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  try {
    requireJsonType(req);
  } catch (err) {
    return Promise.reject(err);
  }
  if (Number(req.headers['content-length'] ?? 0) > maxBytes) {
    return Promise.reject(new ApiError('PAYLOAD_TOO_LARGE', 'Request body too large'));
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    req.on('data', (chunk: Buffer) => {
      if (failed) return;
      size += chunk.length;
      if (size > maxBytes) {
        failed = true;
        chunks.length = 0;
        reject(new ApiError('PAYLOAD_TOO_LARGE', 'Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (failed) return;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new ApiError('BAD_REQUEST', 'Request body is not valid JSON'));
      }
    });
    req.on('error', (err) => {
      if (!failed) reject(err);
    });
  });
}
