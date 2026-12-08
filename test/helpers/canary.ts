/**
 * Scanning for leaked secrets (the plaintext canary, test/integration/canary.test.ts and
 * e2e/canary.spec.ts): every encoding a marker might be stored or logged in.
 */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * The base64 text that `bytes` turns into when embedded in a longer base64(url) string, for each
 * of the three possible alignments: only whole 3-byte groups inside `bytes` are kept.
 */
export function base64Forms(bytes: Buffer): string[] {
  const forms: string[] = [];
  for (const offset of [0, 1, 2]) {
    const padded = Buffer.concat([Buffer.alloc(offset), bytes]);
    const first = offset === 0 ? 0 : 3;
    const last = Math.floor(padded.length / 3) * 3;
    if (last - first < 12) continue;
    const url = padded.subarray(first, last).toString('base64url');
    forms.push(url, url.replaceAll('-', '+').replaceAll('_', '/'));
  }
  return forms;
}

/** Every encoding we look for: raw, hex (both cases) and base64(url) at every alignment. */
export function byteForms(bytes: Buffer): Buffer[] {
  const hex = bytes.toString('hex');
  return [
    bytes,
    Buffer.from(hex),
    Buffer.from(hex.toUpperCase()),
    ...base64Forms(bytes).map((f) => Buffer.from(f)),
  ];
}

/** A string marker: its UTF-8 forms, plus UTF-16 and JSON \u-escaped text. */
export function textForms(text: string): Buffer[] {
  const escaped = text.replace(
    /[\u0080-￿]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  return [
    ...byteForms(Buffer.from(text, 'utf8')),
    Buffer.from(text, 'utf16le'),
    Buffer.from(escaped),
    Buffer.from(escaped.toUpperCase()),
  ];
}

/** Every file under `dir`, recursively. */
export async function filesUnder(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await filesUnder(path)));
    else found.push(path);
  }
  return found;
}
