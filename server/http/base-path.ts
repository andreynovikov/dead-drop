/**
 * Where a request falls relative to the base path (DD_BASE_PATH, see config.ts). `base` is '' at
 * the site's root, or '/a/b'; `pathname` comes from the WHATWG URL parser, so `.` and `..`
 * segments (also as `%2e`) are already resolved and can't reach above the base.
 *
 * - `{ kind: 'inside', path }`: below the base; `path` is the rest, starting with '/'.
 * - `{ kind: 'base' }`: the base itself without its trailing slash, which the caller redirects
 *   (relative URLs in the page only resolve below `<base>/`).
 * - `{ kind: 'outside' }`: not ours (another app's path when the site is shared).
 */
export type BasePathMatch =
  | { readonly kind: 'inside'; readonly path: string }
  | { readonly kind: 'base' }
  | { readonly kind: 'outside' };

export function matchBasePath(base: string, pathname: string): BasePathMatch {
  if (base === '') return { kind: 'inside', path: pathname };
  if (pathname === base) return { kind: 'base' };
  // `${base}/`, so /drop doesn't also claim /dropbox.
  if (pathname.startsWith(`${base}/`)) return { kind: 'inside', path: pathname.slice(base.length) };
  return { kind: 'outside' };
}
