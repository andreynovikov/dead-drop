/**
 * JSON-lines logger.
 * PRIVACY RULE: never pass IP addresses, lookup IDs, drop keys, tickets, upload keys or
 * file names as fields. Log events, sizes and error codes only.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogFields = Readonly<Record<string, string | number | boolean | null>>;

export interface Logger {
  debug(event: string, fields?: LogFields): void;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
}

const RANK: Readonly<Record<LogLevel, number>> = { debug: 10, info: 20, warn: 30, error: 40 };

export function createLogger(
  write: (line: string) => void = (line) => process.stdout.write(line),
  minLevel: LogLevel = 'info',
  now: () => Date = () => new Date(),
): Logger {
  const log = (level: LogLevel, event: string, fields?: LogFields): void => {
    if (RANK[level] < RANK[minLevel]) return;
    write(`${JSON.stringify({ t: now().toISOString(), level, event, ...fields })}\n`);
  };
  return {
    debug: (event, fields) => log('debug', event, fields),
    info: (event, fields) => log('info', event, fields),
    warn: (event, fields) => log('warn', event, fields),
    error: (event, fields) => log('error', event, fields),
  };
}

/**
 * What to print when the process dies of an error: its stack, which starts with its message, with
 * every path under drops/ (DROPS_DIR) cut short. Node's fs errors carry their path in the message,
 * and a drop folder is named by its drop key (review L11).
 */
export function fatalText(err: unknown): string {
  const text = err instanceof Error ? (err.stack ?? `${err.name}: ${err.message}`) : String(err);
  return text.replace(/\bdrops[\\/][^\s'"`]*/g, 'drops/…');
}

/** A loggable identifier for an error: its errno code or class name, never its message. */
export function errorCode(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string') {
    return err.code;
  }
  return err instanceof Error ? err.name : 'unknown';
}
