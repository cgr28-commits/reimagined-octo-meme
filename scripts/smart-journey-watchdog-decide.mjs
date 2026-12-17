/**
 * Decides whether the Smart Journey self-check has stopped (used by the hourly GitHub watchdog).
 * Inputs: the public heartbeat JSON (or "" if it could not be read), the time now, and when the check
 * was switched on in wrangler.toml (null if it is switched off). Prints the problem, or nothing if all is well.
 *   node scripts/smart-journey-watchdog-decide.mjs '<heartbeat json>' <nowMs> <enabledSinceMs|"">
 */
export const MAX_AGE_MINUTES = 190; // three missed hourly runs

export function decide(heartbeatText, nowMs, enabledSinceMs) {
  if (enabledSinceMs === null || enabledSinceMs === undefined || Number.isNaN(enabledSinceMs)) return ""; // switched off
  const graceOver = nowMs - enabledSinceMs > MAX_AGE_MINUTES * 60_000; // deploy + first runs
  let hb = null;
  try {
    hb = heartbeatText ? JSON.parse(heartbeatText) : null;
  } catch {
    hb = null;
  }
  if (!hb || typeof hb !== "object") return graceOver ? "The self-check heartbeat could not be read." : "";
  const status = String(hb.status ?? "");
  if (status === "disabled") return graceOver ? "The self-check is switched on in the code but reports itself disabled: the deployment may not have taken effect." : "";
  if (status === "never_run" || !hb.lastSuccessAt) return graceOver ? `The self-check has not completed a run since it was switched on (status: ${status || "unknown"}).` : "";
  const last = Date.parse(hb.lastSuccessAt);
  if (!Number.isFinite(last)) return "The self-check heartbeat has an unreadable time.";
  const age = Math.round((nowMs - last) / 60_000);
  if (age > MAX_AGE_MINUTES) return `The Smart Journey self-check last completed ${age} minutes ago (${hb.lastSuccessAt}). It should run every hour.`;
  return "";
}

if (process.argv[1] && process.argv[1].endsWith("smart-journey-watchdog-decide.mjs")) {
  const [, , hb = "", now = "", since = ""] = process.argv;
  process.stdout.write(decide(hb, Number(now) || Date.now(), since === "" ? null : Number(since)));
}
