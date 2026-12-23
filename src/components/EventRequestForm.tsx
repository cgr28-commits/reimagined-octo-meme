"use client";

/**
 * "Request a Personalised Quote" for Concerts & Events.
 * Posts to the existing bespoke backend (/bespoke-quotes/request): the request lands in the Owner
 * Dashboard for manual pricing, the customer gets an acknowledgement (never a confirmed booking),
 * and payment happens only after the owner sends a quotation. No price is shown or calculated here.
 *
 * Two optional legs, each with its own place type (Address, Hotel or Airport), date and time:
 *   - Transport TO the event:      customer's place → venue
 *   - Collection FROM the event:   venue → customer's place (any time, including after midnight)
 * They map onto the existing request shape: the first leg is the outward journey and, when both are
 * wanted, the second is the return (with its own destination, which need not match the first pickup).
 */

import Link from "next/link";
import { FormEvent, useEffect, useId, useRef, useState } from "react";
import AddressInput from "@/components/AddressInput";
import TurnstileWidget from "@/components/TurnstileWidget";
import ScheduleField from "@/components/EventScheduleField";
import RaceDayWaitingPolicy from "@/components/RaceDayWaitingPolicy";
import { RACE_DAY_WAITING_VERSION } from "../../shared/race-day-waiting";
import EventInstantPrice, { INSTANT_COPY } from "@/components/EventInstantPrice";
import { bookInstant, fetchInstantQuote, InstantBookError, isInstantEventId, type InstantLegs, type InstantQuoteView } from "@/lib/event-instant-api";
import type { InstantLegKind, InstantVehicle } from "../../shared/event-instant-booking";
import { useMobileDesign3 } from "@/lib/use-mobile-design3";
import type { SelectedPlace } from "@/lib/selected-place";
import { TERMS_LAST_UPDATED } from "@/lib/terms";
import {
  BESPOKE_TURNSTILE_ACTION,
  EVENT_REQUEST_MAX_PASSENGERS,
  GROUP_VEHICLE_FROM_PASSENGERS,
  TURNSTILE_SITE_KEY,
} from "@/lib/bespoke-public";
import { BespokeRequestError, submitBespokeRequest } from "@/lib/belfast-events-api";
import { EVENT_PLACE_KIND_LABELS, EVENT_PLACE_KINDS, type EventPlaceKind } from "../../shared/bespoke-quote";
import type { BelfastEventPublic } from "../../shared/belfast-events";
import { formatUkDate } from "../../shared/uk-time";

const inputClass =
  "mt-1.5 block min-h-12 w-full min-w-0 rounded-xl border border-white/10 bg-white/5 px-4 py-3 text-base text-white placeholder:text-white/30 outline-none transition-colors focus:border-emerald/50 focus:ring-1 focus:ring-emerald/30";
const labelClass = "block text-sm font-semibold text-white";
const hintClass = "mt-1 block text-sm text-white/55";
const errorClass = "mt-1 block text-sm font-medium text-[#b42318]";
const cardClass = "space-y-4 rounded-2xl [&>legend+*]:clear-both border border-white/10 bg-white/[0.03] p-5 sm:p-6";
const legendClass = "float-left mb-2 w-full text-lg font-bold text-white";
export const REQUEST_CTA = "Request a Personalised Quote";

type Fields = {
  eventTitle: string;
  eventVenue: string;
  eventDate: string;
  needTo: boolean;
  needFrom: boolean;
  fromKind: EventPlaceKind;
  fromAddress: string;
  toDate: string;
  toTime: string;
  collectKind: EventPlaceKind;
  collectAddress: string;
  collectDate: string;
  collectTime: string;
  passengers: string;
  luggage: string;
  flightNumber: string;
  specialRequirements: string;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  termsAccepted: boolean;
  privacyAcknowledged: boolean;
  website: string;
};

function initialFields(event?: BelfastEventPublic | null): Fields {
  return {
    eventTitle: event?.title ?? "",
    eventVenue: event ? event.venueName : "",
    eventDate: event?.date ?? "",
    needTo: true,
    needFrom: true,
    fromKind: "hotel",
    fromAddress: "",
    toDate: event?.date ?? "",
    toTime: "",
    collectKind: "hotel",
    collectAddress: "",
    collectDate: event?.date ?? "",
    collectTime: "",
    passengers: "",
    luggage: "",
    flightNumber: "",
    specialRequirements: "",
    customerName: "",
    customerEmail: "",
    customerPhone: "",
    termsAccepted: false,
    privacyAcknowledged: false,
    website: "",
  };
}

const FIELD_ORDER = [
  "eventTitle",
  "eventVenue",
  "eventDate",
  "needLegs",
  "fromAddress",
  "toDate",
  "toTime",
  "collectAddress",
  "collectDate",
  "collectTime",
  "passengers",
  "flightNumber",
  "customerName",
  "customerEmail",
  "customerPhone",
  "termsAccepted",
  "privacyAcknowledged",
];

