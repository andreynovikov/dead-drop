/**
 * The cover page's build check (M13): none of its files may name the project. A visitor who opens
 * a covered instance gets these files and nothing else, so a name, a format marker or the logo in
 * any of them gives the instance away to view-source or a search. scripts/build-web.ts runs it on
 * web/dist/cover after every build, and test/unit/web/cover.test.ts on a bundle made in memory.
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** The project's names and markers, as the plan lists them. */
export const COVER_MARKERS: readonly { readonly name: string; readonly pattern: RegExp }[] = [
  { name: 'the project’s name', pattern: /dead[\s_-]?drop/i },
  { name: 'the chunk AAD prefix', pattern: /dd1/ },
  { name: 'the upload key prefix', pattern: /ddk_/ },
  // The first command of the logo's path (web/favicon.svg).
  { name: 'the logo', pattern: /18\.274[ ,]11\.255/ },
];

/** The markers found in `text`, by name. */
export function coverMarkers(text: string): string[] {
  return COVER_MARKERS.filter((m) => m.pattern.test(text)).map((m) => m.name);
}

/** Every marker in a folder's files, as `file: marker`. */
export async function checkCoverFolder(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    for (const marker of coverMarkers(await readFile(path, 'latin1'))) {
      found.push(`${path}: ${marker}`);
    }
  }
  return found;
}
