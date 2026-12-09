/**
 * The server's version, from package.json. Imported rather than read at runtime, so the single
 * file (M10) carries it with no package.json beside it.
 */
import pkg from '../../package.json' with { type: 'json' };

export const VERSION: string = pkg.version;
