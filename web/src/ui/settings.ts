/**
 * The upload key, remembered on this device by default (decision 12). Storage can be unavailable
 * (private modes, blocked site data); then nothing is remembered and nothing breaks.
 */
const UPLOAD_KEY = 'dead-drop:upload-key';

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
