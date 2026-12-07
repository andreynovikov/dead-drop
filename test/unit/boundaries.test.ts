import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { describe, test } from 'node:test';
import { checkProject, findViolations, RULES } from '../helpers/boundaries.ts';

const root = resolve(import.meta.dirname, '../..');

const coreRule = RULES.find((r) => r.dir === 'web/src/core');
const domainRule = RULES.find((r) => r.dir === 'server/domain');
assert.ok(coreRule && domainRule);

describe('layer boundaries', () => {
  test('the project has no violations', async () => {
    const violations = await checkProject(root);
    assert.deepEqual(
      violations.map((v) => `${v.file}:${v.line} ${v.match} (${v.rule})`),
      [],
    );
  });

  describe('checker self-test', () => {
    test('flags DOM access and UI imports in web core', () => {
      const src = [
        "import { h } from '../ui/dom.ts';",
        "import { readFile } from 'node:fs';",
        'export const el = document.createElement("div");',
        'localStorage.setItem("k", "v");',
      ].join('\n');
      const found = findViolations(coreRule, 'x.ts', src).map((v) => `${v.line}:${v.match}`);
      assert.deepEqual(found.sort(), [
        '1:../ui/dom.ts',
        '2:node:fs',
        '3:document.',
        '4:localStorage',
      ]);
    });

    test('flags multi-line and dynamic imports', () => {
      const src =
        "import {\n  a,\n  b,\n} from '../ui/x.ts';\nconst m = await import('../ui/y.ts');";
      const found = findViolations(coreRule, 'x.ts', src).map((v) => `${v.line}:${v.match}`);
      assert.deepEqual(found, ['4:../ui/x.ts', '5:../ui/y.ts']);
    });

    test('ignores comments', () => {
      const src = '// document.title\n/* window.alert\n localStorage */\nexport const ok = 1;';
      assert.deepEqual(findViolations(coreRule, 'x.ts', src), []);
    });

    test('flags HTTP types in server domain', () => {
      const src = "import type { IncomingMessage } from 'node:http';";
      const found = findViolations(domainRule, 'x.ts', src).map((v) => v.match);
      assert.deepEqual(found.sort(), ['IncomingMessage', 'node:http']);
    });
  });
});
