"use client";

import {
  CUSTOMER_CHOOSE_ANOTHER_DATE_LABEL,
  CUSTOMER_CHOOSE_ANOTHER_TIME_LABEL,
  CUSTOMER_OTHER_TIMES_HEADING,
  CUSTOMER_SELECT_TIME_HINT,
  CUSTOMER_SMART_AVAILABILITY_NO_TIMES_LEFT_MESSAGE,
  CUSTOMER_SMART_AVAILABILITY_UNAVAILABLE_MESSAGE,
  CUSTOMER_WHATSAPP_SECONDARY_MESSAGE,
  formatCustomerClock,
  sortCustomerAlternativeTimesByCloseness,
  type CustomerPublicAlternativeTime,
} from "../../shared/customer-smart-availability";
import { bookingHelpWhatsAppUrl } from "@/lib/booking-help-whatsapp";

/**
 * Its own white card with its own dark text (22 Dec 2026). It used white text meant for a navy panel, but on a computer it
 * sits on the pale page, where the times could not be read. Set here rather than by class so no page style changes it.
 */
const INK = { color: "#071C38", WebkitTextFillColor: "#071C38" } as const;
const SOFT = { color: "#33445A", WebkitTextFillColor: "#33445A" } as const;
const PLAIN_BUTTON = { ...INK, background: "#FFFFFF", borderColor: "#8A9BB0" } as const;

export function CustomerSmartAvailabilityBlocked({
  message = CUSTOMER_SMART_AVAILABILITY_UNAVAILABLE_MESSAGE,
  requestedTripTime,
  alternativeTimes = [],
  nextAvailableTime = null,
  nextTimeIsLanding = false,
  blockedLeg = "outbound",
  dayFull: dayFullSaid = false,
  anotherTimeLabel = CUSTOMER_CHOOSE_ANOTHER_TIME_LABEL,
  onSelectAlternative,
  onChooseAnotherTime,
  onChooseAnotherDate,
  selectingTime = null,
}: {
  message?: string;
  requestedTripTime?: string;
  alternativeTimes?: CustomerPublicAlternativeTime[];
  /** The first free time later that day. Words only: on an airport collection, tapping it would replace the flight's time. */
  nextAvailableTime?: CustomerPublicAlternativeTime | null;
  /** An airport collection: its time is when the flight lands, not when the driver meets the customer. */
  nextTimeIsLanding?: boolean;
  /** Which journey can't be done. `requestedTripTime` is that journey's time. */
  blockedLeg?: "outbound" | "return";
  /** Nothing is left that day (some vehicles have their own wording, so it is not read from the message alone). */
  dayFull?: boolean;
  anotherTimeLabel?: string;
  onSelectAlternative?: (option: CustomerPublicAlternativeTime) => void;
  onChooseAnotherTime?: () => void;
  onChooseAnotherDate?: () => void;
  selectingTime?: string | null;
}) {
  const orderedTimes = sortCustomerAlternativeTimesByCloseness(
    requestedTripTime || "",
    alternativeTimes,
  );
  const hasAlternatives = orderedTimes.length > 0 && Boolean(onSelectAlternative);
  // Only this time is taken, so the customer is given a time, never sent to another date (owner, 23 Dec 2026). Another
  // date is offered only when the day has nothing left.
  const dayFull = dayFullSaid || message === CUSTOMER_SMART_AVAILABILITY_NO_TIMES_LEFT_MESSAGE;
  const offerAnotherTime = Boolean(onChooseAnotherTime) && (hasAlternatives || !dayFull);
  const chooseAnotherDate = dayFull ? (onChooseAnotherDate ?? onChooseAnotherTime) : undefined;

  return (
    <div
      className="space-y-3 rounded-xl border p-4 text-left"
      style={{ background: "#FFFFFF", borderColor: "#D5DEE9", ...INK }}
      role="alert"
      data-customer-smart-availability-blocked
      data-unavailable-time-panel
    >
      <p className="rounded-lg border px-4 py-3 text-sm font-semibold leading-relaxed sm:text-base" style={{ background: "#FDECEC", borderColor: "#E9A3A3", color: "#8A1C1C", WebkitTextFillColor: "#8A1C1C" }}>
        {message}
      </p>
      {blockedLeg === "return" ? (
        <p className="text-sm font-semibold sm:text-base" style={INK} data-blocked-leg="return">This is your return journey.</p>
      ) : null}
      {hasAlternatives ? (
        <div className="space-y-2">
          <p className="text-sm font-semibold sm:text-base" style={INK}>{CUSTOMER_OTHER_TIMES_HEADING}</p>
          <div className="grid grid-cols-1 gap-2 min-[390px]:grid-cols-2">
            {orderedTimes.map((option) => {
              const label = formatCustomerClock(option.tripTime) || option.tripTime;
              const busy = selectingTime === option.tripTime;
              return (
                <button
                  key={`${option.tripDate}-${option.tripTime}`}
                  type="button"
                  disabled={Boolean(selectingTime)}
                  onClick={() => onSelectAlternative?.(option)}
                  className="min-h-14 w-full rounded-lg border-2 px-4 py-3.5 text-lg font-bold disabled:cursor-wait disabled:opacity-70"
                  style={{ background: "#EAF8ED", borderColor: "#2FBF4A", ...INK }}
                >
                  {busy ? "Checking…" : label}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
      {hasAlternatives ? (
        <p className="text-sm leading-relaxed" style={SOFT}>{CUSTOMER_SELECT_TIME_HINT}</p>
      ) : null}
      {!hasAlternatives && !dayFull && nextAvailableTime && formatCustomerClock(nextAvailableTime.tripTime) > formatCustomerClock(requestedTripTime || "") ? (
        <div>
          <p className="text-base font-semibold" style={INK} data-next-available-time>
            Next available collection time: {formatCustomerClock(nextAvailableTime.tripTime)}
          </p>
          {nextTimeIsLanding ? (
            <p className="mt-1 text-sm leading-relaxed" style={SOFT} data-next-time-is-landing>
              For a flight landing at {formatCustomerClock(nextAvailableTime.tripTime)} or later. Enter the time your flight lands.
            </p>
          ) : null}
        </div>
      ) : null}
      {offerAnotherTime ? (
        <button
          type="button"
          onClick={onChooseAnotherTime}
          className="min-h-12 w-full rounded-lg border px-4 py-3 text-base font-semibold"
          style={PLAIN_BUTTON}
        >
          {anotherTimeLabel}
        </button>
      ) : null}
      {!hasAlternatives && chooseAnotherDate ? (
        <button
          type="button"
          onClick={chooseAnotherDate}
          className="min-h-12 w-full rounded-lg border px-4 py-3 text-base font-semibold"
          style={PLAIN_BUTTON}
        >
          {CUSTOMER_CHOOSE_ANOTHER_DATE_LABEL}
        </button>
      ) : null}
      <p className="text-xs leading-relaxed" style={SOFT}>
        {CUSTOMER_WHATSAPP_SECONDARY_MESSAGE}{" "}
        <a
          href={bookingHelpWhatsAppUrl()}
          target="_blank"
          rel="noopener noreferrer"
          className="font-semibold underline underline-offset-2"
          style={INK}
        >
          WhatsApp
        </a>
      </p>
    </div>
  );
}
