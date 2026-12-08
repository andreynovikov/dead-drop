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
 * usually controls a whole /64 and could otherwise rotate addresses freely.
 */
export function rateLimitKey(ip: string): string {
  if (isIP(ip) !== 6 || ip.includes('.')) return ip;
  const [head = '', tail] = ip.split('::');
  const headParts = head === '' ? [] : head.split(':');
  const tailParts = tail === undefined || tail === '' ? [] : tail.split(':');
  const zeros = tail === undefined ? [] : Array(8 - headParts.length - tailParts.length).fill('0');
  const groups = [...headParts, ...zeros, ...tailParts].map((g) => g.replace(/^0+(?=.)/, ''));
  return `${groups.slice(0, 4).join(':')}::/64`;
}
