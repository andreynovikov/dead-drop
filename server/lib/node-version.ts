/**
 * The oldest Node.js the server runs on: the version CI tests, as `.nvmrc` and `engines` in
 * package.json say. The server uses no API newer than Node 22, but nothing tests it there.
 */
export const MIN_NODE_MAJOR = 24;

/** Why this Node can't run the server (`process.versions.node`), or null when it can. */
export function nodeVersionProblem(version: string): string | null {
  const major = /^(\d+)\.\d+\.\d+/.exec(version)?.[1];
  if (major !== undefined && Number(major) >= MIN_NODE_MAJOR) return null;
  return `Dead Drop needs Node.js ${MIN_NODE_MAJOR} or later; this is Node.js ${version}.`;
}
