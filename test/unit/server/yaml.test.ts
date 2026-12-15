import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parseYaml, YamlError, type YamlMap, type YamlNode } from '../../../server/lib/yaml.ts';

/** The values alone: a scalar's text, a list's texts, a mapping's entries. */
type Plain = string | readonly string[] | { readonly [key: string]: Plain };

function plain(node: YamlNode): Plain {
  if (node.kind === 'scalar') return node.value;
  if (node.kind === 'list') return node.items.map((item) => item.value);
  return Object.fromEntries([...node.entries].map(([key, value]) => [key, plain(value)]));
}

const read = (text: string): Plain => plain(parseYaml(text));

function refuses(text: string, line: number, column: number, reason: RegExp): void {
  assert.throws(
    () => parseYaml(text),
    (err: unknown) => {
      assert.ok(err instanceof YamlError, String(err));
      assert.deepEqual([err.line, err.column], [line, column], err.message);
      assert.match(err.reason, reason);
      assert.equal(err.message, `line ${line}, column ${column}: ${err.reason}`);
      return true;
    },
  );
}

describe('parseYaml: what a settings file holds', () => {
  test('nested mappings, comments, blank lines and a leading ---', () => {
    const text = [
      '--- # the one document',
      '# a comment',
      'server:',
      '  port: 8080   # trailing comment',
      '',
      '  host: 0.0.0.0',
      '    # a comment indented anyhow',
      'limits:',
      '    max_file_bytes: 1GiB',
      'page:',
      '',
    ].join('\n');
    assert.deepEqual(read(text), {
      server: { port: '8080', host: '0.0.0.0' },
      limits: { max_file_bytes: '1GiB' },
      page: '',
    });
  });

  test('an empty file, or only comments, holds nothing', () => {
    for (const text of ['', '\n\n', '# nothing\n', '---\n', '\uFEFF# a BOM first\n']) {
      assert.deepEqual(read(text), {}, JSON.stringify(text));
    }
  });

  test('every value is text: YAML types and nulls stay the characters written', () => {
    const values = ['off', 'no', 'yes', 'true', 'null', '~', '010', '0x1F', '1e3', '.inf', '1_000'];
    const text = values.map((v, i) => `k${i}: ${v}`).join('\n');
    assert.deepEqual(read(text), Object.fromEntries(values.map((v, i) => [`k${i}`, v])));
  });

  test('a key with nothing after it holds the empty text', () => {
    assert.deepEqual(read('a:\nb:   # comment\nc: ""\nd: \'\''), { a: '', b: '', c: '', d: '' });
  });

  test('plain values keep inner spaces, colons, hashes and brackets', () => {
    assert.deepEqual(
      read(
        [
          'name: Müller & Partner  GmbH',
          'url: https://example.org/a#b',
          'v6: ::1/128',
          'tag: a#b',
          'odd: -5',
          'q: what?',
          'flow: a[1]{2},3',
        ].join('\n'),
      ),
      {
        name: 'Müller & Partner  GmbH',
        url: 'https://example.org/a#b',
        v6: '::1/128',
        tag: 'a#b',
        odd: '-5',
        q: 'what?',
        flow: 'a[1]{2},3',
      },
    );
  });

  test("quoted values: '' in single quotes, JSON's escapes in double quotes", () => {
    assert.deepEqual(
      read(
        [
          `a: 'O''Brien: #1'`,
          'b: "say \\"hi\\" \\\\ \\/ \\t|\\n|\\u00e9|\\ud83d\\ude00"  # comment',
          `c: " spaced "`,
          `d: 'off'`,
          `e: "tab\there"`,
        ].join('\n'),
      ),
      {
        a: "O'Brien: #1",
        b: 'say "hi" \\ / \t|\n|é|😀',
        c: ' spaced ',
        d: 'off',
        e: 'tab\there',
      },
    );
  });

  test('lists of scalars: in brackets, or one item per line, beside or below the key', () => {
    const text = [
      'flow: [1h, \' 1d \', "3d", ::1/128,]',
      'empty: []',
      'below:',
      '  - 10.0.0.1',
      '  -   "::1/128"  # comment',
      'beside:',
      '- a',
      '- b',
      'after: x',
    ].join('\n');
    assert.deepEqual(read(text), {
      flow: ['1h', ' 1d ', '3d', '::1/128'],
      empty: [],
      below: ['10.0.0.1', '::1/128'],
      beside: ['a', 'b'],
      after: 'x',
    });
  });

  test('CRLF line ends, a BOM, and tabs after a colon or before a comment', () => {
    assert.deepEqual(read('\uFEFFa:\t1\r\nb: 2\t# c\r\n\t# a comment\r\n'), { a: '1', b: '2' });
  });

  test('each node says its line: a value its key’s, a list item its own', () => {
    const root: YamlMap = parseYaml('\n# c\ns:\n  a: 1\n  l:\n    - x\n    - y\n');
    const s = root.entries.get('s');
    assert.equal(s?.kind, 'map');
    if (s?.kind !== 'map') return;
    assert.equal(s.line, 3);
    assert.equal(s.entries.get('a')?.line, 4);
    const list = s.entries.get('l');
    assert.equal(list?.kind === 'list' && list.line, 5);
    assert.deepEqual(list?.kind === 'list' && list.items.map((i) => i.line), [6, 7]);
  });
});

