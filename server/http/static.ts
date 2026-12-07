import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.map': 'application/json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

/**
 * Maps a URL pathname to a file inside `webDir`, or `null` when it must not be served:
 * traversal, hidden files, empty segments, backslashes, NUL bytes or unknown extensions.
 */
export function resolveStaticPath(webDir: string, pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (!decoded.startsWith('/') || decoded.includes('\0') || decoded.includes('\\')) return null;
  const relative = decoded === '/' ? 'index.html' : decoded.slice(1);
  const segments = relative.split('/');
  if (segments.some((s) => s === '' || s.startsWith('.'))) return null;
  if (!Object.hasOwn(CONTENT_TYPES, extname(relative))) return null;
  const full = join(webDir, ...segments);
  return full.startsWith(webDir + sep) ? full : null;
}

/** Serves a file from `webDir`. Returns false if nothing matched, so the caller can 404. */
export async function serveStatic(
  webDir: string,
  pathname: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const file = resolveStaticPath(webDir, pathname);
  if (file === null) return false;
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(file);
  } catch {
    return false;
  }
  if (!info.isFile()) return false;

  const etag = `W/"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}"`;
  res.setHeader('ETag', etag);
  // No content hashing in file names, so always revalidate (cheap 304s via ETag).
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Content-Type', CONTENT_TYPES[extname(file)] ?? 'application/octet-stream');

  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304).end();
    return true;
  }
  res.setHeader('Content-Length', info.size);
  if (req.method === 'HEAD') {
    res.writeHead(200).end();
    return true;
  }
  res.writeHead(200);
  try {
    await pipeline(createReadStream(file), res);
  } catch (err) {
    if (!res.destroyed) throw err; // a client that went away mid-transfer is not an error
  }
  return true;
}
