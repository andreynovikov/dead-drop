import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, test } from 'node:test';
import { MIN_NODE_MAJOR, nodeVersionProblem } from '../../../server/lib/node-version.ts';
import { VERSION } from '../../../server/lib/version.ts';

describe('version', () => {
  test('is the one package.json carries', async () => {
    const pkg: unknown = JSON.parse(
      await readFile(new URL('../../../package.json', import.meta.url), 'utf8'),
    );
    assert.ok(typeof pkg === 'object' && pkg !== null && 'version' in pkg);
    assert.equal(VERSION, pkg.version);
    assert.match(VERSION, /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/);
  });
});

describe('the Node version check (M10)', () => {
  test('24 is the floor, as .nvmrc and package.json say', async () => {
    assert.equal(MIN_NODE_MAJOR, 24);
    const nvmrc = (await readFile(new URL('../../../.nvmrc', import.meta.url), 'utf8')).trim();
    assert.equal(nvmrc, String(MIN_NODE_MAJOR));
    const pkg = JSON.parse(
      await readFile(new URL('../../../package.json', import.meta.url), 'utf8'),
    ) as { engines?: { node?: string } };
    assert.equal(pkg.engines?.node, `>=${MIN_NODE_MAJOR}`);
  });

  test('Node 24 and later run', () => {
    for (const version of ['24.0.0', '24.9.0', '25.2.1', '26.0.0-pre', '100.0.0']) {
      assert.equal(nodeVersionProblem(version), null, version);
    }
    assert.equal(nodeVersionProblem(process.versions.node), null, 'the Node running this');
  });

  test('older ones are refused, with a message that names both versions', () => {
    for (const version of ['23.11.1', '22.12.0', '20.19.2', '18.0.0', '2.4.0', '0.12.18']) {
      assert.equal(
        nodeVersionProblem(version),
        `Dead Drop needs Node.js 24 or later; this is Node.js ${version}.`,
      );
    }
  });

  test('a version it can’t read is refused too', () => {
    for (const version of ['', 'v24.0.0', '24', '24.1', 'x.y.z', 'twenty-four']) {
      assert.notEqual(nodeVersionProblem(version), null, version);
    }
  });
});
