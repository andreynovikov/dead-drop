/** The app's proof-of-work solver: web/src/workers/pow.ts, built to pow-worker.js. */
import type { PowSolver } from '../core/pow.ts';
import { appUrl } from './base.ts';
import { workerSolver } from './worker-solver.ts';

export const solvePowInWorker: PowSolver = workerSolver(appUrl('pow-worker.js'));
