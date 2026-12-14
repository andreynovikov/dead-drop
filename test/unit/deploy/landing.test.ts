/**
 * The landing page (deploy/demo/site/) in the app's five languages. English is the page's own text;
 * landing.js holds the others. Each language translates every text the page marks (data-t,
 * data-t-label) and every string of the script, and nothing else; a text fills the same inline
 * elements ([[…]]) as the page; the script picks the language as the app does, early enough that
 * no English shows first; and the stylesheet mirrors for Arabic. Beside its title the page shows
 * the latest release, which scripts/stamp-landing.ts writes in each release commit.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, test } from 'node:test';
import { createContext, Script } from 'node:vm';
import packageJson from '../../../package.json' with { type: 'json' };
import { isRelease, landingVersion, stampLanding } from '../../../scripts/stamp-landing.ts';
import { LOCALES, type Locale, pickLocale } from '../../../web/src/core/locale.ts';
import { physical } from '../../helpers/css.ts';

const read = (name: string) =>
  readFile(new URL(`../../../deploy/demo/site/${name}`, import.meta.url), 'utf8');

const HTML = await read('index.html');
const CSS = await read('styles.css');

type Strings = Readonly<Record<string, string>>;
interface Landing {
  readonly TEXT: Readonly<Record<string, Strings>>;
  readonly pickLocale: (languages: readonly unknown[]) => string;
}

/** The script's texts and language picker, run without a page (it starts only in one). */
const LANDING = new Script(`${await read('landing.js')}\n;({ TEXT, pickLocale });`).runInContext(
  createContext({}),
) as Landing;

/** Markup to the form of a translation: each inline element's text as [[…]], spaces collapsed. */
const asText = (inner: string) =>
  inner
    .replace(/<(\w+)\b[^>]*>([\s\S]*?)<\/\1>/g, '[[$2]]')
    .replace(/\s+/g, ' ')
    .trim();

/** Each element with data-t: its key, its English text, and how many child elements it has. */
const MARKED = [...HTML.matchAll(/<(\w+)\b[^>]*\sdata-t="([^"]+)"[^>]*>([\s\S]*?)<\/\1>/g)].map(
  ([, , key = '', inner = '']) => ({
    key,
    english: asText(inner),
    slots: inner.match(/<\w/g)?.length ?? 0,
  }),
);
const LABELS = [...HTML.matchAll(/\sdata-t-label="([^"]+)"/g)].map(([, key = '']) => key);
const SCRIPT_KEYS = Object.keys(LANDING.TEXT.en ?? {});

/** Texts that are rightly the same as the English: sizes in KB, and "Demo". */
const SAME_AS_ENGLISH: Readonly<Partial<Record<Locale, readonly string[]>>> = {
  es: ['mockSize1', 'mockSize2', 'mockSize3', 'footerDemo'],
  'zh-Hans': ['mockSize1', 'mockSize2', 'mockSize3'],
};

const slotsIn = (text: string) => text.match(/\[\[/g)?.length ?? 0;

test('the page marks its texts, and each key always fills the same elements', () => {
  assert.ok(MARKED.length > 50, `only ${MARKED.length} marked elements found`);
  for (const { key, slots, english } of MARKED) {
    for (const other of MARKED.filter((m) => m.key === key)) {
      assert.equal(other.slots, slots, `${key} is used with different inline elements`);
    }
    assert.equal(slotsIn(english), slots, `${key}: an inline element holds markup of its own`);
  }
});

test('the script speaks exactly the app’s languages', () => {
  assert.deepEqual(Object.keys(LANDING.TEXT).sort(), [...LOCALES].sort());
  assert.ok(SCRIPT_KEYS.length > 0);
});

for (const locale of LOCALES.filter((l) => l !== 'en')) {
  describe(`landing page: ${locale}`, () => {
    const strings = LANDING.TEXT[locale] ?? {};

    test('a text for every marked element and every script string, and no other', () => {
      const wanted = new Set([...MARKED.map((m) => m.key), ...LABELS, ...SCRIPT_KEYS]);
      assert.deepEqual(Object.keys(strings).sort(), [...wanted].sort());
    });

    test('each text fills as many inline elements as the page has', () => {
      for (const { key, slots } of MARKED) {
        const text = strings[key] ?? '';
        assert.equal(slotsIn(text), slots, `${key}: ${text}`);
        assert.equal(text.match(/\]\]/g)?.length ?? 0, slots, `${key}: ${text}`);
      }
      for (const key of [...LABELS, ...SCRIPT_KEYS]) {
        assert.equal(slotsIn(strings[key] ?? ''), 0, key);
      }
    });

    test('no text is empty, padded or holds markup', () => {
      for (const [key, text] of Object.entries(strings)) {
        assert.ok(text.length > 0 && text.trim() === text, `${key} is empty or padded`);
        assert.doesNotMatch(text, /[<>]/, key);
      }
    });

    test('nothing is left in English', () => {
      const english = new Map([
        ...MARKED.map((m): [string, string] => [m.key, m.english]),
        ...Object.entries(LANDING.TEXT.en ?? {}),
      ]);
      for (const [key, text] of english) {
        if (SAME_AS_ENGLISH[locale]?.includes(key)) assert.equal(strings[key], text, key);
        else assert.notEqual(strings[key], text, `${key} is still English`);
      }
    });
  });
}

