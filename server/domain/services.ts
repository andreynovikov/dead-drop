/** Wires the domain services together. Everything the HTTP layer needs hangs off `Services`. */
import type { Config } from '../config.ts';
import type { Clock } from '../lib/clock.ts';
import type { Logger } from '../lib/logger.ts';
import { type Instance, loadOrCreateInstance } from './instance.ts';
import { PowService } from './pow.ts';
import { RateLimiter } from './rate-limit.ts';
import { ServerSecrets } from './secrets.ts';
import { Store } from './store.ts';
import { TicketService } from './tickets.ts';

/** Challenges are cheap to hand out but each lets a client attempt one session. */
const POW_ISSUES_PER_SESSION = 4;

export interface Services {
  readonly config: Config;
  readonly logger: Logger;
  readonly clock: Clock;
  readonly version: string;
  readonly instance: Instance;
  readonly secrets: ServerSecrets;
  readonly store: Store;
  readonly pow: PowService;
  readonly tickets: TicketService;
  readonly limiters: {
    readonly session: RateLimiter;
    readonly pow: RateLimiter;
  };
}

export interface ServiceOptions {
  readonly config: Config;
  readonly logger: Logger;
  readonly clock: Clock;
  readonly version: string;
}

export async function createServices(options: ServiceOptions): Promise<Services> {
  const { config, logger, clock } = options;
  const instance = await loadOrCreateInstance(config.dataDir, {
    kdfIterations: config.kdfIterations,
    clock,
    logger,
  });
  const secrets = new ServerSecrets(instance.serverSecret);
  const { store } = await Store.open(config.dataDir, {
    clock,
    logger,
    burnGraceMs: config.burnGraceMs,
  });
  return {
    ...options,
    instance,
    secrets,
    store,
    pow: new PowService(secrets.powKey, config.powDifficulty, clock),
    tickets: new TicketService(secrets.ticketKey, config.ticketTtlMs, clock),
    limiters: {
      session: new RateLimiter(config.rates.sessionsPerIpHour, clock),
      pow: new RateLimiter(config.rates.sessionsPerIpHour * POW_ISSUES_PER_SESSION, clock),
    },
  };
}
