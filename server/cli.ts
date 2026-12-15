#!/usr/bin/env node
// First: on a Node too old to run the rest, say so and stop (M10).
import './require-node.ts';
import { ConfigError, loadSettings } from './config.ts';
import { InstanceError } from './domain/instance.ts';
import { createServices } from './domain/services.ts';
import { startServer } from './http/server.ts';
import { runKeysCommand } from './keys-cli.ts';
import { systemClock } from './lib/clock.ts';
import { createLogger, fatalText } from './lib/logger.ts';
import { VERSION } from './lib/version.ts';

const USAGE = `Usage: dead-drop <command>

Commands:
  serve                 Start the HTTP server (settings: DD_* environment variables,
                        or a YAML file named by DD_CONFIG, which the variables override)
  keys add|list|revoke  Manage upload keys (see: dead-drop keys help)
  help                  Show this message
`;

async function serve(): Promise<number> {
  const { config, file } = loadSettings();
  const logger = createLogger(undefined, config.logLevel);
  if (file) {
    // The names of the variables only: a value could be anything (M18).
    logger.info('config.loaded', { file: file.path, overridden: file.overridden.join(', ') });
  }
  const services = await createServices({ config, logger, clock: systemClock, version: VERSION });
  const running = await startServer(services);
  logger.info('server.started', { url: running.appUrl, version: VERSION });

  let stopping = false;
  const stop = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    logger.info('server.stopping', { signal });
    running
      .close()
      .then(() => services.close())
      .then(
        () => logger.info('server.stopped'),
        () => process.exit(1),
      );
  };
  // A repeated SIGTERM (a supervisor, or a whole process group signalled) doesn't cut the stop
  // short; a second Ctrl-C does (SIGINT's default action, once this listener is gone).
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.once('SIGINT', () => stop('SIGINT'));
  return 0;
}

async function main(argv: readonly string[]): Promise<number> {
  const [command = 'serve'] = argv;
  switch (command) {
    case 'serve':
      return serve();
    case 'keys':
      return runKeysCommand(argv.slice(1), {
        env: process.env,
        stdout: (text) => process.stdout.write(text),
        stderr: (text) => process.stderr.write(text),
        now: Date.now,
        stdoutIsTerminal: process.stdout.isTTY === true,
      });
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(USAGE);
      return 0;
    default:
      process.stderr.write(`Unknown command "${command}"\n\n${USAGE}`);
      return 2;
  }
}

// Node's own report of an uncaught error would print the error's path in full (review L11).
process.on('uncaughtException', (err) => {
  process.stderr.write(`Fatal: ${fatalText(err)}\n`);
  process.exit(1);
});

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    if (err instanceof ConfigError) {
      process.stderr.write(`Configuration error: ${err.message}\n`);
    } else if (err instanceof InstanceError) {
      process.stderr.write(`Refusing to start: ${err.message}\n`);
    } else {
      process.stderr.write(`Fatal: ${fatalText(err)}\n`);
    }
    process.exitCode = 1;
  },
);
