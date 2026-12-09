/**
 * GET /status: what the operator needs to know when uploads start failing, which `/healthz` (a
 * liveness check, answered from memory) doesn't say: whether the disk floor or the server's caps
 * stop every new upload, with the figures behind it (review M8). It names no drop, key or client.
 */
import type { IncomingMessage } from 'node:http';
import type { StatusResponse } from '../../shared/contract.ts';
import type { Services } from '../domain/services.ts';
import { roomRefusals } from '../domain/uploads.ts';
import { buildBlockList, isTrustedPeer } from '../lib/ip.ts';

const LOOPBACK = buildBlockList(['127.0.0.0/8', '::1/128']);
/** Headers a proxy adds; nginx in front of the app connects from loopback too, but sets one. */
const PROXY_HEADERS = ['x-real-ip', 'x-forwarded-for', 'forwarded'] as const;

/** A request from the machine itself, which no proxy forwarded. */
export function isLocalRequest(req: Pick<IncomingMessage, 'socket' | 'headers'>): boolean {
  if (!isTrustedPeer(req.socket.remoteAddress, LOOPBACK)) return false;
  return PROXY_HEADERS.every((name) => req.headers[name] === undefined);
}

export async function statusReport(services: Services): Promise<StatusResponse> {
  const { config, uploads, keys, pow, version } = services;
  const { limits } = config;
  const room = await uploads.room();
  const refusing = [...new Set(roomRefusals(room, limits, 0).map((err) => err.code))].filter(
    (code) => code === 'DISK_LOW' || code === 'QUOTA_GLOBAL',
  );
  return {
    ok: refusing.length === 0,
    version,
    refusing,
    uploads: { enabled: keys.uploadsEnabled, inProgress: room.uploadsInProgress },
    stored: {
      files: room.files,
      maxFiles: limits.maxTotalFiles,
      bytes: room.bytes,
      maxBytes: limits.maxTotalBytes,
    },
    disk: {
      freeBytes: room.diskFreeBytes,
      floorBytes: room.diskFloorBytes,
      freeInodes: room.diskFreeInodes,
      floorInodes: room.diskFloorInodes,
    },
    pow: { difficulty: pow.currentDifficulty(), floor: config.powDifficulty },
  };
}
