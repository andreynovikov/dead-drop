/**
 * What a value typed into an upload-key field is. Only a well-formed key may be sent (decision 12):
 * anything else stays in the browser, above all a drop password pasted into the wrong field,
 * which the server must never learn.
 */
import { UPLOAD_KEY_PATTERN } from '../../../shared/contract.ts';
import { checkPassword } from './password.ts';

export type UploadKeyFormat = 'ok' | 'empty' | 'drop-code' | 'malformed';

export function uploadKeyFormat(value: string): UploadKeyFormat {
  const key = value.trim();
  if (key === '') return 'empty';
  if (UPLOAD_KEY_PATTERN.test(key)) return 'ok';
  const asPassword = checkPassword(key);
  return asPassword.ok && asPassword.kind === 'code' ? 'drop-code' : 'malformed';
}
