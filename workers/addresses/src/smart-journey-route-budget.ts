/**
 * Smart Journey offer speed (owner request, 17 Dec 2026): an offer lookup must never take long.
 *
 * Road routes come from public routing services that can be slow. For CUSTOMER offers they are:
 *  1. remembered between requests (KV, 30 days) — the same Belfast–Dublin legs recur all the time;
 *  2. looked up with a strict time budget: each lookup gets at most `perCallMs`, and nothing new is started
 *     after the `deadlineMs` for the whole offer. Anything not answered in time is a straight-line ESTIMATE.
 *
 * Estimates are never rated Good, so they can never produce a discounted fare: a slow road service means
 * "no offer" (the customer keeps the normal quote, which is never delayed — it is shown before this runs).
 * Only real road routes are remembered.
 */
import { estimatedRoute, type SjRoute, type SjRouteProvider } from "../shared/smart-journey-core";

export const ROUTE_CACHE_PREFIX = "smart-journey:route:v1:";
const ROUTE_TTL_S = 30 * 86_400;

type LatLng = { lat: number; lng: number };
export type RouteBudgetStats = { cached: number; looked_up: number; estimated_timeout: number; estimated_deadline: number; ms: number };

const k4 = (p: LatLng) => `${p.lng.toFixed(4)},${p.lat.toFixed(4)}`;

export function budgetedRoutes(
  inner: SjRouteProvider,
  opts: { store?: KVNamespace; deadlineAtMs: number; perCallMs: number; now?: () => number },
): SjRouteProvider & { stats: RouteBudgetStats } {
  const now = opts.now ?? Date.now;
  const started = now();
  const memo = new Map<string, Promise<SjRoute>>();
  const stats: RouteBudgetStats = { cached: 0, looked_up: 0, estimated_timeout: 0, estimated_deadline: 0, ms: 0 };
  const one = async (from: LatLng, to: LatLng): Promise<SjRoute> => {
    const key = `${ROUTE_CACHE_PREFIX}${k4(from)}>${k4(to)}`;
    const kept = opts.store ? ((await opts.store.get(key, "json").catch(() => null)) as SjRoute | null) : null;
    if (kept && kept.source === "road" && Number.isFinite(kept.miles) && Number.isFinite(kept.minutes)) {
      stats.cached++;
      return kept;
    }
    const left = opts.deadlineAtMs - now();
    if (left <= 0) {
      stats.estimated_deadline++;
      return estimatedRoute(from, to);
    }
    const wait = Math.min(opts.perCallMs, left);
    let timer: ReturnType<typeof setTimeout> | null = null;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), wait);
    });
    const got = await Promise.race([inner(from, to).catch(() => null), late]);
    if (timer) clearTimeout(timer);
    if (!got) {
      stats.estimated_timeout++;
      return estimatedRoute(from, to);
    }
    stats.looked_up++;
    if (got.source === "road" && opts.store) await opts.store.put(key, JSON.stringify(got), { expirationTtl: ROUTE_TTL_S }).catch(() => undefined);
    return got;
  };
  const provider = ((from: LatLng, to: LatLng) => {
    const k = `${k4(from)}>${k4(to)}`;
    let hit = memo.get(k);
    if (!hit) {
      hit = one(from, to).finally(() => {
        stats.ms = now() - started;
      });
      memo.set(k, hit);
    }
    return hit;
  }) as SjRouteProvider & { stats: RouteBudgetStats };
  provider.stats = stats;
  return provider;
}

/** Resolves to `fallback` if `work` takes longer than `ms` (never throws). */
export async function within<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), Math.max(0, ms));
  });
  try {
    return await Promise.race([work.catch(() => fallback), late]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
