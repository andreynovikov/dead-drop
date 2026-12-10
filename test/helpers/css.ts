/**
 * Whether a stylesheet mirrors for right to left by itself: the declarations that name a physical
 * side. Checks the app's (web/styles.css) and the landing page's (deploy/demo/site/styles.css).
 */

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
export function physical(css: string): string[] {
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
