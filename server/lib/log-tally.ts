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
  private readonly counts = new Map<string, number>();

  /** Lines read `{ event, [field]: label, count }`. */
  constructor(logger: Logger, event: string, field: string) {
    this.logger = logger;
    this.event = event;
    this.field = field;
  }

  add(label: string): void {
    this.counts.set(label, (this.counts.get(label) ?? 0) + 1);
  }

  /** Logs each label seen since the last flush, with how often; then starts counting afresh. */
  flush(): void {
    for (const [label, count] of this.counts) {
      this.logger.info(this.event, { [this.field]: label, count });
    }
    this.counts.clear();
  }
}
