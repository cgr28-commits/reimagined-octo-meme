"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { fetchOwnerPricing } from "@/lib/owner-pricing-api";
import { NOTHING_KNOWN, isRecentlyLoaded, ownerAvailabilityStore as store } from "@/lib/owner-availability-store";
import { ownerVehiclesSelling, resolveOwnerAvailabilityView } from "@/lib/owner-vehicle-availability";
import { fetchBookingSettings, type BookingSettings } from "@/lib/short-notice-api";
import { fetchSmartOpsState, type AvailabilityReview, type SmartOpsState } from "@/lib/smart-ops-api";
import type { SmartShadowRecord } from "../../shared/smart-shadow";

/**
 * The owner's live availability, for the Availability page and the "Booking status" card on the Jobs
 * tab. One loader, one held copy (`owner-availability-store`) and one answer, so the two cannot
 * disagree. Reads only.
 *
 *   - An older answer never replaces a newer one, whichever screen asked for it and however late it is.
 *   - Checked again every two minutes while on screen, and when the owner comes back to the page.
 *   - If it cannot be loaded, or not for a while, the status says so instead of showing green. The
 *     switches in Fares & pricing are timed separately: without them only the diaries are described.
 */
const TICK_MS = 30_000;
const REFRESH_MS = 2 * 60_000;

const valueOf = <T,>(result: PromiseSettledResult<T>) => (result.status === "fulfilled" ? result.value : undefined);

export function useOwnerAvailabilityStatus(ownerKey: string) {
  const known = useSyncExternalStore(store.subscribe, () => store.get(ownerKey), () => NOTHING_KNOWN);
  const [shadow, setShadow] = useState<SmartShadowRecord[]>([]);
  const [review, setReview] = useState<AvailabilityReview | null>(null);
  /** False when the last answer did not say what there is to confirm: what is shown may be out of date. */
  const [reviewCurrent, setReviewCurrent] = useState(false);
  const [settled, setSettled] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const loading = useRef(false);

  const refresh = useCallback(async () => {
    if (loading.current) return;
    loading.current = true;
    const askedAt = Date.now();
    // Nothing recent to show (first load, or back after a while): say "checking", not "not loaded".
    if (!isRecentlyLoaded(store.get(ownerKey).loadedAt, askedAt)) setSettled(false);
    const [smart, settings, pricing] = await Promise.allSettled([
      fetchSmartOpsState(ownerKey),
      fetchBookingSettings(ownerKey),
      fetchOwnerPricing(ownerKey),
    ]);
    loading.current = false;
    store.merge(ownerKey, { smart: valueOf(smart)?.state, settings: valueOf(settings), pricing: valueOf(pricing)?.settings }, askedAt, true);
    if (smart.status === "fulfilled") {
      setShadow(smart.value.shadow || []);
    }
    const answered = smart.status === "fulfilled" ? smart.value.review : "unavailable";
    setReviewCurrent(answered !== "unavailable");
    if (answered !== "unavailable") setReview(answered ?? null);
    const failed = smart.status === "rejected" ? smart.reason : settings.status === "rejected" ? settings.reason : null;
    setLoadError(failed ? (failed instanceof Error ? failed.message : "Could not load") : "");
    setNowMs(Date.now());
    setSettled(true);
  }, [ownerKey]);

  useEffect(() => {
    store.open(ownerKey);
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
  }, [ownerKey, refresh]);

  /**
   * The dashboard's own save came back: show it at once, on both screens. The clock is read again too:
   * a block pressed just after the minute changed starts in the new minute, and against the time of
   * the last tick it would still look like a block that has not begun.
   */
  const applySmart = useCallback((smart: SmartOpsState) => {
    store.merge(ownerKey, { smart }, Date.now(), false);
    setNowMs(Date.now());
  }, [ownerKey]);
  const applySettings = useCallback((settings: BookingSettings) => {
    store.merge(ownerKey, { settings }, Date.now(), false);
    setNowMs(Date.now());
  }, [ownerKey]);

  const now = useMemo(() => new Date(nowMs), [nowMs]);
  const fresh = isRecentlyLoaded(known.loadedAt, nowMs);
  const pricing = isRecentlyLoaded(known.pricingLoadedAt, nowMs) ? known.pricing : null;
  const view = useMemo(
    () =>
      resolveOwnerAvailabilityView({
        rules: fresh && known.smart ? known.smart.rules || [] : null,
        exceptions: known.smart?.exceptions,
        periods: fresh && known.settings ? known.settings.unavailablePeriods || [] : null,
        selling: pricing ? ownerVehiclesSelling(pricing) : null,
        notice: known.settings?.minimumBookingNoticeHours && known.settings.minimumShortNoticeLeadHours
          ? { noticeHours: known.settings.minimumBookingNoticeHours, leadHours: known.settings.minimumShortNoticeLeadHours, morningStart: known.settings.ownerMorningStartTime }
          : null,
        settled,
        now,
      }),
    [fresh, known, pricing, settled, now],
  );

  return { smart: known.smart, shadow, view, now, loadError, applySmart, applySettings, review, reviewCurrent, refresh };
}
