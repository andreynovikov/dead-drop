/**
 * web/styles.css lays out with logical properties only, so the Arabic page (dir="rtl") mirrors by
 * itself (M11): no left or right anywhere, and no shorthand that sets the two sides differently.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, test } from 'node:test';

const CSS = readFileSync(resolve(import.meta.dirname, '../../../web/styles.css'), 'utf8');

interface Declaration {
  readonly line: number;
  readonly property: string;
  readonly value: string;
}

/** Declarations outside comments, with their line numbers. */
function declarations(css: string): Declaration[] {
  const code = css.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '));
  const out: Declaration[] = [];
  for (const m of code.matchAll(/([a-z-]+)\s*:\s*([^;{}]+);/g)) {
    out.push({
      line: code.slice(0, m.index).split('\n').length,
      property: m[1] ?? '',
      value: (m[2] ?? '').trim().replace(/\s+/g, ' '),
    });
  }
  return out;
}

/** Physical direction: the words left and right, in a property name or a value. */
const PHYSICAL = /\b(left|right)\b/;

/** Shorthands whose 2nd and 4th values are the right and left sides. */
const FOUR_SIDED = new Set([
  'margin',
  'padding',
  'inset',
  'border-width',
  'border-style',
  'border-color',
  'scroll-margin',
  'scroll-padding',
]);

/** Splits a value on spaces outside parentheses (`calc(1rem - 2px)` stays one value). */
function values(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of value) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ' ' && depth === 0) {
      out.push(current);
      current = '';
    } else current += ch;
  }
  out.push(current);
  return out.filter((v) => v !== '');
}

/** Declarations that would not mirror on an Arabic page. */
function physical(css: string): string[] {
  const found: string[] = [];
  for (const d of declarations(css)) {
    const text = `${d.line}: ${d.property}: ${d.value}`;
    if (PHYSICAL.test(d.property) || PHYSICAL.test(d.value)) found.push(text);
    else if (FOUR_SIDED.has(d.property)) {
      const v = values(d.value);
      if (v.length === 4 && v[1] !== v[3]) found.push(text);
    } else if (d.property === 'border-radius' && values(d.value.split('/')[0] ?? '').length > 1) {
      found.push(text); // corners by position: top-left top-right…
    }
  }
  return found;
}

/** Where physical is right: the spinner's gap turns, so its side doesn't matter. */
const ALLOWED = ['border-right-color: transparent'];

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
