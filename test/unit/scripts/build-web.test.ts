/**
 * The page is the same bytes wherever it is built (M15): from a checkout, and from what the
 * Dockerfile's build stage copies (no tsconfig file among it), so a release's lists hold for the
 * checkout's build, the image and the single file alike. Every file built is in a list. Builds
 * into folders of its own (`build-web.ts --out`), never web/dist.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pageLists } from '../../../scripts/page-lists.ts';

const root = resolve(import.meta.dirname, '../../..');

/** What the Dockerfile's build stage copies: its COPY sources, as .dockerignore lets them in. */
async function buildContext(): Promise<string[]> {
  const dockerfile = await readFile(join(root, 'Dockerfile'), 'utf8');
  const stage = dockerfile.split(/^FROM /m).find((s) => / AS build$/m.test(s.split('\n')[0] ?? ''));
  assert.ok(stage, 'the Dockerfile has a build stage');
  const sources = [...stage.matchAll(/^COPY (?!--)(.+) \S+$/gm)].flatMap((m) =>
    (m[1] ?? '').split(' '),
  );
  const allowed = (await readFile(join(root, '.dockerignore'), 'utf8'))
    .split('\n')
    .filter((l) => l.startsWith('!'))
    .map((l) => l.slice(1));
  const admitted = (path: string) =>
    allowed.some((a) => path === a || (a.endsWith('/') && path.startsWith(a)));
  const files: string[] = [];
  const walk = async (path: string): Promise<void> => {
    const entries = await readdir(join(root, path), { withFileTypes: true }).catch(() => null);
    if (entries === null) {
      if (admitted(path)) files.push(path);
      return;
    }
    for (const e of entries) await walk(`${path}/${e.name}`);
  };
  for (const source of sources) await walk(source);
  return files;
}

async function filesUnder(dir: string): Promise<Map<string, Buffer>> {
  const found = new Map<string, Buffer>();
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    found.set(relative(dir, path).split(sep).join('/'), await readFile(path));
  }
  return found;
}

function buildWeb(script: string, out: string): void {
  const run = spawnSync(process.execPath, [script, '--out', out], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
}

describe('the page build', () => {
  let tmp = '';
  before(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'dead-drop-page-build-'));
  });
  after(() => rm(tmp, { recursive: true, force: true }));

  test("the image's build context builds the checkout's bytes, and the lists hold them all", async () => {
    const context = join(tmp, 'context');
    const files = await buildContext();
    assert.ok(files.includes('scripts/build-web.ts'));
    assert.ok(!files.some((f) => f.includes('tsconfig')), 'no tsconfig in the build context');
    for (const file of files) {
      await mkdir(dirname(join(context, file)), { recursive: true });
      await cp(join(root, file), join(context, file));
    }
    await symlink(join(root, 'node_modules'), join(context, 'node_modules'));

    buildWeb(join(root, 'scripts/build-web.ts'), join(tmp, 'checkout'));
    buildWeb(join(context, 'scripts/build-web.ts'), join(tmp, 'image'));
    const checkout = await filesUnder(join(tmp, 'checkout'));
    const image = await filesUnder(join(tmp, 'image'));
    assert.deepEqual([...image.keys()].sort(), [...checkout.keys()].sort());
    for (const [name, bytes] of checkout) {
      assert.ok(image.get(name)?.equals(bytes), `${name} differs`);
    }
    // The icons go out as they are written, the tab's (M19) as the logo.
    for (const name of ['favicon.svg', 'favicon-open.svg', 'favicon-transfer.svg']) {
      const source = await readFile(join(root, 'web', name));
      assert.ok(checkout.get(name)?.equals(source), `${name} isn't the one in web/`);
    }
    // Every file built (the single file embeds them all) is in a list: pageLists fails otherwise.
    assert.deepEqual(await pageLists(join(tmp, 'image')), await pageLists(join(tmp, 'checkout')));
  });

  test('the TypeScript settings the build gives esbuild are the ones tsc checks with', async () => {
    const base = JSON.parse(await readFile(join(root, 'tsconfig.base.json'), 'utf8')) as {
      compilerOptions: Record<string, unknown>;
    };
    const source = await readFile(join(root, 'scripts/build-web.ts'), 'utf8');
    const raw = /tsconfigRaw: \{\s*compilerOptions: \{([^}]*)\}/.exec(source)?.[1] ?? '';
    for (const option of ['strict', 'verbatimModuleSyntax']) {
      assert.match(raw, new RegExp(`\\b${option}: ${base.compilerOptions[option]}\\b`), option);
    }
  });
});
