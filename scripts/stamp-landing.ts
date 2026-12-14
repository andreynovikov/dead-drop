/**
 * Writes the release's version into the demo's landing page (deploy/demo/site/index.html), beside
 * its title, with a link to the release's notes. npm runs it as the `version` hook of
 * `npm version`, after the bump and before the release commit, and stages the page, so the release
 * commit carries it (AGENTS.md, Releases). A prerelease leaves the page alone: it shows the latest
 * release, as GitHub's "latest" does.
 *
 *   node scripts/stamp-landing.ts      (reads the version from package.json)
 */
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const LANDING_PAGE = fileURLToPath(
  new URL('../deploy/demo/site/index.html', import.meta.url),
);

const RELEASES = 'https://github.com/andreynovikov/dead-drop/releases/tag/';
const STAMP = /<a class="brand-version" href="[^"]*"[^>]*>[^<]*<\/a>/g;

/** A release's version: `major.minor.patch`, without a prerelease or build part. */
export function isRelease(version: string): boolean {
  return /^\d+\.\d+\.\d+$/.test(version);
}

/** The page with `version` in its one version link. Throws if the page hasn't exactly one. */
export function stampLanding(html: string, version: string): string {
  if (!isRelease(version)) throw new Error(`not a release version: ${version}`);
  const found = html.match(STAMP)?.length ?? 0;
  if (found !== 1)
    throw new Error(`expected one <a class="brand-version"> in the page, found ${found}`);
  return html.replace(
    STAMP,
    `<a class="brand-version" href="${RELEASES}v${version}" dir="ltr">v${version}</a>`,
  );
}

/** The version the page shows, or null if it has no version link. */
export function landingVersion(html: string): string | null {
  return /<a class="brand-version" [^>]*>v([^<]*)<\/a>/.exec(html)?.[1] ?? null;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { version } = JSON.parse(
    await readFile(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { version: string };
  if (!isRelease(version)) {
    console.error(`stamp-landing: ${version} is a prerelease; the landing page keeps its version`);
  } else {
    const html = await readFile(LANDING_PAGE, 'utf8');
    const stamped = stampLanding(html, version);
    if (stamped !== html) await writeFile(LANDING_PAGE, stamped);
    console.error(`stamp-landing: the landing page shows v${version}`);
  }
}
