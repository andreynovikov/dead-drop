/**
 * The page's lists (M15): dead-drop-page.sha256 and dead-drop-cover.sha256, the SHA-256 of every
 * file a browser loads of the page, as scripts/check-page.ts names them, from a folder laid out as
 * web/dist is. `npm run build:bundle` writes them into dist/, and a release attaches them.
 *
 *   node scripts/page-lists.ts <folder> <out-dir>            writes both lists into <out-dir>
 *   node scripts/page-lists.ts --check <folder> <lists-dir>  exit 1 unless they are those, byte for byte
 *
 * Fails on a file of the folder that no list names, and on one a list names that the folder lacks:
 * a file the page newly loads must join PAGE_FILES or COVER_FILES (and so its list) first.
 */
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COVER_FOLDER, COVERED_APP_FILES } from '../server/http/app.ts';
import {
  blankSettings,
  COVER_FILES,
  formatList,
  LIST_NAMES,
  type Mode,
  PAGE_FILES,
  sha256,
} from './check-page.ts';

/** Where in the folder each listed file is: the cover's under cover/, the app's own as they are. */
function sourceOf(mode: Mode, name: string): string {
  if (mode === 'page') return name;
  return COVERED_APP_FILES.get(name) ?? `${COVER_FOLDER}/${name}`;
}

async function filesUnder(dir: string, top = dir): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await filesUnder(path, top)));
    else found.push(relative(top, path).split(sep).join('/'));
  }
  return found;
}

/** Both lists' text, from `folder`; throws on a file too many or too few. */
export async function pageLists(folder: string): Promise<Record<Mode, string>> {
  const present = new Set(await filesUnder(folder));
  const used = new Set<string>();
  const lists = {} as Record<Mode, string>;
  for (const [mode, files] of [
    ['page', PAGE_FILES],
    ['cover', COVER_FILES],
  ] as const) {
    const hashes = new Map<string, string>();
    for (const { name } of files) {
      const source = sourceOf(mode, name);
      if (!present.has(source))
        throw new Error(`${source} is missing: ${LIST_NAMES[mode]} needs it`);
      used.add(source);
      const bytes = await readFile(join(folder, source));
      if (mode === 'cover' && name === 'index.html') {
        const blank = blankSettings(bytes);
        if (typeof blank === 'string' || !blank.equals(bytes)) {
          throw new Error(`${source} must hold exactly one settings element, empty`);
        }
      }
      hashes.set(name, sha256(bytes));
    }
    lists[mode] = formatList(hashes);
  }
  const extra = [...present].filter((name) => !used.has(name)).sort();
  if (extra.length > 0) {
    throw new Error(`${extra.join(', ')}: in no list (a file the page loads joins check-page.ts)`);
  }
  return lists;
}

/** Writes both lists into `outDir`; returns their paths. */
export async function writePageLists(folder: string, outDir: string): Promise<string[]> {
  const lists = await pageLists(folder);
  const paths: string[] = [];
  for (const mode of ['page', 'cover'] as const) {
    const path = join(outDir, LIST_NAMES[mode]);
    await writeFile(path, lists[mode]);
    paths.push(path);
  }
  return paths;
}

async function main(argv: readonly string[]): Promise<number> {
  const check = argv[0] === '--check';
  const [folder, dir, ...rest] = check ? argv.slice(1) : argv;
  if (folder === undefined || dir === undefined || rest.length > 0) {
    console.error(
      'usage: node scripts/page-lists.ts [--check] <folder> <dir>\n' +
        '  writes the page lists of <folder> into <dir>, or with --check compares them with those in <dir>',
    );
    return 2;
  }
  let lists: Record<Mode, string>;
  try {
    lists = await pageLists(resolve(folder));
  } catch (err) {
    console.error(`page-lists: ${folder}: ${(err as Error).message}`);
    return 1;
  }
  if (!check) {
    for (const mode of ['page', 'cover'] as const) {
      await writeFile(join(dir, LIST_NAMES[mode]), lists[mode]);
    }
    return 0;
  }
  let status = 0;
  for (const mode of ['page', 'cover'] as const) {
    const path = join(dir, LIST_NAMES[mode]);
    const expected = await readFile(path, 'utf8').catch(() => null);
    if (expected === lists[mode]) {
      console.log(`page-lists: ${folder} matches ${path}`);
    } else {
      console.error(
        `page-lists: ${folder} doesn't match ${path}:\n${lists[mode]}` +
          (expected === null ? '(no such list)\n' : `the list holds:\n${expected}`),
      );
      status = 1;
    }
  }
  return status;
}

// Run as a script, not when a test or build-bundle imports it.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
