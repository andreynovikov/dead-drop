/**
 * Decrypted file names are untrusted: whoever uploaded them chose every character. These helpers
 * make them safe to show (no bidi tricks such as "invoice<RLO>fdp.exe", no control characters)
 * and well-formed (a lone surrogate, which JSON can carry, would make encodeURIComponent throw).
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

/**
 * A name for display: unsafe characters removed, lone surrogates replaced by U+FFFD, surrounding
 * space trimmed, never empty.
 */
export function displayName(name: string, fallback: string): string {
  let cleaned = '';
  for (const char of name) {
    // A string iterates by code point, so a surrogate seen here has no partner.
    const cp = char.codePointAt(0) ?? 0;
    if (cp >= 0xd800 && cp <= 0xdfff) cleaned += '\ufffd';
    else if (!isUnsafeForDisplay(cp)) cleaned += char;
  }
  cleaned = cleaned.trim();
  return cleaned === '' ? fallback : cleaned;
}

/** Characters Windows forbids in file names, plus both path separators. */
const FORBIDDEN_IN_FILE_NAMES = new Set(['/', '\\', ':', '*', '?', '"', '<', '>', '|']);
const WINDOWS_DEVICE_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
/** Most filesystems allow 255 bytes per name; leave room for a browser's " (1)" suffix. */
const MAX_FILE_NAME_BYTES = 240;
const utf8Length = (text: string): number => new TextEncoder().encode(text).length;

/**
 * A name to save a download under: no path separators or characters Windows rejects, no device
 * names, no trailing dots or spaces, at most 240 UTF-8 bytes (keeping a short extension), and
 * never empty. Browsers sanitise too; this makes the result the same everywhere.
 */
export function safeFileName(name: string, fallback = 'download'): string {
  let safe = '';
  for (const char of displayName(name, '')) {
    safe += FORBIDDEN_IN_FILE_NAMES.has(char) ? '_' : char;
  }
  safe = safe.replace(/[. ]+$/, '');
  if (/^[. ]*$/.test(safe)) return fallback;
  if (WINDOWS_DEVICE_NAMES.test(safe)) safe = `_${safe}`;
  if (utf8Length(safe) > MAX_FILE_NAME_BYTES) {
    const dot = safe.lastIndexOf('.');
    const extension = dot > 0 && safe.length - dot <= 16 ? safe.slice(dot) : '';
    const base = [...safe.slice(0, safe.length - extension.length)];
    while (base.length > 0 && utf8Length(base.join('') + extension) > MAX_FILE_NAME_BYTES) {
      base.pop();
    }
    safe = (base.join('').replace(/[. ]+$/, '') || fallback) + extension;
  }
  return safe;
}

/**
 * The Content-Disposition header for a download (RFC 6266): `filename*` carries the exact name
 * in UTF-8 (RFC 8187), and `filename` an ASCII stand-in for old clients.
 */
export function contentDisposition(name: string): string {
  const safe = safeFileName(name);
  const ascii = safe.replace(/[^\x20-\x7e]|[%"\\]/g, '_');
  const encoded = encodeURIComponent(safe).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
