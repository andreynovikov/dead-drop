/**
 * The operator's details (M17): who runs the instance, and links to their privacy notice, imprint
 * and contact. The server checks them at startup (`server/config.ts`), and the page checks each
 * link again before it draws one, so neither ever gives a link a scheme other than these.
 */
import type { OperatorDetails } from './contract.ts';

/** The links, in the order the page shows them. */
export const OPERATOR_LINKS = ['privacyUrl', 'imprintUrl', 'contactUrl'] as const;
export type OperatorLink = (typeof OPERATOR_LINKS)[number];

/** The schemes each link may have: a web page, and for the contact also an email address. */
export const OPERATOR_LINK_SCHEMES: Readonly<Record<OperatorLink, readonly string[]>> = {
  privacyUrl: ['https:'],
  imprintUrl: ['https:'],
  contactUrl: ['https:', 'mailto:'],
};

/** At most this many characters (code points) in the name. */
export const OPERATOR_NAME_MAX = 100;
/** At most this many characters in a link, as the URL parser writes it. */
export const OPERATOR_URL_MAX = 2048;

/** Control characters, and the line and paragraph separators: a name is one line of text. */
const NOT_IN_A_NAME = /[\p{Cc}\p{Zl}\p{Zp}]/u;

/** The name trimmed, or a RangeError saying what is wrong with it. */
export function checkOperatorName(raw: string): string {
  const name = raw.trim();
  if (name === '') throw new RangeError('must not be empty');
  if ([...name].length > OPERATOR_NAME_MAX) {
    throw new RangeError(`must be at most ${OPERATOR_NAME_MAX} characters`);
  }
  if (NOT_IN_A_NAME.test(name)) {
    throw new RangeError('must be one line of text, without control characters');
  }
  return name;
}

/** The link as the URL parser writes it, or a RangeError saying what is wrong with it. */
export function checkOperatorUrl(link: OperatorLink, raw: string): string {
  const schemes = OPERATOR_LINK_SCHEMES[link];
  const wanted = `an absolute ${schemes.join(' or ')} URL`;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new RangeError(`must be ${wanted}, got "${raw}"`);
  }
  if (!schemes.includes(url.protocol)) throw new RangeError(`must be ${wanted}, got "${raw}"`);
  if (url.username !== '' || url.password !== '') {
    throw new RangeError('must not hold a user name or password');
  }
  if (url.protocol === 'mailto:' && !url.pathname.includes('@')) {
    throw new RangeError(`a mailto: URL needs an address, got "${raw}"`);
  }
  if (url.href.length > OPERATOR_URL_MAX) {
    throw new RangeError(`must be at most ${OPERATOR_URL_MAX} characters`);
  }
  return url.href;
}

/**
 * What of `details` the page may draw: the name if it is one, and each link that passes
 * `checkOperatorUrl` as it stands. Null when nothing is left.
 */
export function drawableOperator(details: OperatorDetails | undefined): OperatorDetails | null {
  if (!details) return null;
  const valid = (check: () => string, expected: string): boolean => {
    try {
      return check() === expected;
    } catch {
      return false;
    }
  };
  const { name } = details;
  const kept: { -readonly [K in keyof OperatorDetails]: OperatorDetails[K] } = {};
  if (typeof name === 'string' && valid(() => checkOperatorName(name), name)) kept.name = name;
  for (const link of OPERATOR_LINKS) {
    const url = details[link];
    if (typeof url === 'string' && valid(() => checkOperatorUrl(link, url), url)) kept[link] = url;
  }
  return Object.keys(kept).length > 0 ? kept : null;
}
