/**
 * Decrypted file names are untrusted: whoever uploaded them chose every character. These helpers
 * make them safe to show (no bidi tricks such as "invoice<RLO>fdp.exe", no control characters).
 */

/** C0/C1 controls, the Arabic letter mark, LRM/RLM, line/paragraph separators, bidi controls. */
function isUnsafeForDisplay(cp: number): boolean {
  return (
    cp < 0x20 ||
    (cp >= 0x7f && cp <= 0x9f) ||
    cp === 0x061c ||
    cp === 0x200e ||
    cp === 0x200f ||
    (cp >= 0x2028 && cp <= 0x202e) ||
    (cp >= 0x2066 && cp <= 0x2069)
  );
}

/** A name for display: unsafe characters removed, surrounding space trimmed, never empty. */
export function displayName(name: string, fallback: string): string {
  let cleaned = '';
  for (const char of name) {
    if (!isUnsafeForDisplay(char.codePointAt(0) ?? 0)) cleaned += char;
  }
  cleaned = cleaned.trim();
  return cleaned === '' ? fallback : cleaned;
}
