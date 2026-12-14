/**
 * Owner-only, read-only view of the booking reservations ledger (Smart Journey Stage 2a).
 *
 *   GET /owner/reservations?from=YYYY-MM-DD&to=YYYY-MM-DD[&driver=owner]
 *
 * Shows every claim on the vehicle's time in the range: references, times, stage and any
 * conflict flag. No customer details are stored in the ledger, so none are shown. Nothing here
 * changes a reservation, a booking, a price or a payment.
 */
import { ownerAuthorized, type DriverAuthEnv } from "./driver-auth";
import { reservationLedger } from "./booking-reservations-do";

export const RESERVATIONS_OWNER_PATHS = new Set(["/owner/reservations", "/api/owner/reservations"]);

export function isOwnerReservationsPath(pathname: string): boolean {
  return RESERVATIONS_OWNER_PATHS.has(pathname);
}

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const DRIVER = /^[a-z0-9][a-z0-9:_-]{0,59}$/;

export async function handleOwnerReservations(
  request: Request,
  env: DriverAuthEnv & { BOOKING_RESERVATIONS?: DurableObjectNamespace },
): Promise<{ status: number; body: unknown }> {
  if (!ownerAuthorized(request, env)) return { status: 401, body: { error: "Unauthorized" } };
  if (request.method !== "GET") return { status: 405, body: { error: "Method not allowed" } };
  if (!env.BOOKING_RESERVATIONS) return { status: 503, body: { error: "Reservations are not configured" } };
  const url = new URL(request.url);
  const driver = url.searchParams.get("driver") ?? "";
  const from = url.searchParams.get("from") ?? "";
  const to = url.searchParams.get("to") ?? from;
  if (driver && !DRIVER.test(driver)) return { status: 400, body: { error: "Unknown driver." } };
  if (!YMD.test(from) || !YMD.test(to)) return { status: 400, body: { error: "Give from and to dates (YYYY-MM-DD)." } };
  const fromMs = Date.parse(`${from}T00:00:00Z`) - 2 * 3_600_000;
  const toMs = Date.parse(`${to}T23:59:59Z`) + 2 * 3_600_000;
  if (!(toMs > fromMs) || toMs - fromMs > 62 * 86_400_000) return { status: 400, body: { error: "Up to 60 days at a time." } };
  try {
    const listed = await reservationLedger(env.BOOKING_RESERVATIONS).list(fromMs, toMs, driver || undefined);
    return { status: 200, body: { from, to, ...(driver ? { driver } : {}), ...listed } };
  } catch {
    return { status: 503, body: { error: "Reservations are unavailable just now." } };
  }
}
