/**
 * Guard in front of every status change from the glasses. It decides; it does not notify anyone.
 * In Stage 6 an accepted request is handed to the existing /driver/status handler, which owns the
 * customer messages, the Wi-Fi invitation and its delay.
 */
import { JOURNEY_STATUS_LABELS, type JourneyStatus } from "../../../../shared/tracking";
import type { TapWifiOwnerSettings } from "../../../../shared/tap-wifi";
import type { ActionRequest, ActionResult, DriverAction } from "./contract";
import { controlsFor, journeyVisibleTo, writesAllowed, type SnapshotContext, type SourceJourney } from "./snapshot";

const RESULT_STATUS: Record<DriverAction, JourneyStatus> = {
  start_tracking: "tracking",
  arrived_pickup: "arrived_pickup",
  start_journey: "en_route",
  complete_journey: "completed",
};

export type ActionLedger = Map<string, { journeyId: string; action: DriverAction; status: JourneyStatus }>;

export function decideAction(
  request: ActionRequest,
  journey: SourceJourney | undefined,
  ctx: SnapshotContext,
  wifi: TapWifiOwnerSettings,
  ledger: ActionLedger,
): ActionResult & { apply?: JourneyStatus } {
  if (!writesAllowed(ctx)) return { ok: false, reason: "writes_off", message: "Read only. Use your phone for this." };
  if (!journey || !journeyVisibleTo(ctx.wearer, journey)) {
    return { ok: false, reason: "not_yours", message: "This job is not assigned to you." };
  }
  const key = `${ctx.wearer.driverKey}:${request.idempotencyKey}`;
  const seen = ledger.get(key);
  if (seen && seen.journeyId === journey.id && seen.action === request.action) {
    // A retry after a lost reply: report the first result, change nothing, send nothing.
    return { ok: true, duplicate: true, status: seen.status, statusLabel: JOURNEY_STATUS_LABELS[seen.status] };
  }
  if (!request.confirmed || !request.idempotencyKey || seen) {
    return { ok: false, reason: "not_confirmed", message: "Confirm the step first." };
  }
  if (request.expectedStatus !== journey.journeyStatus) {
    return { ok: false, reason: "status_changed", message: `Already updated: ${JOURNEY_STATUS_LABELS[journey.journeyStatus]}.` };
  }
  if (!controlsFor(ctx.wearer, journey, wifi).includes(request.action)) {
    return { ok: false, reason: "not_allowed", message: "That step is not available now." };
  }
  const status = RESULT_STATUS[request.action];
  ledger.set(key, { journeyId: journey.id, action: request.action, status });
  return { ok: true, duplicate: false, status, statusLabel: JOURNEY_STATUS_LABELS[status], apply: status };
}
