/**
 * web/styles.css lays out with logical properties only, so the Arabic page (dir="rtl") mirrors by
 * itself (M11): no left or right anywhere, and no shorthand that sets the two sides differently.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, test } from 'node:test';
import { physical } from '../../helpers/css.ts';

const CSS = readFileSync(resolve(import.meta.dirname, '../../../web/styles.css'), 'utf8');

/** Where physical is right: the spinner's gap turns, so its side doesn't matter. */
const ALLOWED = ['border-right-color: transparent'];

describe('the cover page’s stylesheet mirrors too (M13)', () => {
  test('no physical direction at all', () => {
    const css = readFileSync(
      resolve(import.meta.dirname, '../../../web/cover/compress.css'),
      'utf8',
    );
    assert.deepEqual(physical(css), []);
  });
});

describe('styles.css mirrors for right-to-left', () => {
  test('no physical direction outside the allowlist', () => {
    const found = physical(CSS).filter((d) => !ALLOWED.some((a) => d.endsWith(a)));
    assert.deepEqual(found, []);
  });

  test('the allowlist is still needed (each entry matches)', () => {
    for (const allowed of ALLOWED) {
      assert.ok(
        physical(CSS).some((d) => d.endsWith(allowed)),
        `${allowed} is gone: drop it from the list`,
      );
    }
  });

  test('the check catches each kind of physical declaration', () => {
    const css = [
      '.a { margin-left: 1rem; }',
      '.b { padding-right: 0; }',
      '.c { left: 0; }',
      '.d { text-align: right; }',
      '.e { float: left; }',
      '.f { margin: 0 1rem 0 0; }',
      '.g { border-radius: 4px 0 0 4px; }',
      '.h { transform-origin: left top; }',
      '/* left: 0; */ .ok { margin: 0 1rem; padding-inline-start: 1rem; float: inline-end; }',
      '.ok2 { inset: 0; margin: calc(1rem - 2px) 0 calc(1rem - 2px) 0; }',
    ].join('\n');
    assert.deepEqual(
      physical(css).map((d) => d.split(':')[0]),
      ['1', '2', '3', '4', '5', '6', '7', '8'],
    );
  });
});
