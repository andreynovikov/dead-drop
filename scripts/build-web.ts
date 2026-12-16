/**
 * Builds the browser bundle into web/dist with esbuild (build-time only dependency).
 *   node scripts/build-web.ts                production build (minified, no source maps)
 *   node scripts/build-web.ts --out <dir>    the same, into another folder (the build's test)
 *   node scripts/build-web.ts --watch        rebuild on change (source maps, static files re-copied)
 *
 * esbuild gets its TypeScript settings here (`tsconfigRaw`), which stops it looking for tsconfig
 * files: the image's build context has none, and a release's page must be the same bytes from a
 * checkout, the image and the single file (M15). They are what `tsc` checks the code with.
 */
import { watch as watchFs } from 'node:fs';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { type BuildOptions, build, context } from 'esbuild';
import { checkCoverFolder } from './cover-check.ts';

const root = resolve(import.meta.dirname, '..');
const webDir = resolve(root, 'web');
const outAt = process.argv.indexOf('--out');
const outArg = outAt >= 0 ? process.argv[outAt + 1] : undefined;
if (outAt >= 0 && (outArg === undefined || outArg.startsWith('--'))) {
  console.error('usage: node scripts/build-web.ts [--out <dir> | --watch]');
  process.exit(2);
}
const outdir = outArg === undefined ? resolve(webDir, 'dist') : resolve(outArg);
const STATIC_FILES = [
  'index.html',
  'styles.css',
  'favicon.svg',
  // The tab's icon while a drop is open, and while files move (M19).
  'favicon-open.svg',
  'favicon-transfer.svg',
  // The cover page (M13), served at the root in its place with DD_COVER=on.
  'cover/index.html',
  'cover/compress.css',
  'cover/icon.svg',
] as const;
const watchMode = process.argv.includes('--watch');

const common: BuildOptions = {
  outdir,
  bundle: true,
  platform: 'browser',
  target: ['es2022'],
  minify: !watchMode,
  sourcemap: watchMode ? 'linked' : false,
  legalComments: 'none',
  // The translations (M11) go out as UTF-8, which the server declares for every script, rather
  // than as \u escapes: six bytes for each Cyrillic, Arabic or Chinese character instead of two
  // or three.
  charset: 'utf8',
  // As tsconfig.base.json has them: `strict` starts each classic script (the workers) with
  // "use strict". Given here, so no tsconfig file found nearby (or missing) changes a byte.
  tsconfigRaw: {
    compilerOptions: { strict: true, verbatimModuleSyntax: true, useDefineForClassFields: true },
  },
  logLevel: 'info',
};

/** The page is an ES module; workers are classic scripts (module workers are less portable). */
const builds: BuildOptions[] = [
  { ...common, entryPoints: { app: resolve(webDir, 'src/ui/main.ts') }, format: 'esm' },
  {
    ...common,
    entryPoints: { 'pow-worker': resolve(webDir, 'src/workers/pow.ts') },
    format: 'iife',
  },
  // Served at <app root>/sw.js; registered with the narrow scope <app root>/_download/ (see
  // web/src/sw-protocol.ts). Every URL is relative, so one build serves any DD_BASE_PATH.
  { ...common, entryPoints: { sw: resolve(webDir, 'src/sw.ts') }, format: 'iife' },
  // The cover page (M13) and a PoW worker of its own: the app's answers only to the cover cookie.
  // The cover loads the app at run time (import() of a computed URL: assets/codec.js, which the
  // server maps to app.js), so it's never bundled in.
  {
    ...common,
    entryPoints: { 'cover/compress': resolve(webDir, 'src/cover/main.ts') },
    format: 'esm',
  },
  {
    ...common,
    entryPoints: { 'cover/worker': resolve(webDir, 'src/workers/pow.ts') },
    format: 'iife',
  },
];

async function copyStatic(): Promise<void> {
  await Promise.all(STATIC_FILES.map((f) => copyFile(resolve(webDir, f), resolve(outdir, f))));
}

await rm(outdir, { recursive: true, force: true });
await mkdir(resolve(outdir, 'cover'), { recursive: true });
await copyStatic();

if (watchMode) {
  for (const options of builds) await (await context(options)).watch();
  watchFs(webDir, { recursive: true }, (_event, file) => {
    if (file !== null && (STATIC_FILES as readonly string[]).includes(file)) {
      copyStatic().catch((err: unknown) => console.error('copy failed:', err));
    }
  });
  console.log('watching web/ for changes…');
} else {
  await Promise.all(builds.map((options) => build(options)));
  const found = await checkCoverFolder(resolve(outdir, 'cover'));
  if (found.length > 0) {
    console.error(`The cover page names the project:\n  ${found.join('\n  ')}`);
    process.exit(1);
  }
}
