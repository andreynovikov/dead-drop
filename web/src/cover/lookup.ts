/**
 * The password's keys for the cover page (M13), derived as web/src/core/crypto.ts derives them
 * (`derivePasswordKeys`: PBKDF2, then the lookup ID by HKDF), with the label kept encoded
 * (hidden.ts). The app takes the result as it is (`DropSession.fromOpened`), so the two must agree:
 * test/unit/web/cover.test.ts pins this one to the core's.
 */
import {
  KDF_SALT_BYTES,
  LOOKUP_ID_BYTES,
  MAX_KDF_ITERATIONS,
  MIN_KDF_ITERATIONS,
} from '../../../shared/contract.ts';
import { type Bytes, base64urlEncode, utf8Encode } from '../../../shared/encoding.ts';
import type { KdfParams, PasswordKeys } from '../core/crypto.ts';
import type { CanonicalPassword } from '../core/password.ts';
import { lookupLabel } from './hidden.ts';

export async function lookupKeys(
  password: CanonicalPassword,
  params: KdfParams,
): Promise<PasswordKeys> {
  const { iterations, salt } = params;
  if (
    !Number.isInteger(iterations) ||
    iterations < MIN_KDF_ITERATIONS ||
    iterations > MAX_KDF_ITERATIONS ||
    salt.length !== KDF_SALT_BYTES
  ) {
    throw new RangeError('bad parameters');
  }
  const subtle = globalThis.crypto.subtle;
  const base = await subtle.importKey('raw', utf8Encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits: Bytes = new Uint8Array(
    await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, 256),
  );
  try {
    const master = await subtle.importKey('raw', bits, 'HKDF', false, ['deriveBits']);
    const info = utf8Encode(lookupLabel());
    const lookup = await subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info },
      master,
      LOOKUP_ID_BYTES * 8,
    );
    return { lookupId: base64urlEncode(new Uint8Array(lookup)), master };
  } finally {
    bits.fill(0);
  }
}
