/**
 * Development loop: esbuild in watch mode + the server restarted on change.
 * Open http://127.0.0.1:8080 (localhost counts as a secure context, so WebCrypto works).
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');

const children: ChildProcess[] = [
  spawn(process.execPath, ['scripts/build-web.ts', '--watch'], { cwd: root, stdio: 'inherit' }),
  spawn(
    process.execPath,
    ['--watch-path=server', '--watch-path=shared', 'server/cli.ts', 'serve'],
    {
      cwd: root,
      stdio: 'inherit',
    },
  ),
];

const stop = (): void => {
  for (const child of children) child.kill('SIGTERM');
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
for (const child of children) {
  child.once('exit', (code) => {
    if (code !== 0 && code !== null) {
      stop();
      process.exitCode = code;
    }
  });
}
