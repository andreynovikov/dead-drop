/**
 * What the cover page (M13) hands the app once a picture of ours has let it in. The cover reads
 * the picture, opens the drop's session or checks the key, and loads the app only when the reply
 * set the cover cookie (app.js answers to nothing else). Types only, shared by both sides, and
 * no DOM types, so the integration tests can drive open.ts in Node (start.ts has the one that is).
 */
import type { KeyCheckResponse, PublicConfig, SessionResponse } from '../../../shared/contract.ts';
import type { PasswordKeys } from '../core/crypto.ts';
import type { PowSolver } from '../core/pow.ts';

export type CoverEntry =
  /** A drop picture of a drop with files: its keys and its open session. */
  | {
      readonly kind: 'drop';
      readonly config: PublicConfig;
      readonly keys: PasswordKeys;
      readonly session: SessionResponse;
    }
  /** A key picture of a valid key: the key's text and what it may still store. */
  | {
      readonly kind: 'key';
      readonly config: PublicConfig;
      readonly key: string;
      readonly check: KeyCheckResponse;
    };

export interface CoverOptions {
  /**
   * The cover's proof-of-work solver. Its worker is served to anyone, so it still loads once the
   * cookie has expired, when a session that outlived its ticket opens again.
   */
  readonly solvePow: PowSolver;
}
