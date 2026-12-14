/** app.js's export that the cover page calls (M13): the app takes over `root` and the page. */
import type { CoverEntry, CoverOptions } from './handoff.ts';

export type StartCovered = (
  root: HTMLElement,
  entry: CoverEntry,
  options: CoverOptions,
) => Promise<void>;
