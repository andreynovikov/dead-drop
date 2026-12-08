/**
 * The path of a request target, if it is canonical: origin form (it starts with `/`), and exactly
 * what the WHATWG URL parser makes of it. Otherwise null, for a 400.
 *
 * Browsers only send canonical paths, so anything else was crafted. It also matters behind nginx:
 * nginx and the URL parser disagree about some paths, so nginx could apply one location's rules
 * (rate limits) while we route the request elsewhere. A `\` is an ordinary character to nginx and
 * a `/` to the URL parser (`/api\v1/session`); dot segments, `%2e%2e` and a leading `//` (read as
 * a host) are resolved differently or not at all. Refused too: characters the parser would escape,
 * a fragment, `*` (OPTIONS) and the absolute form, which no browser sends to an origin server.
 */
export function canonicalPath(target: string): string | null {
  if (!target.startsWith('/')) return null;
  const query = target.indexOf('?');
  const path = query === -1 ? target : target.slice(0, query);
  let parsed: string;
  try {
    parsed = new URL(target, 'http://localhost').pathname;
  } catch {
    return null; // e.g. `//[`, an unparsable host
  }
  return parsed === path ? path : null;
}
