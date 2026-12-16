/**
 * The tab's icon shows the drop's state (M19), so a tab still moving files, or a drop left open,
 * can be told from the others without opening each. The icons are static files beside
 * `favicon.svg`: the page's CSP (`img-src 'self'`) refuses an icon drawn as a `data:` or `blob:`
 * URL. Cover mode never calls this: its tab keeps the cover's icon.
 */
import { appUrl } from './base.ts';

/**
 * `closed`: the unlock view, no drop open. `open`: the drop view with nothing moving. `transfer`:
 * an upload or a download in progress, paused ones too.
 */
export type TabState = 'closed' | 'open' | 'transfer';

/** Each state's icon, under the app's root. Closed is the plain logo, which `index.html` links. */
export const TAB_ICONS: Readonly<Record<TabState, string>> = {
  closed: 'favicon.svg',
  open: 'favicon-open.svg',
  transfer: 'favicon-transfer.svg',
};

/** What a state is shown on: the page's `<link rel="icon">`. */
export interface IconLink {
  href: string;
}

/**
 * Returns a function that shows a state on `link` (nothing, without one). The page opens showing
 * `closed`; showing the state already shown changes nothing, so the browser asks for nothing.
 */
export function tabIcon(
  link: IconLink | null,
  url: (path: string) => string = appUrl,
): (state: TabState) => void {
  let shown: TabState = 'closed';
  return (state) => {
    if (!link || state === shown) return;
    shown = state;
    link.href = url(TAB_ICONS[state]);
  };
}
