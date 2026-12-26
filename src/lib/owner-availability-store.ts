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
  /** When the held rules and saved periods were last confirmed: the time a refresh that agreed with them was ASKED for. 0: never. */
  loadedAt: number;
  /** The same for the switches in Fares & pricing. 0: never. */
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

/** True when the answer is older than the copy held: it is not used, and it confirms nothing about that copy. */
export function isOlderCopy(held: { updatedAt?: string } | null, incoming: { updatedAt?: string }): boolean {
  return Date.parse(incoming.updatedAt ?? "") < Date.parse(held?.updatedAt ?? "");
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
    /**
     * Answers from a refresh asked for at `askedAt`, or from the dashboard's own save (`refreshed` false).
     * An answer older than the copy held is dropped and does not make that copy look newly checked.
     */
    merge(ownerKey: string, load: OwnerAvailabilityLoad, askedAt: number, refreshed: boolean) {
      if (ownerKey !== key) return;
      const confirmed =
        refreshed && load.smart && load.settings && !isOlderCopy(known.smart, load.smart) && !isOlderCopy(known.settings, load.settings);
      const pricingConfirmed = load.pricing && !(known.pricing && load.pricing.version < known.pricing.version);
      change({
        smart: newerByUpdatedAt(known.smart, load.smart ?? null),
        settings: newerByUpdatedAt(known.settings, load.settings ?? null),
        pricing: load.pricing && !(known.pricing && load.pricing.version <= known.pricing.version) ? load.pricing : known.pricing,
        loadedAt: confirmed ? Math.max(known.loadedAt, askedAt) : known.loadedAt,
        pricingLoadedAt: pricingConfirmed ? Math.max(known.pricingLoadedAt, askedAt) : known.pricingLoadedAt,
      });
    },
  };
}

export const ownerAvailabilityStore = createOwnerAvailabilityStore();
