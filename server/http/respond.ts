import type { ServerResponse } from 'node:http';
import type { ErrorBody, ErrorCode } from '../../shared/contract.ts';

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

export function sendError(
  res: ServerResponse,
  status: number,
  code: ErrorCode,
  message: string,
): void {
  const body: ErrorBody = { error: { code, message } };
  sendJson(res, status, body);
}