describe('parseYaml: what it refuses, and where', () => {
  test('anchors, aliases and tags', () => {
    refuses('a: &x 1', 1, 4, /anchor/);
    refuses('a: *x', 1, 4, /alias/);
    refuses('a: !!str 1', 1, 4, /tag/);
    refuses('a: !secret x', 1, 4, /tag/);
    refuses('&x a: 1', 1, 1, /anchor/);
    refuses('a: [1, *x]', 1, 8, /alias/);
    refuses('a:\n  - &x 1', 2, 5, /anchor/);
  });

  test('block scalars, flow mappings and other indicators a value may not start with', () => {
    refuses('a: |\n  x', 1, 4, /block scalar \(\|\)/);
    refuses('a: >-\n  x', 1, 4, /block scalar \(>\)/);
    refuses('a: {b: 1}', 1, 4, /mapping in braces/);
    refuses('a: [{b: 1}]', 1, 5, /mapping in braces/);
    refuses('a: @x', 1, 4, /quote it/);
    refuses('a: `x', 1, 4, /quote it/);
    refuses('a: %x', 1, 4, /quote it/);
    refuses('a: ,x', 1, 4, /quote it/);
    refuses('a: - x', 1, 4, /a list after its key/);
  });

  test('values over several lines', () => {
    refuses('a: x\n  y', 2, 3, /over several lines/);
    refuses('s:\n  a: x\n    y: 1', 3, 5, /over several lines/);
    refuses('a: "x\n  y"', 1, 4, /must end on its line/);
    refuses("a: 'x", 1, 4, /must end on its line/);
    refuses('a: [1,\n  2]', 1, 4, /must end on its line/);
    refuses('a: [1 # c', 1, 4, /must end on its line/);
    refuses('a:\n  - x\n    y', 3, 5, /over several lines/);
  });

  test('complex and merge keys, quoted and odd keys, and a colon without a space', () => {
    refuses('? a\n: b', 1, 1, /complex key/);
    refuses('<<: x', 1, 1, /merge key/);
    refuses('"a": 1', 1, 1, /quoted key/);
    refuses('a b: 1', 1, 1, /expected a setting/);
    refuses('a:b', 1, 1, /a colon with no space after it/);
    refuses('just text', 1, 1, /expected a setting/);
    refuses('a: b: c', 1, 5, /quote it/);
    refuses('a: ends:', 1, 8, /quote it/);
    refuses('a: [x: 1]', 1, 6, /holding ": "/);
  });

  test('a second document, a document end and directives', () => {
    refuses('a: 1\n---\nb: 2', 2, 1, /second document/);
    refuses('---\n---', 2, 1, /second document/);
    refuses('--- a: 1', 1, 1, /after ---/);
    refuses('a: 1\n...', 2, 1, /document end/);
    refuses('%YAML 1.2\n---\na: 1', 1, 1, /directive/);
  });

  test('duplicate keys, at any depth', () => {
    refuses('a: 1\nb: 2\na: 3', 3, 1, /"a" again: it is already set on line 1/);
    refuses('s:\n  a: 1\n  a: 2', 3, 3, /"a" again: it is already set on line 2/);
  });

  test('tabs in the indentation, and indentation that fits no level', () => {
    refuses('s:\n\ta: 1', 2, 1, /tab in the indentation/);
    refuses('s:\n  \ta: 1', 2, 3, /tab in the indentation/);
    refuses('s:\n    a: 1\n  b: 2', 3, 3, /matches no level above/);
    refuses('  a: 1\nb: 2', 2, 1, /matches no level above/);
  });

  test('lists hold scalars only, and stand where a value goes', () => {
    refuses('- a', 1, 1, /not a list/);
    refuses('a: 1\n- b', 2, 1, /list item \(-\) where a setting/);
    refuses('a:\n  - b: 1', 2, 5, /values, not settings/);
    refuses('a:\n  - - b', 2, 5, /list in a list/);
    refuses('a:\n  - [b]', 2, 5, /list in a list/);
    refuses('a: [1, [2]]', 1, 8, /list in a list/);
    refuses('a:\n  -', 2, 3, /empty list item/);
    refuses('a:\n  - # nothing', 2, 3, /empty list item/);
    refuses('a: [1,,2]', 1, 7, /empty item/);
    refuses('a: [,]', 1, 5, /empty item/);
    refuses('a:\n  - x\n  b: 1', 3, 3, /among a list's items/);
    refuses('a: [1 2] x', 1, 9, /only a comment/);
    refuses('a: ["x" y]', 1, 9, /expected "," or "]"/);
  });

  test('quoted values: escapes JSON lacks, half characters, and text after the quote', () => {
    refuses('a: "\\x41"', 1, 5, /escape JSON doesn't have \(\\x\)/);
    refuses('a: "\\0"', 1, 5, /escape JSON doesn't have/);
    refuses('a: "\\u12"', 1, 5, /escape JSON doesn't have \(\\u\)/);
    refuses('a: "\\ud800"', 1, 4, /half a character/);
    refuses('a: "x" y', 1, 7, /only a comment/);
    refuses("a: 'x'y", 1, 7, /only a comment/);
  });

  test('control characters, even in comments', () => {
    refuses('a: 1\u0007', 1, 5, /control character \(U\+0007\)/);
    refuses('a: x\ry', 1, 5, /U\+000D/);
    refuses('# \u0000', 1, 3, /U\+0000/);
    refuses('a: "\u0085"', 1, 5, /U\+0085/);
  });
});
