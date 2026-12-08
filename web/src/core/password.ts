/**
 * Drop passwords: generation, canonicalisation and validation.
 *
 * Every password is canonicalised before key derivation, identically for uploader and recipient:
 *  - If it looks like a generated code (20 Crockford base32 symbols once dashes/spaces are dropped,
 *    any case, look-alikes O→0 and I/L→1), it becomes the dashed upper-case form
 *    `XXXX-XXXX-XXXX-XXXX-XXXX`. Typing it sloppily still opens the same drop.
 *  - Otherwise it's a custom password: Unicode NFC + trim, nothing else (case and inner spaces kept).
 *    It needs 12 characters and must pass the strength floor in `weak-passwords.ts`. That applies
 *    to opening a drop too, since nothing tells opening from creating (review L9).
 */
import type { Bytes } from '../../../shared/encoding.ts';
import { isWeakPassword } from './weak-passwords.ts';

/** Crockford base32: no I, L, O, U. 32 symbols, so `byte & 31` is unbiased. */
export const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const CODE_GROUPS = 5;
export const CODE_GROUP_LENGTH = 4;
/** 20 symbols × 5 bits = 100 bits of entropy. */
export const CODE_LENGTH = CODE_GROUPS * CODE_GROUP_LENGTH;
export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 256;

/** A password that went through `checkPassword`; only these can be fed to key derivation. */
export type CanonicalPassword = string & { readonly __brand: 'CanonicalPassword' };

export type PasswordKind = 'code' | 'custom';

export type PasswordCheck =
  | { readonly ok: true; readonly password: CanonicalPassword; readonly kind: PasswordKind }
  | { readonly ok: false; readonly reason: 'EMPTY' | 'TOO_SHORT' | 'TOO_LONG' | 'TOO_WEAK' };

export type RandomBytes = (length: number) => Bytes;

const defaultRandom: RandomBytes = (length) => crypto.getRandomValues(new Uint8Array(length));

const LOOKALIKES: Readonly<Record<string, string>> = { O: '0', I: '1', L: '1' };

function formatCode(symbols: string): CanonicalPassword {
  const groups: string[] = [];
  for (let i = 0; i < symbols.length; i += CODE_GROUP_LENGTH) {
    groups.push(symbols.slice(i, i + CODE_GROUP_LENGTH));
  }
  return groups.join('-') as CanonicalPassword;
}

export function generateCode(random: RandomBytes = defaultRandom): CanonicalPassword {
  const bytes = random(CODE_LENGTH);
  let symbols = '';
  for (const byte of bytes) symbols += CODE_ALPHABET[byte & 31];
  return formatCode(symbols);
}

/** Returns the canonical code form, or null if `input` isn't a generated code. */
function asCode(input: string): CanonicalPassword | null {
  const compact = input.replace(/[\s-]+/g, '').toUpperCase();
  if (compact.length !== CODE_LENGTH) return null;
  let symbols = '';
  for (const ch of compact) {
    const symbol = LOOKALIKES[ch] ?? ch;
    if (!CODE_ALPHABET.includes(symbol)) return null;
    symbols += symbol;
  }
  return formatCode(symbols);
}

export function checkPassword(input: string): PasswordCheck {
  const trimmed = input.normalize('NFC').trim();
  if (trimmed === '') return { ok: false, reason: 'EMPTY' };
  const code = asCode(trimmed);
  if (code !== null) return { ok: true, password: code, kind: 'code' };
  const length = [...trimmed].length; // code points, so emoji count once
  if (length < MIN_PASSWORD_LENGTH) return { ok: false, reason: 'TOO_SHORT' };
  if (length > MAX_PASSWORD_LENGTH) return { ok: false, reason: 'TOO_LONG' };
  if (isWeakPassword(trimmed)) return { ok: false, reason: 'TOO_WEAK' };
  return { ok: true, password: trimmed as CanonicalPassword, kind: 'custom' };
}
