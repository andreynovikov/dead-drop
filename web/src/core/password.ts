/**
 * Drop passwords: generation, canonicalisation and validation.
 *
 * Every password is canonicalised before key derivation, identically for uploader and recipient:
 *  - If it looks like a generated code (20 Crockford base32 symbols once dashes/spaces are dropped,
 *    any case, look-alikes O→0 and I/L→1), it becomes the dashed upper-case form
 *    `XXXX-XXXX-XXXX-XXXX-XXXX`. Typing it sloppily still opens the same drop, and so does typing
 *    it on another keyboard (M11): full-width forms, Arabic-Indic digits and Cyrillic letters that
 *    look like the code's Latin ones are folded first (`foldCode`).
 *  - Otherwise it's a custom password: Unicode NFC + trim, nothing else (case and inner spaces kept).
 *    It needs 12 characters and must pass the strength floor in `weak-passwords.ts`. That applies
 *    to opening a drop too, since nothing tells opening from creating (review L9).
 */
import { CODE_ALPHABET, CODE_GROUP_LENGTH, CODE_LENGTH } from '../../../shared/contract.ts';
import type { Bytes } from '../../../shared/encoding.ts';
import { isWeakPassword } from './weak-passwords.ts';

// The code's alphabet and shape live in shared/contract.ts, since drop pictures carry codes too.
export {
  CODE_ALPHABET,
  CODE_GROUP_LENGTH,
  CODE_GROUPS,
  CODE_LENGTH,
} from '../../../shared/contract.ts';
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

/** Cyrillic capitals drawn like Latin ones of the code (and О like O, so 0). */
const CYRILLIC: Readonly<Record<string, string>> = {
  А: 'A',
  В: 'B',
  Е: 'E',
  К: 'K',
  М: 'M',
  Н: 'H',
  О: '0',
  Р: 'P',
  С: 'C',
  Т: 'T',
  У: 'Y',
  Х: 'X',
};

/** Arabic-Indic (٠–٩) and Extended Arabic-Indic (۰–۹, Persian and Urdu) digits. */
const ARABIC_DIGITS = /[\u0660-\u0669\u06F0-\u06F9]/g;

/** Dashes a keyboard or an input method may give for "-": hyphens, en and em dashes, minus. */
const DASHES = /[\u2010-\u2015\u2212]/g;

/**
 * A code as typed on another keyboard, in the characters `asCode` knows: NFKC turns full-width
 * forms (a Chinese input method in full-width mode: `７ＫＱ２－…`, the ideographic space) into
 * ASCII; Arabic-Indic digits become 0–9, other dashes "-", and Cyrillic look-alikes Latin capitals.
 * Only the code check uses it: a custom password is never folded.
 */
function foldCode(input: string): string {
  return input
    .normalize('NFKC')
    .replace(ARABIC_DIGITS, (d) => String((d.codePointAt(0) ?? 0) & 0xf))
    .replace(DASHES, '-')
    .toUpperCase()
    .replace(/[\u0400-\u04FF]/g, (ch) => CYRILLIC[ch] ?? ch);
}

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
  const compact = foldCode(input).replace(/[\s-]+/g, '');
  if (compact.length !== CODE_LENGTH) return null;
  let symbols = '';
  for (const ch of compact) {
    const symbol = LOOKALIKES[ch] ?? ch;
    if (!CODE_ALPHABET.includes(symbol)) return null;
    symbols += symbol;
  }
  return formatCode(symbols);
}

/**
 * A generated code's canonical form, or null when `input` isn't one: what `checkPassword` gives a
 * code, without the strength check that only custom passwords need. The cover page (M13) opens the
 * code a drop picture holds with it, and so doesn't carry the list of weak passwords.
 */
export function codePassword(input: string): CanonicalPassword | null {
  return asCode(input.normalize('NFC').trim());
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
