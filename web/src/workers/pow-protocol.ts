/** Messages between the page and the proof-of-work worker (types only: shared by both sides). */
export interface PowRequest {
  readonly token: string;
  readonly difficulty: number;
}

export type PowReply =
  | { readonly ok: true; readonly nonce: number }
  | { readonly ok: false; readonly error: string };