describe('landing page: language and direction', () => {
  test('the script picks a language as the app does', () => {
    const lists: unknown[][] = [
      [],
      ['es-MX'],
      ['ar-EG'],
      ['RU-ru'],
      ['en-GB', 'ru'],
      ['fr', 'de-DE', 'ru', 'es'],
      ['zh'],
      ['zh-CN'],
      ['zh-SG'],
      ['zh-Hans-HK'],
      ['zh-TW'],
      ['zh-HK', 'ar'],
      ['zh-Hant-CN'],
      ['*', '', 'en_US', 'x', 'es'],
      [42, null, 'ar'],
      ['ja', 'ko'],
    ];
    for (const languages of lists) {
      assert.equal(LANDING.pickLocale(languages), pickLocale(languages), JSON.stringify(languages));
    }
  });

  test('the script runs in <head> before the page is drawn, which stays hidden meanwhile', () => {
    const head = HTML.slice(0, HTML.indexOf('</head>'));
    assert.match(head, /<script src="landing\.js"><\/script>/);
    assert.doesNotMatch(HTML, /<script[^>]*\b(type="module"|defer|async)\b/);
    assert.match(CSS, /html\[data-i18n="pending"\] body \{\s*visibility: hidden;\s*\}/);
  });

  test('the stylesheet has no physical direction but the drawn check mark', () => {
    const found = physical(CSS).filter(
      (d) => !d.endsWith('border-right: 2px solid var(--success)'),
    );
    assert.deepEqual(found, []);
  });

  test('code, addresses and file names stay left to right on the Arabic page', () => {
    for (const element of ['url', 'mock-code', 'mock-name', 'vault-body', 'terminal-body']) {
      const tags = [...HTML.matchAll(new RegExp(`<\\w+ class="${element}"[^>]*>`, 'g'))];
      assert.ok(tags.length > 0, element);
      for (const [tag] of tags) assert.match(tag, /\sdir="ltr"/, tag);
    }
  });
});

describe('the release beside the title', () => {
  test('is package.json’s version, unless that is a prerelease', () => {
    const shown = landingVersion(HTML);
    assert.ok(shown !== null && isRelease(shown), `the page shows ${shown}`);
    if (isRelease(packageJson.version)) assert.equal(shown, packageJson.version);
    assert.match(HTML, new RegExp(`releases/tag/v${shown?.replaceAll('.', '\\.')}"`));
  });

  test('stampLanding writes a release into the one version link, and nothing else', () => {
    const stamped = stampLanding(HTML, '12.3.45');
    assert.equal(landingVersion(stamped), '12.3.45');
    assert.match(stamped, /releases\/tag\/v12\.3\.45" dir="ltr">v12\.3\.45<\/a>/);
    const at = HTML.indexOf('<a class="brand-version"');
    assert.equal(stamped.slice(0, at), HTML.slice(0, at));
    assert.equal(stampLanding(stamped, '12.3.45'), stamped);
    assert.equal(stampLanding(stamped, landingVersion(HTML) ?? ''), HTML);
  });

  test('stampLanding refuses a prerelease, and a page without exactly one version link', () => {
    assert.throws(() => stampLanding(HTML, '1.2.0-rc.1'), /not a release version/);
    assert.throws(() => stampLanding('<p>no link</p>', '1.2.0'), /found 0/);
    const link = /<a class="brand-version"[^>]*>[^<]*<\/a>/.exec(HTML)?.[0] ?? '';
    assert.throws(() => stampLanding(`${HTML}${link}`, '1.2.0'), /found 2/);
  });
});
