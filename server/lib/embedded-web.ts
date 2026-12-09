/**
 * The web page built into the single file (M10), by path under web/dist ('index.html', 'app.js' …).
 * Here, and so from source and in Docker, there is none. scripts/build-bundle.ts replaces this
 * module with one that holds every file of web/dist.
 */
export const EMBEDDED_WEB: ReadonlyMap<string, Uint8Array> | null = null;
