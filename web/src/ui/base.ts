/**
 * Where the app lives: the folder app.js was loaded from, e.g. `https://example.com/` or
 * `https://example.com/tools/drop/` (DD_BASE_PATH). The page builds every URL it requests (API,
 * workers, download URLs, images) with `appUrl`, so one build works at a site's root and under
 * any path. Never write root-absolute URLs (`/x`) in web/: they'd leave the base path.
 */
export const APP_ROOT: string = new URL('./', import.meta.url).href;

/** The base path as the browser sees it, with both slashes: `/` or `/tools/drop/`. */
export const APP_PATH: string = new URL(APP_ROOT).pathname;

/** Resolves a path relative to the app's root (no leading slash): `appUrl('sw.js')`. */
export function appUrl(path: string): string {
  return new URL(path, APP_ROOT).href;
}
