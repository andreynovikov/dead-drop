/**
 * Refuses to run on a Node older than the server supports. `server/cli.ts` imports this module
 * first, so it runs before any other module's code, in the bundle (M10) and from source alike. Its
 * own syntax and that of the bundle must parse on old Node for the message to show.
 */
import { nodeVersionProblem } from './lib/node-version.ts';

const problem = nodeVersionProblem(process.versions.node);
if (problem !== null) {
  process.stderr.write(`${problem}\n`);
  process.exit(1);
}