const PLACEHOLDERS: Record<EventPlaceKind, string> = {
  address: "Start typing the address or postcode",
  hotel: "Start typing the hotel name",
  airport: "Start typing the airport (Belfast, City or Dublin)",
};

/** The calendar day after an ISO date (collections after midnight belong to the next date). */
export function nextDay(iso: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return "";
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

function KindChips({ name, value, onChange, label }: { name: string; value: EventPlaceKind; onChange: (k: EventPlaceKind) => void; label: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-2">
      {EVENT_PLACE_KINDS.map((k) => (
        <button
          key={k}
          type="button"
          role="radio"
          aria-checked={value === k}
          data-place-kind={`${name}-${k}`}
          onClick={() => onChange(k)}
          className={`min-h-11 rounded-full border px-4 text-sm font-bold transition-colors ${
            value === k ? "border-emerald bg-emerald text-[#071c38]" : "border-white/20 bg-white/5 text-white hover:border-emerald/60"
          }`}
        >
          {EVENT_PLACE_KIND_LABELS[k]}
        </button>
      ))}
    </div>
  );
}

type Props = { event?: BelfastEventPublic | null };

export default function EventRequestForm({ event = null }: Props) {
  const uid = useId();
  const id = (name: string) => `${uid}-${name}`;
  const raceDay = event?.categoryLabel === "Race day";
  const [fields, setFields] = useState<Fields>(() => initialFields(event));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState("");
  const [token, setToken] = useState("");
  const [resetSignal, setResetSignal] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [reference, setReference] = useState<string | null>(null);
  const design3 = useMobileDesign3();
  const [placeIds, setPlaceIds] = useState<{ from: string; collect: string }>({ from: "", collect: "" });
  const successRef = useRef<HTMLDivElement>(null);

  // Instant price (only the events listed in shared/event-instant-booking.ts, and only while switched on). Anything it
  // can't price or check leaves this form exactly as it was: a personalised quotation request.
  const instantId = isInstantEventId(event?.id) ? event!.id : null;
  const [instant, setInstant] = useState<{ enabled: boolean | null; sevenSeater: string | null }>({ enabled: null, sevenSeater: null });
  const [quote, setQuote] = useState<{ key: string; view: InstantQuoteView | null } | null>(null);
  const [vehicle, setVehicle] = useState<InstantVehicle>("saloon");
  useEffect(() => {
    if (!instantId) return;
    const c = new AbortController();
    void fetchInstantQuote({ eventId: instantId }, c.signal).then((s) => {
      if (!c.signal.aborted) setInstant({ enabled: s?.enabled ?? false, sevenSeater: s?.sevenSeater ?? null });
    });
    return () => c.abort();
  }, [instantId]);

  useEffect(() => {
    if (!reference || !successRef.current) return;
    successRef.current.scrollIntoView({ behavior: "smooth", block: "center" });
    successRef.current.focus({ preventScroll: true });
  }, [reference]);

  // A listing that arrives after first render fills the event fields once.
  useEffect(() => {
    if (!event) return;
    setFields((f) => (f.eventTitle ? f : { ...f, ...initialFields(event), customerName: f.customerName }));
  }, [event]);

  const listed = Boolean(event);
  const venueText = event ? `${event.venueName}, ${event.venueArea}` : fields.eventVenue.trim();
  const venueShort = event ? event.venueName : fields.eventVenue.trim() || "the venue";
  const passengerCount = Number(fields.passengers) || 0;
  const showGroupNote = passengerCount >= GROUP_VEHICLE_FROM_PASSENGERS;
  const airportSelected = (fields.needTo && fields.fromKind === "airport") || (fields.needFrom && fields.collectKind === "airport");
  const onlineAvailable = Boolean(TURNSTILE_SITE_KEY);

  const instantLegs: InstantLegs = {
    ...(fields.needTo ? { to_event: { address: fields.fromAddress, placeId: placeIds.from, date: fields.toDate, time: fields.toTime } } : {}),
    ...(fields.needFrom ? { from_event: { address: fields.collectAddress, placeId: placeIds.collect, date: fields.collectDate, time: fields.collectTime } } : {}),
  };
  const asked = Object.values(instantLegs);
  const instantOn = Boolean(instantId) && instant.enabled !== false && !airportSelected && passengerCount <= 4 && asked.every((l) => !l.date || l.date === fields.eventDate);
  const waitingFor = !asked.length
    ? "Choose the transport you need to see your price."
    : asked.some((l) => !l.address || !l.placeId)
      ? "Choose your address from the list to see your price. If you can't find it, please WhatsApp us."
      : asked.some((l) => !l.time)
        ? "Choose your time to see your price."
        : !passengerCount
          ? "Choose how many passengers to see your price."
          : null;
  /** Eligible for a fixed price, which is still to come: the form can't be sent as a request by mistake. */
  const priceToCome = instantOn && Boolean(waitingFor);
  const quoteKey = instantOn && !waitingFor ? JSON.stringify([instantLegs, passengerCount]) : "";
  const current = quote && quote.key === quoteKey ? quote.view : null;
  const quoteLoading = Boolean(quoteKey) && quote?.key !== quoteKey;
  const bookable = instantOn && !waitingFor && current?.mode === "book" ? current.fares[vehicle] : null;
  /** A price is on its way or the time is taken: the form can't be sent as it stands. */
  const holdSubmit = instantOn && !waitingFor && (quoteLoading || current?.mode === "unavailable");
  const sevenSeaterFull = showGroupNote ? instant.sevenSeater : null;

  useEffect(() => {
    if (!quoteKey || !instantId) return;
    const c = new AbortController();
    const [legs, passengers] = JSON.parse(quoteKey) as [InstantLegs, number];
    const t = setTimeout(() => {
      void fetchInstantQuote({ eventId: instantId, passengers, legs }, c.signal).then((s) => {
        if (!c.signal.aborted) setQuote({ key: quoteKey, view: s?.enabled ? (s.quote ?? null) : null });
      });
    }, 400);
    return () => {
      clearTimeout(t);
      c.abort();
    };
  }, [quoteKey, instantId]);

  const set = <K extends keyof Fields>(key: K, value: Fields[K]) => {
    setFields((f) => ({ ...f, [key]: value }));
    if (errors[key as string]) setErrors((e) => ({ ...e, [key as string]: "" }));
  };

  const describedBy = (name: string, hint?: boolean) =>
    [hint ? id(`${name}-hint`) : "", errors[name] ? id(`${name}-error`) : ""].filter(Boolean).join(" ") || undefined;
  const err = (name: string) =>
    errors[name] ? (
      <span id={id(`${name}-error`)} className={errorClass}>
        {errors[name]}
      </span>
    ) : null;

  function clientCheck(): Record<string, string> {
    const e: Record<string, string> = {};
    const need = (key: keyof Fields, message: string) => {
      if (!String(fields[key]).trim()) e[key] = message;
    };
    if (!listed) {
      need("eventTitle", "Tell us the event.");
      need("eventVenue", "Tell us the venue.");
      need("eventDate", "Choose the event date.");
    }
    if (!fields.needTo && !fields.needFrom) e.needLegs = "Choose transport to the event, collection from it, or both.";
    if (fields.needTo) {
      need("fromAddress", "Enter where we collect you.");
      need("toDate", "Choose the date.");
      need("toTime", "Choose the pickup time.");
    }
    if (fields.needFrom) {
      need("collectAddress", "Enter where we take you after the event.");
      need("collectDate", "Choose the collection date.");
      need("collectTime", "Choose the collection time.");
    }
    need("passengers", "Choose the number of passengers.");
    need("customerName", "Enter your name.");
    need("customerEmail", "Enter your email address.");
    need("customerPhone", "Enter your phone number.");
    if (!fields.termsAccepted) e.termsAccepted = "Please accept the terms to continue.";
    if (!fields.privacyAcknowledged) e.privacyAcknowledged = "Please confirm you have read the privacy notice.";
    return e;
  }

  /** Server errors use the shared request's names; show them on the matching field here. */
  function mapServerErrors(server: Record<string, string>): Record<string, string> {
    const both = fields.needTo && fields.needFrom;
    const alias: Record<string, string> = fields.needTo
      ? {
          pickupAddress: "fromAddress",
          date: "toDate",
          time: "toTime",
          returnPickupAddress: "collectAddress",
          returnDestinationAddress: "collectAddress",
          returnDate: "collectDate",
          returnTime: "collectTime",
          pickupKind: "fromAddress",
          returnDestinationKind: "collectAddress",
        }
      : {
          destinationAddress: "collectAddress",
          date: "collectDate",
          time: "collectTime",
          destinationKind: "collectAddress",
        };
    if (!both && fields.needTo) alias.destinationAddress = "eventVenue";
    const out: Record<string, string> = {};
    for (const [key, message] of Object.entries(server)) out[alias[key] ?? key] = message;
    return out;
  }

  function focusFirst(e: Record<string, string>) {
    const first = FIELD_ORDER.find((k) => e[k]);
    if (!first) return;
    const el = document.getElementById(id(first));
    (el?.matches("input, select, textarea, button") ? el : el?.querySelector<HTMLElement>("button, input"))?.focus();
  }

  function buildPayload(): Record<string, unknown> {
    const f = fields;
    const base: Record<string, unknown> = {
      category: "event",
      customerName: f.customerName,
      customerEmail: f.customerEmail,
      customerPhone: f.customerPhone,
      passengers: Number(f.passengers),
      ...(f.luggage ? { luggage: f.luggage } : {}),
      ...(f.specialRequirements ? { specialRequirements: f.specialRequirements } : {}),
      ...(airportSelected && f.flightNumber ? { flightNumber: f.flightNumber } : {}),
      eventTitle: f.eventTitle,
      eventVenue: event ? event.venueName : f.eventVenue,
      eventDate: f.eventDate,
      groupVehicleRequested: passengerCount >= GROUP_VEHICLE_FROM_PASSENGERS,
      serviceLegs: [...(f.needTo ? ["to_event"] : []), ...(f.needFrom ? ["from_event"] : [])],
      ...(event ? { eventId: event.id } : {}),
      ...(instantId ? { waitingPolicyVersion: RACE_DAY_WAITING_VERSION } : {}),
      termsAccepted: f.termsAccepted,
      privacyAcknowledged: f.privacyAcknowledged,
      termsVersion: TERMS_LAST_UPDATED,
      turnstileToken: token,
      website: f.website,
    };
    if (f.needTo) {
      Object.assign(base, {
        pickupAddress: f.fromAddress,
        ...(placeIds.from ? { pickupPlaceId: placeIds.from } : {}),
        pickupKind: f.fromKind,
        destinationAddress: venueText,
        date: f.toDate,
        time: f.toTime,
      });
      if (f.needFrom) {
        Object.assign(base, {
          returnJourney: true,
          returnDate: f.collectDate,
          returnTime: f.collectTime,
          returnPickupAddress: venueText,
          returnDestinationAddress: f.collectAddress,
          ...(placeIds.collect ? { returnDestinationPlaceId: placeIds.collect } : {}),
          returnDestinationKind: f.collectKind,
        });
      } else {
        Object.assign(base, { returnJourney: false });
      }
    } else {
      Object.assign(base, {
        pickupAddress: venueText,
        destinationAddress: f.collectAddress,
        ...(placeIds.collect ? { destinationPlaceId: placeIds.collect } : {}),
        destinationKind: f.collectKind,
        date: f.collectDate,
        time: f.collectTime,
        returnJourney: false,
      });
    }
    return base;
  }

  /** Book and pay: the server works everything out again and opens the existing secure card page. */
  async function payNow(expectedTotalGbp: number) {
    setSubmitting(true);
    try {
      window.location.assign(await bookInstant({ ...buildPayload(), vehicle, expectedTotalGbp, legs: instantLegs }));
      return; // Stay on "Opening secure payment…" while the browser leaves.
    } catch (e) {
      const problem = e instanceof InstantBookError ? e : null;
      setFormError(problem?.message ?? "Something went wrong. No payment has been taken. Please try again.");
      if (problem?.quote) setQuote({ key: quoteKey, view: problem.quote });
      else if (problem?.code === "reservation_unavailable") setQuote(null);
      if (problem && Object.keys(problem.errors).length > 0) {
        const mapped = mapServerErrors(problem.errors);
        setErrors(mapped);
        focusFirst(mapped);
      }
      setToken("");
      setResetSignal((n) => n + 1);
    }
    setSubmitting(false);
  }

  async function onSubmit(ev: FormEvent) {
    ev.preventDefault();
    setFormError("");
    const local = clientCheck();
    if (Object.keys(local).length > 0) {
      setErrors(local);
      setFormError("Please check the highlighted fields.");
      focusFirst(local);
      return;
    }
    if (!token) {
      setFormError("Please wait for the security check to finish, then try again.");
      return;
    }
    if (sevenSeaterFull) {
      setErrors({ passengers: `${sevenSeaterFull}.` });
      setFormError("Please check the highlighted fields.");
      focusFirst({ passengers: sevenSeaterFull });
      return;
    }
    if (priceToCome) {
      setFormError(waitingFor!);
      return;
    }
    if (holdSubmit) {
      setFormError(quoteLoading ? "We're still checking your price. Please try again in a moment." : "Please choose one of the times we can offer.");
      return;
    }
    if (bookable) {
      await payNow(bookable.totalGbp);
      return;
    }
    setSubmitting(true);
    try {
      const result = await submitBespokeRequest(buildPayload());
      setReference(result.reference);
    } catch (e) {
      const problem = e instanceof BespokeRequestError ? e : null;
      setFormError(problem?.message ?? "Something went wrong. Please try again.");
      if (problem && Object.keys(problem.errors).length > 0) {
        const mapped = mapServerErrors(problem.errors);
        setErrors(mapped);
        focusFirst(mapped);
      }
      setToken("");
      setResetSignal((n) => n + 1);
    } finally {
      setSubmitting(false);
    }
  }

  if (reference) {
    return (
      <div ref={successRef} tabIndex={-1} role="status" aria-live="polite" data-event-request-received className="rounded-2xl outline-none border border-emerald/30 bg-emerald/10 p-6 sm:p-8">
        <h2 className="text-xl font-bold text-white">Request received. This is not a booking yet</h2>
        <p className="mt-3 text-base leading-relaxed text-white/75">
          Your reference is <strong className="text-white">{reference}</strong>. We&apos;ve emailed an acknowledgement to{" "}
          <strong className="text-white">{fields.customerEmail}</strong>.
        </p>
        <ol className="mt-5 space-y-2 text-sm leading-relaxed text-white/75">
          <li>1. We review your request and check availability for your dates and group.</li>
          <li>2. We email you a personal quotation with a secure link.</li>
          <li>3. Your transport is confirmed only once you accept the quotation and pay online.</li>
        </ol>
        <p className="mt-5 text-sm text-white/60">
          Questions? WhatsApp us or <a className="font-semibold text-emerald underline" href="/contact/">contact us</a> quoting {reference}.
        </p>
      </div>
    );
  }

  return (
    <form noValidate onSubmit={onSubmit} data-event-request-form className="space-y-8" aria-describedby={formError ? id("form-error") : undefined}>
      {formError ? (
        <p id={id("form-error")} role="alert" className="rounded-xl border border-red-300/60 bg-red-500/10 p-4 text-sm font-medium text-[#b42318]">
          {formError}
        </p>
      ) : null}

      <fieldset className={cardClass}>
        <legend className={legendClass}>Your event</legend>
        {listed && event ? (
          <div className="rounded-xl border border-emerald/30 bg-emerald/10 p-4" data-event-summary>
            <p className="text-xs font-semibold uppercase tracking-wider text-emerald">{event.categoryLabel}</p>
            <p className="mt-1 text-lg font-bold text-white">{event.title}</p>
            <p className="mt-1 text-sm text-white/70">
              {event.venueName} · {formatUkDate(event.date)}
              {event.startTime ? ` · starts ${event.startTime}` : ""}
            </p>
          </div>
        ) : (
          <>
            <div>
              <label className={labelClass} htmlFor={id("eventTitle")}>Event</label>
              <input id={id("eventTitle")} className={inputClass} value={fields.eventTitle} maxLength={200} placeholder="e.g. concert, match or show name" onChange={(e) => set("eventTitle", e.target.value)} aria-invalid={Boolean(errors.eventTitle)} aria-describedby={describedBy("eventTitle")} />
              {err("eventTitle")}
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label className={labelClass} htmlFor={id("eventVenue")}>Venue</label>
                <input id={id("eventVenue")} className={inputClass} value={fields.eventVenue} maxLength={200} placeholder="e.g. The SSE Arena, Belfast" onChange={(e) => set("eventVenue", e.target.value)} aria-invalid={Boolean(errors.eventVenue)} aria-describedby={describedBy("eventVenue")} />
                {err("eventVenue")}
              </div>
              <div>
                <ScheduleField
                  id={id("eventDate")}
                  kind="date"
                  label="Event date"
                  value={fields.eventDate}
                  onChange={(v) => {
                    setFields((f) => ({ ...f, eventDate: v, toDate: f.toDate || v, collectDate: f.collectDate || v }));
                    if (errors.eventDate) setErrors((e) => ({ ...e, eventDate: "" }));
                  }}
                  design3={design3}
                  invalid={Boolean(errors.eventDate)}
                  describedBy={describedBy("eventDate")}
                />
                {err("eventDate")}
              </div>
            </div>
          </>
        )}
        {errors.eventId ? <span className={errorClass} role="alert">{errors.eventId}</span> : null}
      </fieldset>

      <fieldset className={cardClass}>
        <legend className={legendClass}>What do you need?</legend>
        <div id={id("needLegs")} className="grid gap-3 sm:grid-cols-2">
          <label className="flex min-h-12 items-center gap-3 rounded-xl border border-white/10 bg-white/5 px-4 text-base text-white">
            <input type="checkbox" className="h-5 w-5 shrink-0 accent-emerald" checked={fields.needTo} onChange={(e) => set("needTo", e.target.checked)} />
            {raceDay ? "Transport to the races" : "Transport to the event"}
          </label>
          <label className="flex min-h-12 items-center gap-3 rounded-xl border border-white/10 bg-white/5 px-4 text-base text-white">
            <input type="checkbox" className="h-5 w-5 shrink-0 accent-emerald" checked={fields.needFrom} onChange={(e) => set("needFrom", e.target.checked)} />
            {raceDay ? "Collection after the races" : "Collection after the event"}
          </label>
        </div>
        {err("needLegs")}
        <span className={hintClass}>Choose one or both. The two journeys can start and end at different places.</span>
      </fieldset>

      {fields.needTo ? (
        <fieldset className={cardClass} data-leg="to-event">
          <legend className={legendClass}>Getting to {venueShort}</legend>
          <div>
            <span className={labelClass}>We collect you from</span>
            <div className="mt-2">
              <KindChips name="from" value={fields.fromKind} onChange={(k) => set("fromKind", k)} label="Where we collect you from" />
            </div>
          </div>
          <AddressInput
            id={id("fromAddress")}
            name="fromAddress"
            label={EVENT_PLACE_KIND_LABELS[fields.fromKind]}
            placeholder={PLACEHOLDERS[fields.fromKind]}
            value={fields.fromAddress}
            onChange={(value) => {
              set("fromAddress", value.slice(0, 300));
              setPlaceIds((ids) => (ids.from ? { ...ids, from: "" } : ids));
            }}
            onSelectPlace={(place: SelectedPlace) => setPlaceIds((ids) => ({ ...ids, from: place.placeId || "" }))}
            selectionError={errors.fromAddress || undefined}
            reserveHelperSpace={false}
          />
          <p className="rounded-xl border border-white/10 bg-white/5 px-4 py-3 text-sm text-white/80">
            <span className="font-semibold text-white">Drop-off:</span> {venueText || "the venue"}
          </p>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <ScheduleField id={id("toDate")} kind="date" label="Pickup date" value={fields.toDate} onChange={(v) => set("toDate", v)} design3={design3} invalid={Boolean(errors.toDate)} describedBy={describedBy("toDate")} />
              {err("toDate")}
            </div>
            <div>
              <ScheduleField id={id("toTime")} kind="time" label="Pickup time" value={fields.toTime} onChange={(v) => set("toTime", v)} design3={design3} invalid={Boolean(errors.toTime)} describedBy={describedBy("toTime")} />
              {err("toTime")}
            </div>
          </div>
        </fieldset>
      ) : null}

      {fields.needFrom ? (
        <fieldset className={cardClass} data-leg="from-event">
          <legend className={legendClass}>Collection from {venueShort}</legend>
          <p className="rounded-xl border border-white/10 bg-white/5 px-4 py-3 text-sm text-white/80">
            <span className="font-semibold text-white">Pickup:</span> {venueText || "the venue"}
          </p>
          <div>
            <span className={labelClass}>We take you to</span>
            <div className="mt-2">
              <KindChips name="collect" value={fields.collectKind} onChange={(k) => set("collectKind", k)} label="Where we take you after the event" />
            </div>
          </div>
          <AddressInput
            id={id("collectAddress")}
            name="collectAddress"
            label={EVENT_PLACE_KIND_LABELS[fields.collectKind]}
            placeholder={PLACEHOLDERS[fields.collectKind]}
            value={fields.collectAddress}
            onChange={(value) => {
              set("collectAddress", value.slice(0, 300));
              setPlaceIds((ids) => (ids.collect ? { ...ids, collect: "" } : ids));
            }}
            onSelectPlace={(place: SelectedPlace) => setPlaceIds((ids) => ({ ...ids, collect: place.placeId || "" }))}
            selectionError={errors.collectAddress || undefined}
            reserveHelperSpace={false}
          />
          <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Collection day">
            <button
              type="button"
              data-collect-day="event-night"
              aria-pressed={Boolean(fields.eventDate) && fields.collectDate === fields.eventDate}
              disabled={!fields.eventDate}
              onClick={() => set("collectDate", fields.eventDate)}
              className={`min-h-11 rounded-full border px-4 text-sm font-bold ${fields.eventDate && fields.collectDate === fields.eventDate ? "border-emerald bg-emerald text-[#071c38]" : "border-white/20 bg-white/5 text-white"} disabled:opacity-50`}
            >
              {raceDay ? "Race day" : "Event night"}{fields.eventDate ? ` (${formatUkDate(fields.eventDate)})` : ""}
            </button>
            {!raceDay ? (
            <button
              type="button"
              data-collect-day="after-midnight"
              aria-pressed={Boolean(fields.eventDate) && fields.collectDate === nextDay(fields.eventDate)}
              disabled={!fields.eventDate}
              onClick={() => set("collectDate", nextDay(fields.eventDate))}
              className={`min-h-11 rounded-full border px-4 text-sm font-bold ${fields.eventDate && fields.collectDate === nextDay(fields.eventDate) ? "border-emerald bg-emerald text-[#071c38]" : "border-white/20 bg-white/5 text-white"} disabled:opacity-50`}
            >
              After midnight{fields.eventDate ? ` (${formatUkDate(nextDay(fields.eventDate))})` : ""}
            </button>
            ) : null}
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <ScheduleField id={id("collectDate")} kind="date" label="Collection date" value={fields.collectDate} onChange={(v) => set("collectDate", v)} design3={design3} invalid={Boolean(errors.collectDate)} describedBy={describedBy("collectDate")} />
              {err("collectDate")}
            </div>
            <div>
              <ScheduleField id={id("collectTime")} kind="time" label="Collection time" value={fields.collectTime} onChange={(v) => set("collectTime", v)} design3={design3} invalid={Boolean(errors.collectTime)} describedBy={describedBy("collectTime", true)} />
              <span id={id("collectTime-hint")} className={hintClass}>
                {instantId ? "Choose a time after the last race, when you will be ready to leave." : raceDay ? "Choose a time after the last race. Your best guess is fine; we agree the exact meeting point and time with you." : "After midnight? Use the next day’s date. Your best guess is fine; we agree the exact meeting point and time with you."}
              </span>
              {err("collectTime")}
            </div>
          </div>
          {instantId ? (
            <p className="rounded-xl border border-amber-300/30 bg-amber-400/10 p-4 text-sm font-semibold leading-relaxed text-white" role="note" data-race-day-waiting-reminder>
              Your driver waits a maximum of 10 minutes. Please choose a time you will be ready to leave.
            </p>
          ) : null}
        </fieldset>
      ) : null}

      <fieldset className={cardClass}>
        <legend className={legendClass}>Your group</legend>
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label className={labelClass} htmlFor={id("passengers")}>Passengers</label>
            <select id={id("passengers")} className={inputClass} value={fields.passengers} onChange={(e) => set("passengers", e.target.value)} aria-invalid={Boolean(errors.passengers)} aria-describedby={describedBy("passengers", true)}>
              <option value="">Choose…</option>
              {Array.from({ length: EVENT_REQUEST_MAX_PASSENGERS }, (_, i) => i + 1).map((n) => (
                <option key={n} value={String(n)}>{n}</option>
              ))}
            </select>
            <span id={id("passengers-hint")} className={hintClass}>Up to {EVENT_REQUEST_MAX_PASSENGERS}. For 8 or more, please contact us.</span>
            {err("passengers")}
          </div>
          {airportSelected ? (
            <div>
              <label className={labelClass} htmlFor={id("flightNumber")}>Flight number (optional)</label>
              <input id={id("flightNumber")} className={inputClass} value={fields.flightNumber} maxLength={10} placeholder="e.g. BA1426" autoCapitalize="characters" onChange={(e) => set("flightNumber", e.target.value)} aria-invalid={Boolean(errors.flightNumber)} aria-describedby={describedBy("flightNumber")} />
              {err("flightNumber")}
            </div>
          ) : null}
        </div>
        {sevenSeaterFull ? (
          <div className="rounded-xl border border-amber-300/30 bg-amber-400/10 p-4" role="status" data-seven-seater-full>
            <p className="text-sm font-semibold text-white">{sevenSeaterFull}</p>
            <p className="mt-1 text-sm leading-relaxed text-white/75">Our Saloon and Estate carry up to 4 passengers.</p>
          </div>
        ) : showGroupNote ? (
          <div className="rounded-xl border border-amber-300/30 bg-amber-400/10 p-4" role="note" data-group-note>
            <p className="text-sm font-semibold text-white">Group transport, subject to availability</p>
            <p className="mt-1 text-sm leading-relaxed text-white/75">
              Groups of {GROUP_VEHICLE_FROM_PASSENGERS}–{EVENT_REQUEST_MAX_PASSENGERS} can request a larger vehicle. It is subject to availability, and we confirm the vehicle in your quotation before you pay.
            </p>
          </div>
        ) : null}
        <div>
          <label className={labelClass} htmlFor={id("luggage")}>Bags or anything we should carry (optional)</label>
          <input id={id("luggage")} className={inputClass} value={fields.luggage} maxLength={300} placeholder="e.g. a folding wheelchair" onChange={(e) => set("luggage", e.target.value)} />
        </div>
        <div>
          <label className={labelClass} htmlFor={id("specialRequirements")}>Anything else we should know (optional)</label>
          <textarea id={id("specialRequirements")} className={`${inputClass} min-h-28 resize-y`} value={fields.specialRequirements} maxLength={1000} placeholder="e.g. accessibility needs, child seats, a preferred meeting point" onChange={(e) => set("specialRequirements", e.target.value)} />
        </div>
      </fieldset>

      {instantOn ? (
        <EventInstantPrice
          card={cardClass}
          legend={legendClass}
          loading={quoteLoading}
          quote={current}
          waitingFor={waitingFor}
          vehicle={vehicle}
          onVehicle={setVehicle}
          onTime={(leg: InstantLegKind, time: string) => set(leg === "to_event" ? "toTime" : "collectTime", time)}
          date={fields.eventDate}
        />
      ) : null}

      <fieldset className={cardClass}>
        <legend className={legendClass}>Your details</legend>
        <div>
          <label className={labelClass} htmlFor={id("customerName")}>Full name</label>
          <input id={id("customerName")} className={inputClass} value={fields.customerName} maxLength={100} autoComplete="name" onChange={(e) => set("customerName", e.target.value)} aria-invalid={Boolean(errors.customerName)} aria-describedby={describedBy("customerName")} />
          {err("customerName")}
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label className={labelClass} htmlFor={id("customerEmail")}>Email</label>
            <input id={id("customerEmail")} type="email" inputMode="email" className={inputClass} value={fields.customerEmail} maxLength={254} autoComplete="email" onChange={(e) => set("customerEmail", e.target.value)} aria-invalid={Boolean(errors.customerEmail)} aria-describedby={describedBy("customerEmail")} />
            {err("customerEmail")}
          </div>
          <div>
            <label className={labelClass} htmlFor={id("customerPhone")}>Mobile number</label>
            <input id={id("customerPhone")} type="tel" inputMode="tel" className={inputClass} value={fields.customerPhone} maxLength={30} autoComplete="tel" onChange={(e) => set("customerPhone", e.target.value)} aria-invalid={Boolean(errors.customerPhone)} aria-describedby={describedBy("customerPhone")} />
            {err("customerPhone")}
          </div>
        </div>
        <div aria-hidden="true" className="absolute left-[-10000px] h-px w-px overflow-hidden">
          <label>
            Website
            <input tabIndex={-1} autoComplete="off" value={fields.website} onChange={(e) => set("website", e.target.value)} />
          </label>
        </div>
        <label className="flex min-h-11 items-start gap-3 text-sm leading-relaxed text-white/80" htmlFor={id("termsAccepted")}>
          <input id={id("termsAccepted")} type="checkbox" className="mt-0.5 h-5 w-5 shrink-0 accent-emerald" checked={fields.termsAccepted} onChange={(e) => set("termsAccepted", e.target.checked)} aria-invalid={Boolean(errors.termsAccepted)} aria-describedby={describedBy("termsAccepted")} />
          <span>
            {instantId ? "I accept the 10-minute waiting policy, the " : "I accept the "}<Link href="/terms/" className="text-emerald underline" target="_blank">terms</Link> and{" "}
            <Link href="/cancellation/" className="text-emerald underline" target="_blank">cancellation policy</Link>.
          </span>
        </label>
        {err("termsAccepted")}
        <label className="flex min-h-11 items-start gap-3 text-sm leading-relaxed text-white/80" htmlFor={id("privacyAcknowledged")}>
          <input id={id("privacyAcknowledged")} type="checkbox" className="mt-0.5 h-5 w-5 shrink-0 accent-emerald" checked={fields.privacyAcknowledged} onChange={(e) => set("privacyAcknowledged", e.target.checked)} aria-invalid={Boolean(errors.privacyAcknowledged)} aria-describedby={describedBy("privacyAcknowledged")} />
          <span>
            I have read the <Link href="/privacy/" className="text-emerald underline" target="_blank">privacy notice</Link>. {bookable || priceToCome || holdSubmit ? "We use your details only to arrange this journey." : "We use your details only to reply to this request."}
          </span>
        </label>
        {err("privacyAcknowledged")}
      </fieldset>

      <div className="space-y-4">
        {instantId ? <RaceDayWaitingPolicy afterRaces={fields.needFrom} /> : null}
        <TurnstileWidget siteKey={TURNSTILE_SITE_KEY} action={BESPOKE_TURNSTILE_ACTION} onToken={setToken} resetSignal={resetSignal} />
        <button
          type="submit"
          disabled={submitting || !onlineAvailable || holdSubmit || Boolean(sevenSeaterFull)}
          data-event-request-submit
          className="inline-flex min-h-12 w-full items-center justify-center rounded-full bg-[#2fbf4a] px-6 py-3 text-base font-extrabold text-[#071c38] [-webkit-text-fill-color:#071c38] transition-colors hover:bg-[#28a842] disabled:opacity-60 sm:w-auto"
        >
          {bookable ? (submitting ? "Opening secure payment…" : `Book and pay £${bookable.totalGbp.toFixed(2).replace(/\.00$/, "")}`) : sevenSeaterFull ? INSTANT_COPY.sevenSeaterFull : priceToCome ? INSTANT_COPY.seePrice : holdSubmit ? (quoteLoading ? INSTANT_COPY.checking : INSTANT_COPY.chooseTime) : submitting ? "Sending your request…" : REQUEST_CTA}
        </button>
        <p className="text-sm text-white/55">
          {bookable
            ? "You pay securely by card on the next page. Your booking is confirmed once your payment is complete."
            : sevenSeaterFull
              ? INSTANT_COPY.sevenSeaterHelp
              : priceToCome || holdSubmit
              ? INSTANT_COPY.help
            : "No payment now and no booking yet. We reply with a personal quotation; your transport is confirmed only when you accept it and pay online."}
        </p>
      </div>
    </form>
  );
}
