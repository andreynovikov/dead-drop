/**
 * The upload key, remembered on this device by default (decision 12). Storage can be unavailable
 * (private modes, blocked site data); then nothing is remembered and nothing breaks.
 *
 * Storage is shared by the whole origin, so a deployment under a path (DD_BASE_PATH) names its
 * entry after that path: two instances on one site don't hand each other their keys.
 *
 * In cover mode (M13) the page remembers nothing: the key lives in memory, for this page only.
 */
import { APP_PATH } from './base.ts';

const UPLOAD_KEY = APP_PATH === '/' ? 'dead-drop:upload-key' : `dead-drop:upload-key:${APP_PATH}`;

/** Set by `rememberNothing()`: the key held in memory instead of storage. */
let inMemory: { key: string } | undefined;

/** Cover mode: from now on the key is kept in memory only, and storage is never touched. */
export function rememberNothing(): void {
  inMemory ??= { key: '' };
}

export function loadUploadKey(): string {
  if (inMemory) return inMemory.key;
  try {
    return localStorage.getItem(UPLOAD_KEY) ?? '';
  } catch {
    return '';
  }
}

export function saveUploadKey(key: string): void {
  if (inMemory) {
    inMemory.key = key;
    return;
  }
  try {
    localStorage.setItem(UPLOAD_KEY, key);
  } catch {
    // storage unavailable: the key lasts for this page only
  }
}

export function forgetUploadKey(): void {
  if (inMemory) {
    inMemory.key = '';
    return;
  }
  try {
    localStorage.removeItem(UPLOAD_KEY);
  } catch {
    // storage unavailable: nothing was remembered
  }
}
