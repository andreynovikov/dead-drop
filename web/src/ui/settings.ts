/**
 * The upload key, remembered on this device by default (decision 12). Storage can be unavailable
 * (private modes, blocked site data); then nothing is remembered and nothing breaks.
 *
 * Storage is shared by the whole origin, so a deployment under a path (DD_BASE_PATH) names its
 * entry after that path: two instances on one site don't hand each other their keys.
 */
import { APP_PATH } from './base.ts';

const UPLOAD_KEY = APP_PATH === '/' ? 'dead-drop:upload-key' : `dead-drop:upload-key:${APP_PATH}`;

export function loadUploadKey(): string {
  try {
    return localStorage.getItem(UPLOAD_KEY) ?? '';
  } catch {
    return '';
  }
}

export function saveUploadKey(key: string): void {
  try {
    localStorage.setItem(UPLOAD_KEY, key);
  } catch {
    // storage unavailable: the key lasts for this page only
  }
}

export function forgetUploadKey(): void {
  try {
    localStorage.removeItem(UPLOAD_KEY);
  } catch {
    // storage unavailable: nothing was remembered
  }
}
