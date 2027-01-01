import type { ActionRequest, ActionResult, DenyReason, Snapshot } from "../core/contract";

export type TransportFailure = "offline" | "server" | "denied";
export class TransportError extends Error {
  constructor(
    readonly kind: TransportFailure,
    readonly reason: DenyReason | null = null,
  ) {
    super(reason ?? kind);
  }
}

/**
 * The only door between the glasses and any data. Phase 1 has one implementation: the fictional
 * in-browser server. Stage 4 adds a same-origin HTTPS one, where the session is an HttpOnly cookie
 * that this code never sees.
 */
export interface Transport {
  startPairing(signal: AbortSignal): Promise<{ code: string; expiresAt: number }>;
  checkPairing(signal: AbortSignal): Promise<"waiting" | "expired" | "paired">;
  snapshot(signal: AbortSignal): Promise<Snapshot>;
  act(request: ActionRequest, signal: AbortSignal): Promise<ActionResult>;
}
