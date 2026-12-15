/**
 * The YAML a settings file is written in (M18): the subset it needs, read without a dependency.
 *
 * Read: one document (an optional `---` first), comments, block mappings indented with spaces,
 * plain scalars on one line, single- and double-quoted scalars (double quotes with JSON's escapes),
 * and sequences of scalars, in block (`- 1h`) or flow (`[1h, 1d]`) form. Everything else is a
 * YamlError naming its line and column: anchors and aliases, tags, block scalars, flow mappings, a
 * scalar over several lines, complex and merge keys, a second document, a duplicate key, a tab in
 * the indentation. Without aliases a small text can't grow into a large one in memory, and without
 * tags no value is anything but text: `off`, `010` and `~` stay those characters, for the reader
 * of each setting to judge.
 */

export interface YamlScalar {
  readonly kind: 'scalar';
  readonly value: string;
  /** The line it is on: its key's, for a mapping's value. */
  readonly line: number;
}

export interface YamlList {
  readonly kind: 'list';
  readonly items: readonly YamlScalar[];
  /** Its key's line. */
  readonly line: number;
}

export interface YamlMap {
  readonly kind: 'map';
  /** In the order they're written. */
  readonly entries: ReadonlyMap<string, YamlNode>;
  /** Its key's line (1 for the document). */
  readonly line: number;
}

export type YamlNode = YamlScalar | YamlList | YamlMap;

export class YamlError extends Error {
  override readonly name = 'YamlError';
  readonly line: number;
  readonly column: number;
  readonly reason: string;

  constructor(line: number, column: number, reason: string) {
    super(`line ${line}, column ${column}: ${reason}`);
    this.line = line;
    this.column = column;
    this.reason = reason;
  }
}

interface Line {
  readonly number: number;
  /** Spaces before the text. */
  readonly indent: number;
  /** The rest of the line, trailing spaces included. */
  readonly text: string;
}

/** A key: a plain word, which every setting's is. */
const KEY = /^([A-Za-z0-9_][A-Za-z0-9_-]*)( *):(?:[ \t]+|$)/;
/** Control characters but the tab, which YAML allows inside a line. */
const CONTROL = /[^\P{Cc}\t]/u;
const ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
};

/** Reads `text` (a BOM already stripped, or not) into its top-level mapping. */
export function parseYaml(text: string): YamlMap {
  const lines = contentLines(text);
  const first = lines[0];
  if (first === undefined) return { kind: 'map', entries: new Map(), line: 1 };
  if (isListItem(first)) {
    throw fail(first, first.indent, 'the file holds settings (key: value), not a list');
  }
  const reader = new Reader(lines);
  const root = reader.map(first.indent, 1);
  reader.end();
  return root;
}

