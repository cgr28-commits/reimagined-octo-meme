"use client";

import { useEffect, useRef } from "react";
import { checkCustomerSmartAvailability } from "@/lib/customer-smart-availability-client";
import {
  OWNER_NO_AVAILABILITY_MESSAGE,
  isWithinMinimumBookingNotice,
  normalizeMinimumBookingNoticeHours,
} from "../../shared/booking-notice";
import type {
  CustomerBookingAvailabilityInput,
  CustomerPublicAlternativeTime,
} from "../../shared/customer-smart-availability";

/** What the page needs to point at the right journey and name the next time that can be booked. */
export type AvailabilityBlockDetail = { nextAvailableTime: CustomerPublicAlternativeTime | null; blockedLeg: "outbound" | "return"; dayFull: boolean };
export const NO_BLOCK_DETAIL: AvailabilityBlockDetail = { nextAvailableTime: null, blockedLeg: "outbound", dayFull: false };

/**
 * Hide Pay before SumUp on locked quote pages. Fail-open if the check cannot run.
 * `onFree` is told once a changed date or time is free again, with the message shown before, so the page can take it down
 * (23 Dec 2026: these pages stayed blocked after the customer chose a time that was free).
 */
export function useCustomerSmartAvailabilityPreflight(
  booking: CustomerBookingAvailabilityInput | null,
  onBlocked: (message: string, alternativeTimes: CustomerPublicAlternativeTime[], detail: AvailabilityBlockDetail) => void,
  onFree: (shownMessage: string) => void,
): void {
  const shown = useRef("");
  const pickup = booking?.pickupLabel ?? "";
  const dropoff = booking?.dropoffLabel ?? "";
  const tripDate = booking?.tripDate ?? "";
  const tripTime = booking?.tripTime ?? "";
  const returnJourney = booking?.returnJourney === true;
  const returnDate = booking?.returnDate ?? "";
  const returnTime = booking?.returnTime ?? "";
  const airportCode = booking?.airportCode ?? "";
  const isFromAirport = booking?.isFromAirport === true;
  const routeDurationMinutes = booking?.routeDurationMinutes ?? null;
  const vehicle = booking?.vehicle ?? "";

  useEffect(() => {
    if (!pickup.trim() || !dropoff.trim() || !tripDate.trim() || !tripTime.trim()) {
      return;
    }
    let cancelled = false;
    void checkCustomerSmartAvailability({
      pickupLabel: pickup,
      dropoffLabel: dropoff,
      tripDate,
      tripTime,
      returnJourney,
      returnDate,
      returnTime,
      vehicle,
      airportCode,
      isFromAirport,
      routeDurationMinutes,
    }).then((result) => {
        if (cancelled) return;
        if (result.ownerAvailability?.blocked) {
          shown.current = result.ownerAvailability.customerMessage || OWNER_NO_AVAILABILITY_MESSAGE;
          onBlocked(shown.current, [], NO_BLOCK_DETAIL);
          return;
        }
        if (!result.blocked) {
          if (!result.checked) return;
          onFree(shown.current);
          shown.current = "";
          return;
        }
        if (
          isWithinMinimumBookingNotice(
            tripDate,
            tripTime,
            undefined,
            normalizeMinimumBookingNoticeHours(result.minimumBookingNoticeHours),
          )
        ) {
          onFree(shown.current);
          shown.current = "";
          return;
        }
        shown.current = result.customerMessage || "";
        onBlocked(shown.current, result.alternativeTimes, {
          nextAvailableTime: result.nextAvailableTime ?? null,
          blockedLeg: result.blockedLeg ?? "outbound",
          dayFull: result.dayFull === true,
        });
    });
    return () => {
      cancelled = true;
    };
  }, [
    airportCode,
    dropoff,
    isFromAirport,
    onBlocked,
    onFree,
    pickup,
    returnDate,
    returnJourney,
    returnTime,
    routeDurationMinutes,
    tripDate,
    tripTime,
    vehicle,
  ]);
}
