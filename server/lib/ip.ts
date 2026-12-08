/**
 * Client IP resolution behind nginx. `X-Real-IP` is honoured only when the TCP peer is a trusted
 * proxy; otherwise anyone could spoof the header and dodge rate limits.
 * IPs are used only as in-memory rate-limit keys, never logged or persisted.
 */
import { BlockList, isIP } from 'node:net';

/** Parses "a.b.c.d/nn, ::1/128, 10.0.0.1" into normalised CIDRs (bare addresses get /32 or /128). */
export function parseCidrList(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(',')) {
    const item = raw.trim();
    if (item === '') continue;
    const [address = '', prefixText, extra] = item.split('/');
    const family = isIP(address);
    if (family === 0 || extra !== undefined) throw new RangeError(`invalid CIDR: "${item}"`);
    const max = family === 4 ? 32 : 128;
    const prefix = prefixText === undefined ? max : Number(prefixText);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > max || prefixText === '') {
      throw new RangeError(`invalid CIDR prefix: "${item}"`);
    }
    out.push(`${address}/${prefix}`);
  }
  return out;
}

export function buildBlockList(cidrs: readonly string[]): BlockList {
  const list = new BlockList();
  for (const cidr of cidrs) {
    const [address = '', prefix = ''] = cidr.split('/');
    list.addSubnet(address, Number(prefix), isIP(address) === 4 ? 'ipv4' : 'ipv6');
  }
  return list;
}

function normalise(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  return mapped?.[1] ?? ip.toLowerCase();
}

/** Whether the TCP peer is a trusted proxy, whose `X-Real-IP` counts. */
export function isTrustedPeer(remoteAddress: string | undefined, trusted: BlockList): boolean {
  const remote = normalise(remoteAddress ?? '');
  const family = isIP(remote);
  return family !== 0 && trusted.check(remote, family === 4 ? 'ipv4' : 'ipv6');
}

export function clientIp(
  remoteAddress: string | undefined,
  realIpHeader: string | readonly string[] | undefined,
  trusted: BlockList,
): string {
  const remote = normalise(remoteAddress ?? '');
  const family = isIP(remote);
  if (family === 0) return 'unknown';
  if (typeof realIpHeader === 'string' && trusted.check(remote, family === 4 ? 'ipv4' : 'ipv6')) {
    const forwarded = normalise(realIpHeader.trim());
    if (isIP(forwarded) !== 0) return forwarded;
  }
  return remote;
}

/**
 * Rate-limit bucket key: the IPv4 address, or the /64 prefix for IPv6, because one subscriber
 * usually controls a whole /64 and could otherwise rotate addresses freely. (Limiters also use
 * the wider prefixes: `rateLimitKeys`.)
 */
export function rateLimitKey(ip: string): string {
  return rateLimitKeys(ip)[0] ?? ip;
}

/**
 * Every bucket key of a client, narrowest first: the IPv4 address alone, or for IPv6 its /64,
 * /56 and /48. One subscriber or tunnel broker customer can hold a whole /48 (65,536 /64s), so
 * the wider prefixes get buckets of their own, with larger budgets (review M6).
 */
export function rateLimitKeys(ip: string): string[] {
  const groups = ipv6Groups(ip);
  if (!groups) return [ip];
  const hex = (n: number) => n.toString(16);
  const [a = 0, b = 0, c = 0, d = 0] = groups;
  return [
    `${[a, b, c, d].map(hex).join(':')}::/64`,
    `${[a, b, c, d & 0xff00].map(hex).join(':')}::/56`,
    `${[a, b, c].map(hex).join(':')}::/48`,
  ];
}

/** The eight 16-bit groups of an IPv6 address; undefined for IPv4 and IPv4-mapped addresses. */
function ipv6Groups(ip: string): number[] | undefined {
  if (isIP(ip) !== 6 || ip.includes('.')) return undefined;
  const [head = '', tail] = ip.split('::');
  const headParts = head === '' ? [] : head.split(':');
  const tailParts = tail === undefined || tail === '' ? [] : tail.split(':');
  const zeros = tail === undefined ? [] : Array(8 - headParts.length - tailParts.length).fill('0');
  return [...headParts, ...zeros, ...tailParts].map((g) => Number.parseInt(g, 16));
}
