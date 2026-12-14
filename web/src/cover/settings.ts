/**
 * The public config the cover's page carries (M14): the server fills its settings element
 * (COVER_SETTINGS_META) with the config as base64url-encoded JSON, so no config route is left to
 * find. No DOM: the page hands over the element's content, and Node tests a page's text.
 */
import type { PublicConfig } from '../../../shared/contract.ts';
import { base64urlDecode } from '../../../shared/encoding.ts';

/** The config in a settings element's content, or null if there is none to read. */
export function readSettings(content: string | null | undefined): PublicConfig | null {
  if (!content) return null;
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(base64urlDecode(content)));
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || !('kdf' in value) || !('limits' in value)) {
    return null;
  }
  const { kdf } = value;
  if (typeof kdf !== 'object' || kdf === null || !('iterations' in kdf) || !('salt' in kdf)) {
    return null;
  }
  if (typeof kdf.iterations !== 'number' || typeof kdf.salt !== 'string') return null;
  return value as PublicConfig;
}
