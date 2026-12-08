/**
 * Counts an event per label and logs the counts on `flush()`: one line per label and interval
 * instead of one per occurrence, so a client that keeps getting refused can't flood the log (and
 * push real errors out of a size-capped one). Labels come from code, such as rate-limit bucket
 * names, never from a request.
 */
import type { Logger } from './logger.ts';

export class LogTally {
  private readonly logger: Logger;
  private readonly event: string;
  private readonly field: string;
  private readonly levelOf: (label: string) => 'info' | 'warn';
  private readonly counts = new Map<string, number>();

  /** Lines read `{ event, [field]: label, count }`, at the level `levelOf` gives (info by default). */
  constructor(
    logger: Logger,
    event: string,
    field: string,
    levelOf: (label: string) => 'info' | 'warn' = () => 'info',
  ) {
    this.logger = logger;
    this.event = event;
    this.field = field;
    this.levelOf = levelOf;
  }

  add(label: string): void {
    this.counts.set(label, (this.counts.get(label) ?? 0) + 1);
  }

  /** Logs each label seen since the last flush, with how often; then starts counting afresh. */
  flush(): void {
    for (const [label, count] of this.counts) {
      this.logger[this.levelOf(label)](this.event, { [this.field]: label, count });
    }
    this.counts.clear();
  }
}
