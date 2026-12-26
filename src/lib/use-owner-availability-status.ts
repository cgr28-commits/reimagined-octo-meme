"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchOwnerPricing } from "@/lib/owner-pricing-api";
import { ownerVehiclesSelling, resolveOwnerAvailabilityView } from "@/lib/owner-vehicle-availability";
import { fetchBookingSettings, type BookingSettings } from "@/lib/short-notice-api";
import { fetchSmartOpsState, type SmartOpsState } from "@/lib/smart-ops-api";
import type { OwnerPricingSettings } from "../../shared/owner-pricing-config";
import type { SmartShadowRecord } from "../../shared/smart-shadow";

/**
 * The owner's live availability, for the Availability page and the "Booking status" card on the Jobs
 * tab. One loader, one refresh and one answer, so the two cannot disagree. Reads only.
 *
 *   - Both start from what was last seen in this browser tab, then check again.
 *   - An older answer never replaces a newer one (`updatedAt`, `version`): the store behind the
 *     dashboard can return the previous copy for a short while after a change.
 *   - Checked again every two minutes while on screen, and when the owner comes back to the page.
 *   - If it cannot be loaded, or not for a while, the status says so instead of showing green.
 */
const TICK_MS = 30_000;
const REFRESH_MS = 2 * 60_000;
export const OWNER_AVAILABILITY_STALE_MS = 10 * 60_000;

type Known = { smart: SmartOpsState | null; settings: BookingSettings | null; pricing: OwnerPricingSettings | null; loadedAt: number };
const NOTHING: Known = { smart: null, settings: null, pricing: null, loadedAt: 0 };
let lastSeen: { ownerKey: string; known: Known } = { ownerKey: "", known: NOTHING };

/** Keeps the copy already held unless the new one is newer. The same object means nothing is redrawn. */
export function newerByUpdatedAt<T extends { updatedAt?: string }>(held: T | null, incoming: T | null): T | null {
  if (!held || !incoming) return incoming ?? held;
  const before = Date.parse(held.updatedAt ?? "");
  const after = Date.parse(incoming.updatedAt ?? "");
  return Number.isFinite(before) && Number.isFinite(after) && after <= before ? held : incoming;
}

export function useOwnerAvailabilityStatus(ownerKey: string) {
  const [known, setKnown] = useState<Known>(() => (lastSeen.ownerKey === ownerKey ? lastSeen.known : NOTHING));
  const [shadow, setShadow] = useState<SmartShadowRecord[]>([]);
  const [settled, setSettled] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const loading = useRef(false);
  const loadedAt = useRef(known.loadedAt);

  const update = useCallback(
    (change: (held: Known) => Known) => {
      setKnown((held) => {
        const next = change(held);
        lastSeen = { ownerKey, known: next };
        return next;
      });
    },
    [ownerKey],
  );

  const refresh = useCallback(async () => {
    if (loading.current) return;
    loading.current = true;
    // Nothing recent to show (first load, or back after a while): say "checking", not "not loaded".
    if (Date.now() - loadedAt.current >= OWNER_AVAILABILITY_STALE_MS) setSettled(false);
    const [smart, settings, pricing] = await Promise.allSettled([
      fetchSmartOpsState(ownerKey),
      fetchBookingSettings(ownerKey),
      fetchOwnerPricing(ownerKey),
    ]);
    loading.current = false;
    const essential = smart.status === "fulfilled" && settings.status === "fulfilled";
    if (essential) loadedAt.current = Date.now();
    update((held) => ({
      smart: smart.status === "fulfilled" ? newerByUpdatedAt(held.smart, smart.value.state) : held.smart,
      settings: settings.status === "fulfilled" ? newerByUpdatedAt(held.settings, settings.value) : held.settings,
      pricing:
        pricing.status === "fulfilled" && !(held.pricing && pricing.value.settings.version <= held.pricing.version)
          ? pricing.value.settings
          : held.pricing,
      loadedAt: essential ? Date.now() : held.loadedAt,
    }));
    if (smart.status === "fulfilled") setShadow(smart.value.shadow || []);
    const failed = smart.status === "rejected" ? smart.reason : settings.status === "rejected" ? settings.reason : null;
    setLoadError(failed ? (failed instanceof Error ? failed.message : "Could not load") : "");
    setNowMs(Date.now());
    setSettled(true);
  }, [ownerKey, update]);

  useEffect(() => {
    void refresh();
    const tick = window.setInterval(() => setNowMs(Date.now()), TICK_MS);
    const again = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, REFRESH_MS);
    const onReturn = () => {
      if (document.visibilityState !== "visible") return;
      setNowMs(Date.now());
      void refresh();
    };
    document.addEventListener("visibilitychange", onReturn);
    return () => {
      window.clearInterval(tick);
      window.clearInterval(again);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, [refresh]);

  /** The dashboard's own save came back: show it at once. */
  const applySmart = useCallback(
    (smart: SmartOpsState) => update((held) => ({ ...held, smart: newerByUpdatedAt(held.smart, smart) })),
    [update],
  );
  const applySettings = useCallback(
    (settings: BookingSettings) => update((held) => ({ ...held, settings: newerByUpdatedAt(held.settings, settings) })),
    [update],
  );

  const now = useMemo(() => new Date(nowMs), [nowMs]);
  const fresh = known.loadedAt > 0 && nowMs - known.loadedAt < OWNER_AVAILABILITY_STALE_MS;
  const view = useMemo(
    () =>
      resolveOwnerAvailabilityView({
        rules: fresh && known.smart ? known.smart.rules || [] : null,
        exceptions: known.smart?.exceptions,
        periods: fresh && known.settings ? known.settings.unavailablePeriods || [] : null,
        selling: known.pricing ? ownerVehiclesSelling(known.pricing) : null,
        settled,
        now,
      }),
    [fresh, known, settled, now],
  );

  return { smart: known.smart, shadow, view, now, loadError, sellingUnknown: settled && !known.pricing, applySmart, applySettings };
}
