/**
 * Decrypted file names are untrusted: whoever uploaded them chose every character. These helpers
 * make them safe to show (no bidi tricks such as "invoice<RLO>fdp.exe", no control characters, no
 * invisible padding that pushes the real extension out of view) and well-formed (a lone surrogate,
 * which JSON can carry, would make encodeURIComponent throw).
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
 * Characters that show as nothing, or as blank space, without being spaces: the soft hyphen, the
 * zero-width space, invisible operators and format characters, the BOM, and the Hangul and Braille
 * fillers, which many fonts draw as wide blanks. A run of them pushes an extension out of view
 * (review L7). ZWJ and ZWNJ stay: emoji sequences and some scripts need them, and having no width,
 * they hide nothing.
 */
function isInvisible(cp: number): boolean {
  return (
    cp === 0x00ad ||
    cp === 0x034f ||
    cp === 0x115f ||
    cp === 0x1160 ||
    cp === 0x17b4 ||
    cp === 0x17b5 ||
    cp === 0x180e ||
    cp === 0x200b ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    cp === 0x2800 ||
    cp === 0x3164 ||
    cp === 0xfeff ||
    cp === 0xffa0
  );
}

/**
 * A name for display: unsafe and invisible characters removed, lone surrogates replaced by U+FFFD,
 * each run of white space cut to its first character, surrounding space trimmed, never empty.
 */
export function displayName(name: string, fallback: string): string {
  let cleaned = '';
  for (const char of name) {
    // A string iterates by code point, so a surrogate seen here has no partner.
    const cp = char.codePointAt(0) ?? 0;
    if (cp >= 0xd800 && cp <= 0xdfff) cleaned += '\ufffd';
    else if (!isUnsafeForDisplay(cp) && !isInvisible(cp)) cleaned += char;
  }
  cleaned = cleaned.replace(/(\s)\s+/gu, '$1').trim();
  return cleaned === '' ? fallback : cleaned;
}

/** The longest extension kept apart, dot included: past it, the last dot is likely part of the name. */
const MAX_EXTENSION_LENGTH = 16;

/** A name's extension (its last dot and what follows, if short and not all of it), and the rest. */
export function splitExtension(name: string): {
  readonly base: string;
  readonly extension: string;
} {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1 || name.length - dot > MAX_EXTENSION_LENGTH) {
    return { base: name, extension: '' };
  }
  return { base: name.slice(0, dot), extension: name.slice(dot) };
}

/** Letters of the scripts written right to left. */
const RTL_LETTER =
  /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Samaritan}\p{Script=Mandaic}\p{Script=Adlam}\p{Script=Hanifi_Rohingya}\p{Script=Yezidi}]/u;
const LETTER = /\p{L}/u;

/**
 * The direction to draw a name in (M11). The page draws a name with an extension as two boxes, the
 * part that gives way to an ellipsis and the extension (review L7), and two boxes match the way a
 * browser lays out the whole name only in the direction of the base's last letter: "تقرير Q3
 * report.txt" left to right, so ".txt" follows "report"; "تقرير.pdf" right to left. A name
 * without an extension is one box: `auto` (its first letter), as for any text. No letter: `auto`.
 */
export function nameDirection(name: string): 'ltr' | 'rtl' | 'auto' {
  const { base, extension } = splitExtension(name);
  if (extension === '') return 'auto';
  const last = [...base].reverse().find((ch) => LETTER.test(ch));
  if (last === undefined) return 'auto';
  return RTL_LETTER.test(last) ? 'rtl' : 'ltr';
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
    const { extension } = splitExtension(safe);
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
