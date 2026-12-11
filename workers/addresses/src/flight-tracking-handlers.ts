/**
 * Owner Dashboard routes for Flight Tracking (Flighty calendar). Owner authorisation is checked by
 * the caller. Nothing here touches a booking, payment or customer message.
 *
 *   GET  /owner/flight-tracking           status, counts and the flight list
 *   POST /owner/flight-tracking/settings  { enabled: boolean }  — switch on (starts the back-fill) or off
 *   POST /owner/flight-tracking/retry     sync now: retries every failed flight and re-checks all bookings
 */
import {
  flightTrackingDepsFromEnv,
  flightTrackingView,
  runFullReconcile,
  setFlightTrackingEnabled,
  type FlightTrackingDeps,
  type FlightTrackingEnv,
  type RunSummary,
} from "./flight-tracking";

export type FlightTrackingResponse = { status: number; body: Record<string, unknown> };

function summaryText(summary: RunSummary | null): string {
  if (!summary) return "A sync is already running. Try again in a minute.";
  const parts = [
    summary.created ? `${summary.created} added` : "",
    summary.updated ? `${summary.updated} updated` : "",
    summary.removed ? `${summary.removed} removed` : "",
    summary.failed ? `${summary.failed} need attention` : "",
  ].filter(Boolean);
  return parts.length ? `Synced: ${parts.join(", ")}.` : "Synced. Nothing needed changing.";
}

export async function handleFlightTrackingRequest(
  request: Request,
  env: FlightTrackingEnv,
  path: string,
  ctx?: { waitUntil(promise: Promise<unknown>): void },
  depsOverride?: FlightTrackingDeps,
): Promise<FlightTrackingResponse> {
  const deps = depsOverride ?? flightTrackingDepsFromEnv(env);
  if (!deps) return { status: 503, body: { error: "Storage is not configured" } };

  try {
    if (path === "/owner/flight-tracking" && request.method === "GET") {
      return { status: 200, body: { ok: true, ...(await flightTrackingView(deps)) } };
    }

    if (path === "/owner/flight-tracking/settings" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as { enabled?: unknown };
      if (typeof body.enabled !== "boolean") return { status: 400, body: { error: "Send enabled as true or false." } };
      await setFlightTrackingEnabled(deps, body.enabled);
      let message = body.enabled
        ? "Flight Tracking is on. Existing upcoming bookings are being added now."
        : "Flight Tracking is off. Entries already in the calendar are left as they are.";
      if (body.enabled) {
        // Back-fill every upcoming confirmed booking. In the background when we can, so the switch answers at once.
        const backfill = runFullReconcile(deps, { force: true });
        if (ctx) ctx.waitUntil(backfill.catch(() => undefined));
        else message = `${message} ${summaryText(await backfill.catch(() => null))}`;
      }
      return { status: 200, body: { ok: true, message, ...(await flightTrackingView(deps)) } };
    }

    if (path === "/owner/flight-tracking/retry" && request.method === "POST") {
      const summary = await runFullReconcile(deps, { force: true });
      return { status: 200, body: { ok: true, message: summaryText(summary), ...(await flightTrackingView(deps)) } };
    }

    return { status: 404, body: { error: "Not found" } };
  } catch (error) {
    console.error("Flight tracking request failed", error instanceof Error ? error.message : "");
    return { status: 500, body: { error: "Flight Tracking could not be reached just now. Bookings are not affected." } };
  }
}
