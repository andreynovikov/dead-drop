/**
 * Static checks for the layering rules in AGENTS.md:
 * business logic (web/src/core, server/domain, shared) must not reach into UI, HTTP or the DOM.
 */
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

export interface BoundaryRule {
  readonly name: string;
  /** Directory relative to the project root. */
  readonly dir: string;
  readonly forbiddenImports: readonly RegExp[];
  readonly forbiddenCode: readonly RegExp[];
}

export interface Violation {
  readonly rule: string;
  readonly file: string;
  readonly line: number;
  readonly match: string;
}

const DOM_GLOBALS: readonly RegExp[] = [
  /\bdocument\s*\./,
  /\bwindow\s*\./,
  /\bHTML[A-Za-z]*Element\b/,
  /\blocalStorage\b/,
  /\bsessionStorage\b/,
  /\bcustomElements\b/,
];

export const RULES: readonly BoundaryRule[] = [
  {
    name: 'shared stays platform-neutral',
    dir: 'shared',
    forbiddenImports: [/^node:/, /\/server\//, /\/web\//],
    forbiddenCode: DOM_GLOBALS,
  },
  {
    name: 'web core has no DOM, UI, Node or server imports',
    dir: 'web/src/core',
    forbiddenImports: [/^node:/, /\/ui\//, /\/server\//, /^\.\.\/ui\b/],
    forbiddenCode: DOM_GLOBALS,
  },
  {
    name: 'server domain has no HTTP or web imports',
    dir: 'server/domain',
    forbiddenImports: [/^node:https?$/, /\/http\//, /^\.\.\/http\b/, /\/web\//],
    forbiddenCode: [/\bIncomingMessage\b/, /\bServerResponse\b/],
  },
  {
    name: 'server never imports browser code',
    dir: 'server',
    forbiddenImports: [/\/web\//],
    forbiddenCode: [],
  },
  {
    // The cover's script names nothing of the project (M13): of the app's UI it may use only the
    // DOM helper and the worker solver, which name nothing; the build checks the result.
    name: 'the cover page imports none of the app’s UI',
    dir: 'web/src/cover',
    forbiddenImports: [/\/server\//, /\/ui\/(?!dom\.ts$|worker-solver\.ts$)/],
    forbiddenCode: [],
  },
  {
    name: 'UI never imports server code',
    dir: 'web/src/ui',
    forbiddenImports: [/\/server\//],
    forbiddenCode: [],
  },
];

/** Replaces comments with spaces (keeping newlines) so they can't trigger false positives. */
export function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m) => m.replace(/[^\n]/g, ' '));
}

const IMPORT_RE = /\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(?\s*['"]([^'"]+)['"]/g;

export function findViolations(rule: BoundaryRule, file: string, source: string): Violation[] {
  const code = stripComments(source);
  const lineOf = (index: number): number => code.slice(0, index).split('\n').length;
  const violations: Violation[] = [];
  for (const m of code.matchAll(IMPORT_RE)) {
    const specifier = m[1] ?? m[2] ?? '';
    if (rule.forbiddenImports.some((re) => re.test(specifier))) {
      violations.push({ rule: rule.name, file, line: lineOf(m.index), match: specifier });
    }
  }
  for (const re of rule.forbiddenCode) {
    for (const m of code.matchAll(new RegExp(re.source, 'g'))) {
      violations.push({ rule: rule.name, file, line: lineOf(m.index), match: m[0] });
    }
  }
  return violations;
}

export async function listTsFiles(dir: string): Promise<string[]> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return []; // a layer that doesn't exist yet has nothing to violate
  }
  const nested = await Promise.all(
    entries.map((e) => {
      const full = join(e.parentPath, e.name);
      if (e.isDirectory()) return listTsFiles(full);
      return Promise.resolve(e.isFile() && e.name.endsWith('.ts') ? [full] : []);
    }),
  );
  return nested.flat();
}

export async function checkProject(root: string): Promise<Violation[]> {
  const all: Violation[] = [];
  for (const rule of RULES) {
    for (const file of await listTsFiles(join(root, rule.dir))) {
      all.push(...findViolations(rule, relative(root, file), await readFile(file, 'utf8')));
    }
  }
  return all;
}
