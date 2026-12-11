"use client";

import { useCallback, useEffect, useState } from "react";
import {
  DEFAULT_MINIBUS_MINIMUM_BOOKING_NOTICE_HOURS,
  MINIMUM_BOOKING_NOTICE_HOURS,
  MINIMUM_SHORT_NOTICE_LEAD_HOURS,
  normalizeMinimumBookingNoticeHours,
  SHORT_NOTICE_CONFIRMATION_WINDOW_HOURS,
} from "../../shared/booking-notice";
import { fetchPublicBookingNotice } from "@/lib/short-notice-api";

/** Fetches the Worker-authoritative notice period, lead time, and confirmation window. */
export function useMinimumBookingNoticeHours(): [
  number,
  (hours: number) => void,
  number,
  number,
  number,
] {
  const [hours, setHours] = useState(MINIMUM_BOOKING_NOTICE_HOURS);
  const [leadHours, setLeadHours] = useState(MINIMUM_SHORT_NOTICE_LEAD_HOURS);
  const [confirmationWindowHours, setConfirmationWindowHours] = useState(
    SHORT_NOTICE_CONFIRMATION_WINDOW_HOURS,
  );
  const [minibusNoticeHours, setMinibusNoticeHours] = useState(
    DEFAULT_MINIBUS_MINIMUM_BOOKING_NOTICE_HOURS,
  );
  // The owner's morning start time is applied inside fetchPublicBookingNotice; keeping it in
  // state re-renders the page so short-notice and overnight wording use the new time.
  const [, setMorningStart] = useState("07:00");

  useEffect(() => {
    let cancelled = false;
    void fetchPublicBookingNotice().then((value) => {
      if (cancelled) return;
      setHours(value.minimumBookingNoticeHours);
      setLeadHours(value.minimumShortNoticeLeadHours);
      setConfirmationWindowHours(value.shortNoticeConfirmationWindowHours);
      setMinibusNoticeHours(value.minibusMinimumBookingNoticeHours);
      setMorningStart(value.ownerMorningStartTime ?? "07:00");
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const setNoticeHours = useCallback((value: number) => {
    setHours(normalizeMinimumBookingNoticeHours(value));
  }, []);

  return [hours, setNoticeHours, leadHours, confirmationWindowHours, minibusNoticeHours];
}
