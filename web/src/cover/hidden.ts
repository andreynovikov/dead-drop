/**
 * The two names of the project's format that the cover page needs (M13), kept out of its script's
 * text: each character's code XOR MASK. That defeats view-source and a search for them, not
 * someone who runs the script, who sees PBKDF2, HKDF and a proof of work anyway (decided
 * 2026-12-11). test/unit/web/cover.test.ts checks them against shared/contract.ts.
 */
const MASK = 0x5a;

const reveal = (codes: readonly number[]): string =>
  String.fromCharCode(...codes.map((code) => code ^ MASK));

/** HKDF_INFO.lookup: the label of the lookup ID's derivation (format v1). */
const LOOKUP_LABEL = [
  62, 63, 59, 62, 119, 62, 40, 53, 42, 117, 44, 107, 117, 54, 53, 53, 49, 47, 42,
];

/** UPLOAD_KEY_PREFIX: an upload key's text starts with it; a key picture holds only the bytes. */
const KEY_PREFIX = [62, 62, 49, 5];

export const lookupLabel = (): string => reveal(LOOKUP_LABEL);
export const keyPrefix = (): string => reveal(KEY_PREFIX);
