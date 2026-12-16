import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { TAB_ICONS, type TabState, tabIcon } from '../../../web/src/ui/favicon.ts';

const ROOT = 'https://example.org/tools/drop/';
const url = (path: string): string => new URL(path, ROOT).href;

/** A stand-in for the page's `<link rel="icon">` that records every `href` written to it. */
function link(): { href: string; readonly writes: string[] } {
  const writes: string[] = [];
  let href = url('favicon.svg');
  return {
    get href() {
      return href;
    },
    set href(value: string) {
      writes.push(value);
      href = value;
    },
    writes,
  };
}

describe('tabIcon', () => {
  test("each state shows its own file under the app's root", () => {
    const icon = link();
    const show = tabIcon(icon, url);
    const states: TabState[] = ['open', 'transfer', 'open', 'closed', 'transfer'];
    for (const state of states) show(state);
    assert.deepEqual(icon.writes, [
      `${ROOT}favicon-open.svg`,
      `${ROOT}favicon-transfer.svg`,
      `${ROOT}favicon-open.svg`,
      `${ROOT}favicon.svg`,
      `${ROOT}favicon-transfer.svg`,
    ]);
  });

  test('closed is the plain logo, which the page links as it opens: three distinct files', () => {
    assert.equal(TAB_ICONS.closed, 'favicon.svg');
    assert.equal(new Set(Object.values(TAB_ICONS)).size, 3);
  });

  test('showing the state already shown touches nothing, so the browser asks for nothing', () => {
    const icon = link();
    const show = tabIcon(icon, url);
    show('closed'); // the state the page opens in
    assert.deepEqual(icon.writes, []);
    show('transfer');
    show('transfer');
    show('transfer');
    assert.deepEqual(icon.writes, [`${ROOT}favicon-transfer.svg`]);
  });

  test('a page without the link is left alone', () => {
    const show = tabIcon(null, url);
    assert.doesNotThrow(() => {
      show('open');
      show('transfer');
      show('closed');
    });
  });
});