/** The lines that hold something, checked for what may appear on any line. */
function contentLines(text: string): Line[] {
  const out: Line[] = [];
  const raw = (text.startsWith('﻿') ? text.slice(1) : text).split('\n');
  let started = false;
  raw.forEach((whole, index) => {
    const number = index + 1;
    const line = whole.endsWith('\r') ? whole.slice(0, -1) : whole;
    const control = CONTROL.exec(line);
    if (control) {
      const code = control[0].codePointAt(0)?.toString(16).padStart(4, '0').toUpperCase();
      throw new YamlError(number, control.index + 1, `a control character (U+${code})`);
    }
    // Only spaces and tabs: trimStart() would take a no-break space for indentation too.
    const indent = /^[ \t]*/.exec(line)?.[0].length ?? 0;
    const spaces = /^ */.exec(line)?.[0].length ?? 0;
    const body = line.slice(indent);
    if (body === '' || body.startsWith('#')) return;
    if (spaces < indent) throw new YamlError(number, spaces + 1, 'a tab in the indentation');
    if (indent === 0 && /^---(?:[ \t]|$)/.test(body)) {
      if (started) throw new YamlError(number, 1, 'a second document (---): the file holds one');
      if (!/^---[ \t]*(?:#.*)?$/.test(body)) {
        throw new YamlError(number, 1, 'something after ---: start the settings on the next line');
      }
      started = true;
      return;
    }
    if (indent === 0 && /^\.\.\.(?:[ \t]|$)/.test(body)) {
      throw new YamlError(number, 1, 'a document end (...): the file holds one document');
    }
    if (indent === 0 && body.startsWith('%')) {
      throw new YamlError(number, 1, 'a directive (%): none is read');
    }
    started = true;
    out.push({ number, indent, text: body });
  });
  return out;
}

function isListItem(line: Line): boolean {
  return line.text === '-' || /^-[ \t]/.test(line.text);
}

/** The error for `line`, at the 0-based `offset` into its text (indentation included). */
function fail(line: Line, offset: number, reason: string): YamlError {
  return new YamlError(line.number, offset + 1, reason);
}

class Reader {
  private readonly lines: readonly Line[];
  private index = 0;

  constructor(lines: readonly Line[]) {
    this.lines = lines;
  }

  private get current(): Line | undefined {
    return this.lines[this.index];
  }

  /** Every line has been read; one left over is indented less than the document. */
  end(): void {
    const line = this.current;
    if (line) throw fail(line, line.indent, 'the indentation matches no level above');
  }

  /** A block mapping whose keys start `indent` spaces in, from the current line. */
  map(indent: number, line: number): YamlMap {
    const entries = new Map<string, YamlNode>();
    const lineOf = new Map<string, number>();
    /** The previous entry's value was on its key's line, so nothing may be indented below it. */
    let inline = false;
    for (let at = this.current; at && at.indent >= indent; at = this.current) {
      if (at.indent > indent) {
        throw fail(
          at,
          at.indent,
          inline
            ? 'a value over several lines: keep it on one line'
            : 'the indentation matches no level above',
        );
      }
      if (isListItem(at)) {
        throw fail(at, indent, 'a list item (-) where a setting (key: value) belongs');
      }
      const { key, rest, column } = splitKey(at);
      const earlier = lineOf.get(key);
      if (earlier !== undefined) {
        throw fail(at, indent, `"${key}" again: it is already set on line ${earlier}`);
      }
      lineOf.set(key, at.number);
      this.index++;
      inline = rest !== '';
      entries.set(key, inline ? value(at, rest, column) : this.nested(at));
    }
    return { kind: 'map', entries, line };
  }

  /** What follows `key:` with nothing after it: a block below it, a list beside it, or ''. */
  private nested(key: Line): YamlNode {
    const next = this.current;
    if (next && next.indent > key.indent) {
      return isListItem(next)
        ? this.list(next.indent, key.number, false)
        : this.map(next.indent, key.number);
    }
    // A list may start at its key's indentation (`choices:` then `- 1h` below it).
    if (next && next.indent === key.indent && isListItem(next)) {
      return this.list(next.indent, key.number, true);
    }
    return { kind: 'scalar', value: '', line: key.number };
  }

  /**
   * A block sequence of scalars at `indent`. `beside` says it starts at its key's indentation,
   * where the key's mapping goes on after it.
   */
  private list(indent: number, line: number, beside: boolean): YamlList {
    const items: YamlScalar[] = [];
    let previous: Line | undefined;
    for (let at = this.current; at && at.indent >= indent; at = this.current) {
      if (at.indent > indent) {
        throw fail(
          at,
          at.indent,
          previous ? 'a value over several lines: keep it on one line' : 'unexpected indentation',
        );
      }
      if (!isListItem(at)) {
        if (beside) break;
        throw fail(at, indent, "a setting (key: value) among a list's items");
      }
      const rest = at.text.slice(1).replace(/^[ \t]+/, '');
      const column = at.indent + at.text.length - rest.length;
      if (rest === '' || rest.startsWith('#')) throw fail(at, indent, 'an empty list item');
      if (rest === '-' || /^-[ \t]/.test(rest)) throw fail(at, column, 'a list in a list');
      if (KEY.test(rest)) {
        throw fail(at, column, 'a list holds values, not settings (key: value)');
      }
      const item = value(at, rest, column);
      if (item.kind !== 'scalar') throw fail(at, column, 'a list in a list');
      items.push(item);
      previous = at;
      this.index++;
    }
    return { kind: 'list', items, line };
  }
}

/** `key:` and what follows it, comments dropped; `column` is where the rest starts (0-based). */
function splitKey(line: Line): { key: string; rest: string; column: number } {
  const { text, indent } = line;
  const match = KEY.exec(text);
  if (!match) {
    const special = indicator(text);
    if (special) throw fail(line, indent, special);
    if (text.startsWith('<<')) throw fail(line, indent, 'a merge key (<<): none is read');
    if (/^["']/.test(text)) throw fail(line, indent, 'a quoted key: write the key plainly');
    if (/^[A-Za-z0-9_][A-Za-z0-9_-]*:\S/.test(text)) {
      throw fail(line, indent, 'a colon with no space after it: write key: value');
    }
    throw fail(line, indent, 'expected a setting, key: value (a key is letters, digits, _ and -)');
  }
  const [whole, key = ''] = match;
  const after = text.slice(whole.length);
  const rest = after.startsWith('#') ? '' : after;
  return { key, rest, column: indent + whole.length };
}

/** Why text starting with a YAML indicator isn't read, or undefined if it doesn't start with one. */
function indicator(text: string): string | undefined {
  const first = text[0];
  const spaced = text.length === 1 || /^.[ \t]/.test(text);
  switch (first) {
    case '&':
      return 'an anchor (&): none is read';
    case '*':
      return 'an alias (*): none is read';
    case '!':
      return 'a tag (!): none is read, and every value is text';
    case '|':
    case '>':
      return `a block scalar (${first}): keep the value on one line, quoted if need be`;
    case '{':
      return 'a mapping in braces ({}): write one setting per line';
    case '@':
    case '`':
      return `a value starting with ${first}: quote it`;
    case '%':
    case ',':
    case ']':
    case '}':
      return `a value starting with "${first}": quote it`;
    case '?':
      return spaced ? 'a complex key (?): none is read' : undefined;
    case ':':
      return spaced ? 'a value starting with ": ": quote it' : undefined;
    case '-':
      return spaced ? 'a list after its key: start it on the next line' : undefined;
    default:
      return undefined;
  }
}

/** The value written after a key or a list's dash, at `column` (0-based) of `line`. */
function value(line: Line, rest: string, column: number): YamlScalar | YamlList {
  const special = indicator(rest);
  if (special) throw fail(line, column, special);
  const at = (offset: number) => column + offset;
  if (rest.startsWith('[')) return flowList(line, rest, column);
  if (rest.startsWith('"') || rest.startsWith("'")) {
    const { text, end } = quoted(line, rest, 0, column);
    tail(line, rest, end, column);
    return { kind: 'scalar', value: text, line: line.number };
  }
  const comment = /[ \t]#/.exec(rest);
  const plain = (comment ? rest.slice(0, comment.index) : rest).trimEnd();
  const colon = /:(?:[ \t]|$)/.exec(plain);
  if (colon) throw fail(line, at(colon.index), 'a value holding ": " or ending in ":": quote it');
  return { kind: 'scalar', value: plain, line: line.number };
}

/** A quoted scalar starting at `start` in `rest`; `end` is the offset after its closing quote. */
function quoted(
  line: Line,
  rest: string,
  start: number,
  column: number,
): { text: string; end: number } {
  const quote = rest[start];
  let text = '';
  for (let i = start + 1; i < rest.length; i++) {
    const c = rest[i] ?? '';
    if (quote === "'") {
      if (c !== "'") {
        text += c;
      } else if (rest[i + 1] === "'") {
        text += "'";
        i++;
      } else {
        return { text, end: i + 1 };
      }
      continue;
    }
    if (c === '"') {
      if (!text.isWellFormed()) {
        throw fail(line, column + start, 'a \\u escape that leaves half a character');
      }
      return { text, end: i + 1 };
    }
    if (c !== '\\') {
      text += c;
      continue;
    }
    const e = rest[i + 1] ?? '';
    const simple = ESCAPES[e];
    if (simple !== undefined) {
      text += simple;
      i++;
    } else if (e === 'u' && /^[0-9A-Fa-f]{4}$/.test(rest.slice(i + 2, i + 6))) {
      text += String.fromCharCode(Number.parseInt(rest.slice(i + 2, i + 6), 16));
      i += 5;
    } else {
      throw fail(line, column + i, `an escape JSON doesn't have (\\${e})`);
    }
  }
  throw fail(line, column + start, 'a quoted value must end on its line');
}

/** After a quoted value or a list in brackets: nothing, or a comment. */
function tail(line: Line, rest: string, end: number, column: number): void {
  const after = rest.slice(end);
  if (after.trim() === '' || /^[ \t]+#/.test(after)) return;
  throw fail(line, column + end, 'only a comment may follow a value here');
}

/** `[a, 'b', "c"]` on one line: a sequence of scalars. */
function flowList(line: Line, rest: string, column: number): YamlList {
  const items: YamlScalar[] = [];
  let i = 1;
  const skip = () => {
    while (rest[i] === ' ' || rest[i] === '\t') i++;
  };
  for (;;) {
    skip();
    if (i >= rest.length || rest[i] === '#') {
      throw fail(line, column, 'a list in brackets must end on its line');
    }
    if (rest[i] === ']') break;
    const c = rest[i] ?? '';
    if (c === ',') throw fail(line, column + i, 'an empty item in a list');
    if (c === '[') throw fail(line, column + i, 'a list in a list');
    if (c === '"' || c === "'") {
      const { text, end } = quoted(line, rest, i, column);
      items.push({ kind: 'scalar', value: text, line: line.number });
      i = end;
    } else {
      const special = indicator(rest.slice(i));
      if (special) throw fail(line, column + i, special);
      const match = /^[^,[\]{}]*/.exec(rest.slice(i))?.[0] ?? '';
      const comment = /[ \t]#/.exec(match);
      if (comment) throw fail(line, column, 'a list in brackets must end on its line');
      const colon = /:(?:[ \t]|$)/.exec(match);
      if (colon) throw fail(line, column + i + colon.index, 'an item holding ": ": quote it');
      const next = rest[i + match.length];
      if (next === '{' || next === '[') {
        throw fail(line, column + i + match.length, `a value holding "${next}": quote it`);
      }
      items.push({ kind: 'scalar', value: match.trim(), line: line.number });
      i += match.length;
    }
    skip();
    if (rest[i] === ',') {
      i++;
      continue;
    }
    if (rest[i] === ']') break;
    if (i >= rest.length) throw fail(line, column, 'a list in brackets must end on its line');
    throw fail(line, column + i, 'expected "," or "]" after an item');
  }
  tail(line, rest, i + 1, column);
  return { kind: 'list', items, line: line.number };
}
