/** Where the server runs from: its source tree, or the single file (M10). */
import { resolve } from 'node:path';
import { EMBEDDED_WEB } from './embedded-web.ts';

export interface Runtime {
  /** The folder a relative DD_DATA_DIR (or DD_WEB_DIR) resolves against. */
  readonly home: string;
  /** The page built into the single file, by path; null when it comes from a folder (DD_WEB_DIR). */
  readonly web: ReadonlyMap<string, Uint8Array> | null;
}

/**
 * From source (and in Docker): the project folder, with the page in web/dist. In the single file,
 * every module shares the file's `import.meta`, so this is the file's own folder (symlinks
 * resolved), and the page is the one built in.
 */
export const RUNTIME: Runtime =
  EMBEDDED_WEB === null
    ? { home: resolve(import.meta.dirname, '../..'), web: null }
    : { home: import.meta.dirname, web: EMBEDDED_WEB };
