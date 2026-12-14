/**
 * The web page's files, from one of two sources (config.web): a folder on disk (from source and in
 * Docker) or the files built into the single file (M10), held in memory. Both take the same path
 * checks and content types.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { WebSource } from '../config.ts';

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
 * Maps a URL pathname to the name of a file of the page ('index.html', 'assets/icon.svg'), or
 * `null` when it must not be served: traversal, hidden files, empty segments, backslashes, NUL
 * bytes or unknown extensions.
 */
export function staticName(pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (!decoded.startsWith('/') || decoded.includes('\0') || decoded.includes('\\')) return null;
  const name = decoded === '/' ? 'index.html' : decoded.slice(1);
  if (name.split('/').some((s) => s === '' || s.startsWith('.'))) return null;
  if (!Object.hasOwn(CONTENT_TYPES, extname(name))) return null;
  return name;
}

/** Maps a URL pathname to a file inside `webDir`, or `null` when it must not be served. */
export function resolveStaticPath(webDir: string, pathname: string): string | null {
  const name = staticName(pathname);
  if (name === null) return null;
  const full = join(webDir, ...name.split('/'));
  return full.startsWith(webDir + sep) ? full : null;
}

export interface StaticFile {
  readonly size: number;
  readonly etag: string;
  readonly contentType: string;
  /** Writes the body and ends the response. */
  send(res: ServerResponse): Promise<void>;
  /** The whole file (the cover's page, which the server fills in before serving it). */
  read(): Promise<Uint8Array>;
}

export interface StaticSource {
  /** The file a URL pathname names, or null when there is none to serve. */
  find(pathname: string): Promise<StaticFile | null>;
}

const contentType = (name: string): string =>
  CONTENT_TYPES[extname(name)] ?? 'application/octet-stream';

/** Files read from `dir` on every request; the ETag comes from the size and modification time. */
export function folderSource(dir: string): StaticSource {
  return {
    async find(pathname) {
      const file = resolveStaticPath(dir, pathname);
      if (file === null) return null;
      let info: Awaited<ReturnType<typeof stat>>;
      try {
        info = await stat(file);
      } catch {
        return null;
      }
      if (!info.isFile()) return null;
      return {
        size: info.size,
        etag: `W/"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}"`,
        contentType: contentType(file),
        async send(res) {
          try {
            await pipeline(createReadStream(file), res);
          } catch (err) {
            if (!res.destroyed) throw err; // a client that went away mid-transfer is not an error
          }
        },
        read: () => readFile(file),
      };
    },
  };
}

/**
 * Files held in memory, by name. Only the names it holds are answered, after the same checks as a
 * folder's. They have no modification time, so the ETag is a hash of the contents.
 */
export function embeddedSource(files: ReadonlyMap<string, Uint8Array>): StaticSource {
  const found = new Map<string, StaticFile>();
  for (const [name, bytes] of files) found.set(name, fileOf(name, bytes));
  return {
    find: async (pathname) => {
      const name = staticName(pathname);
      return name === null ? null : (found.get(name) ?? null);
    },
  };
}

/** A file held in memory; its ETag is a hash of the contents. */
export function fileOf(name: string, bytes: Uint8Array): StaticFile {
  return {
    size: bytes.length,
    etag: `"${createHash('sha256').update(bytes).digest('hex').slice(0, 32)}"`,
    contentType: contentType(name),
    send: async (res) => {
      res.end(bytes);
    },
    read: async () => bytes,
  };
}

export function staticSource(web: WebSource): StaticSource {
  return web.kind === 'folder' ? folderSource(web.dir) : embeddedSource(web.files);
}

/**
 * Serves a file of the page. Returns false if nothing matched, so the caller can 404. With
 * `noStore` (the app's files in cover mode, M13) nothing may keep a copy, and there is no ETag.
 */
export async function serveStatic(
  source: StaticSource,
  pathname: string,
  req: IncomingMessage,
  res: ServerResponse,
  options: { readonly noStore?: boolean } = {},
): Promise<boolean> {
  const file = await source.find(pathname);
  if (file === null) return false;
  await sendStaticFile(file, req, res, options);
  return true;
}

/** Sends a file of the page, with an ETag to revalidate against, or with `noStore` none. */
export async function sendStaticFile(
  file: StaticFile,
  req: IncomingMessage,
  res: ServerResponse,
  options: { readonly noStore?: boolean } = {},
): Promise<void> {
  if (options.noStore) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Length', file.size);
    res.writeHead(200);
    if (req.method === 'HEAD') res.end();
    else await file.send(res);
    return;
  }

  res.setHeader('ETag', file.etag);
  // No content hashing in file names, so always revalidate (cheap 304s via ETag).
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Content-Type', file.contentType);

  if (req.headers['if-none-match'] === file.etag) {
    res.writeHead(304).end();
    return;
  }
  res.setHeader('Content-Length', file.size);
  if (req.method === 'HEAD') {
    res.writeHead(200).end();
    return;
  }
  res.writeHead(200);
  await file.send(res);
}
