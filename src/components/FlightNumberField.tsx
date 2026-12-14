"use client";

import { useEffect, useRef, useState } from "react";
import {
  FLIGHT_DATA_LOOKUPS_ENABLED,
  isValidFlightNumberFormat,
  isSoftFlightLookupFailure,
  lookupFlightForBooking,
  type TripDirection,
  type VerifiedFlight,
} from "@/lib/flight-lookup";

type FlightNumberFieldProps = {
  id: string;
  label: string;
  helperText?: string;
  value: string;
  onChange: (value: string) => void;
  tripDate: string;
  airportCode: string;
  direction: TripDirection;
  enabled: boolean;
  error?: string;
  onVerifiedChange?: (flight: VerifiedFlight | null, configured: boolean) => void;
  onStatusChange?: (status: "idle" | "loading" | "verified" | "error" | "unavailable") => void;
};

export default function FlightNumberField({
  id,
  label,
  helperText,
  value,
  onChange,
  tripDate,
  airportCode,
  direction,
  enabled,
  error,
  onVerifiedChange,
  onStatusChange,
}: FlightNumberFieldProps) {
  const [lookupStatus, setLookupStatus] = useState<
    "idle" | "loading" | "verified" | "error" | "unavailable"
  >("idle");
  const [lookupMessage, setLookupMessage] = useState("");
  const [verifiedFlight, setVerifiedFlight] = useState<VerifiedFlight | null>(null);

  const onVerifiedChangeRef = useRef(onVerifiedChange);
  const onStatusChangeRef = useRef(onStatusChange);

  useEffect(() => {
    onVerifiedChangeRef.current = onVerifiedChange;
  }, [onVerifiedChange]);

  useEffect(() => {
    onStatusChangeRef.current = onStatusChange;
  }, [onStatusChange]);

  useEffect(() => {
    if (!enabled) {
      return;
    }

    const trimmed = value.trim();
    if (!trimmed || !tripDate || !airportCode) {
      setVerifiedFlight(null);
      setLookupStatus("idle");
      setLookupMessage("");
      onStatusChangeRef.current?.("idle");
      onVerifiedChangeRef.current?.(null, true);
      return;
    }

    if (!isValidFlightNumberFormat(trimmed)) {
      setVerifiedFlight(null);
      setLookupStatus("error");
      setLookupMessage("Enter a valid flight number (e.g. BA1234 or EZY456).");
      onStatusChangeRef.current?.("error");
      onVerifiedChangeRef.current?.(null, true);
      return;
    }

    if (!FLIGHT_DATA_LOOKUPS_ENABLED) {
      // Flight data lookups are off (owner, 14 Dec 2026): a correctly formatted number is
      // accepted as entered. Nothing is checked online and nothing extra is shown. The
      // parent hears "unavailable" (the existing "not checked, continue" signal) after the
      // usual typing pause, so checkout moves on exactly as before.
      setVerifiedFlight(null);
      setLookupStatus("idle");
      setLookupMessage("");
      onStatusChangeRef.current?.("idle");
      onVerifiedChangeRef.current?.(null, false);
      const acceptTimer = window.setTimeout(() => {
        onStatusChangeRef.current?.("unavailable");
      }, 1200);
      return () => window.clearTimeout(acceptTimer);
    }

    let cancelled = false;
    setLookupStatus("loading");
    setLookupMessage("");
    onStatusChangeRef.current?.("loading");

    const timer = window.setTimeout(async () => {
      const lookupPromise = lookupFlightForBooking({
        flightNumber: trimmed,
        tripDate,
        airportCode,
        direction,
      });
      const timeoutPromise = new Promise<null>((resolve) => {
        window.setTimeout(() => resolve(null), 15000);
      });
      const result = await Promise.race([lookupPromise, timeoutPromise]);

      if (cancelled) {
        return;
      }

      if (result === null) {
        setVerifiedFlight(null);
        setLookupStatus("unavailable");
        setLookupMessage(
          "Flight verification timed out. You can still continue — we’ll use the flight number you entered.",
        );
        onStatusChangeRef.current?.("unavailable");
        onVerifiedChangeRef.current?.(null, false);
        return;
      }

      if (result.ok) {
        setVerifiedFlight(result.flight);
        setLookupStatus("verified");
        setLookupMessage("");
        onStatusChangeRef.current?.("verified");
        onVerifiedChangeRef.current?.(result.flight, result.configured);
        return;
      }

      setVerifiedFlight(null);
      if (!result.configured || isSoftFlightLookupFailure(result.code)) {
        setLookupStatus("unavailable");
        setLookupMessage(
          result.error ||
            "Flight verification is temporarily unavailable. You can still continue with the flight number you entered.",
        );
        onStatusChangeRef.current?.("unavailable");
        onVerifiedChangeRef.current?.(null, false);
        return;
      }

      setLookupStatus("error");
      setLookupMessage(result.error);
      onStatusChangeRef.current?.("error");
      onVerifiedChangeRef.current?.(null, result.configured);
    }, 1200);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [airportCode, direction, enabled, tripDate, value]);

  const statusMessage =
    error ||
    (lookupStatus === "error" ? lookupMessage : "") ||
    (lookupStatus === "unavailable" ? lookupMessage : "") ||
    (lookupStatus === "loading" ? "Checking flight details…" : "") ||
    (FLIGHT_DATA_LOOKUPS_ENABLED && !tripDate && value.trim()
      ? "Your trip date is required before we can verify this flight."
      : "") ||
    helperText ||
    "";

  return (
    <div className="quote-field">
      <label
        htmlFor={id}
        className="mb-1.5 block text-xs font-medium uppercase tracking-wider text-white/80"
      >
        {label}
      </label>
      <input
        id={id}
        name={id}
        type="text"
        inputMode="text"
        autoCapitalize="characters"
        autoComplete="off"
        spellCheck={false}
        aria-required="true"
        aria-invalid={Boolean(error) || lookupStatus === "error"}
        aria-describedby={`${id}-feedback`}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="e.g. BA1234"
        className="quote-text-input h-12 rounded-xl border border-white/25 bg-navy-dark px-4 uppercase text-white placeholder:normal-case placeholder:text-white/45 outline-none transition-colors focus:border-emerald focus:ring-2 focus:ring-inset focus:ring-emerald/25 md:border-white/30"
      />
      <p
        id={`${id}-feedback`}
        role={error || lookupStatus === "error" ? "alert" : "status"}
        className={`quote-helper-text mt-1.5 text-xs leading-snug ${
          error || lookupStatus === "error"
            ? "text-red-300"
            : lookupStatus === "unavailable" || (!tripDate && value.trim())
              ? "text-amber-200/90"
              : "text-white/55"
        }`}
      >
        {statusMessage}
      </p>
      <div
        className={`grid max-w-full transition-[grid-template-rows] duration-200 ease-out ${
          lookupStatus === "verified" && verifiedFlight ? "grid-rows-[1fr]" : "grid-rows-[0fr]"
        }`}
      >
        <div className="min-h-0 max-w-full overflow-hidden">
          {verifiedFlight ? (
            <div className="mt-1 max-w-full rounded-xl border border-emerald/30 bg-emerald/10 px-4 py-3 text-sm text-white/90">
              <p className="truncate font-semibold text-emerald">{verifiedFlight.airline}</p>
              <p className="quote-helper-text mt-1">
                {verifiedFlight.flightNumber} ·{" "}
                {new Date(`${verifiedFlight.date}T12:00:00`).toLocaleDateString("en-GB", {
                  weekday: "short",
                  day: "numeric",
                  month: "short",
                  year: "numeric",
                })}
              </p>
              <p className="quote-helper-text mt-0.5 text-white/80">
                {verifiedFlight.scheduledTimeLabel} {verifiedFlight.airportName} at{" "}
                {verifiedFlight.scheduledTime}
              </p>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export function formatVerifiedFlightSummary(flight: VerifiedFlight): string {
  return `${flight.airline} ${flight.flightNumber} · ${flight.scheduledTimeLabel.toLowerCase()} ${flight.scheduledTime}`;
}
