import type { BookingSettings } from "@/lib/short-notice-api";
import type { SmartOpsState } from "@/lib/smart-ops-api";
import type { OwnerPricingSettings } from "../../shared/owner-pricing-config";

/**
 * The one copy of the owner's availability settings held in this browser tab, for the Availability
 * page and the Jobs card. Every answer is merged into THIS copy, never into a screen's own: a request
 * started on one screen may come back after the owner has saved a change and moved to the other.
 * Display only: nothing is saved anywhere from here.
 */
export const OWNER_AVAILABILITY_STALE_MS = 10 * 60_000;

export type OwnerAvailabilityKnown = {
  smart: SmartOpsState | null;
  settings: BookingSettings | null;
  pricing: OwnerPricingSettings | null;
  /** When the rules and the saved periods were last both read. 0: never. */
  loadedAt: number;
  /** When the switches in Fares & pricing were last read. 0: never. */
  pricingLoadedAt: number;
};

export type OwnerAvailabilityLoad = {
  smart?: SmartOpsState;
  settings?: BookingSettings;
  pricing?: OwnerPricingSettings;
};

export const NOTHING_KNOWN: OwnerAvailabilityKnown = { smart: null, settings: null, pricing: null, loadedAt: 0, pricingLoadedAt: 0 };

/** Keeps the copy already held unless the new one is newer. The same object means nothing is redrawn. */
export function newerByUpdatedAt<T extends { updatedAt?: string }>(held: T | null, incoming: T | null): T | null {
  if (!held || !incoming) return incoming ?? held;
  const before = Date.parse(held.updatedAt ?? "");
  const after = Date.parse(incoming.updatedAt ?? "");
  return Number.isFinite(before) && Number.isFinite(after) && after <= before ? held : incoming;
}

export function isRecentlyLoaded(loadedAt: number, nowMs: number): boolean {
  return loadedAt > 0 && nowMs - loadedAt < OWNER_AVAILABILITY_STALE_MS;
}

export function createOwnerAvailabilityStore() {
  let key = "";
  let known = NOTHING_KNOWN;
  const listeners = new Set<() => void>();
  const change = (next: OwnerAvailabilityKnown) => {
    known = next;
    for (const listener of listeners) listener();
  };
  return {
    get: (ownerKey: string) => (ownerKey === key ? known : NOTHING_KNOWN),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** A screen is showing this owner key. Another key's settings are dropped. */
    open(ownerKey: string) {
      if (ownerKey === key) return;
      key = ownerKey;
      change(NOTHING_KNOWN);
    },
    /** Answers from a refresh, or from the dashboard's own save (`refreshed` false). */
    merge(ownerKey: string, load: OwnerAvailabilityLoad, nowMs: number, refreshed: boolean) {
      if (ownerKey !== key) return;
      change({
        smart: newerByUpdatedAt(known.smart, load.smart ?? null),
        settings: newerByUpdatedAt(known.settings, load.settings ?? null),
        pricing: load.pricing && !(known.pricing && load.pricing.version <= known.pricing.version) ? load.pricing : known.pricing,
        loadedAt: refreshed && load.smart && load.settings ? Math.max(known.loadedAt, nowMs) : known.loadedAt,
        pricingLoadedAt: load.pricing ? Math.max(known.pricingLoadedAt, nowMs) : known.pricingLoadedAt,
      });
    },
  };
}

export const ownerAvailabilityStore = createOwnerAvailabilityStore();
