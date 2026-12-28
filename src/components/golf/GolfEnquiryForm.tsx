"use client";

/**
 * Golf enquiry tool (master implementation plan, 6 Dec 2026): three steps —
 * 1 Your trip, 2 Your party and luggage, 3 Your details — for one journey, a return
 * or several days. The browser only helps the customer; the Worker validates
 * everything again (shared/golf-enquiry.ts), checks Turnstile and rate limits, and
 * never prices anything. The owner sends a personalised quote.
 */
import Link from "next/link";
import { useEffect, useId, useMemo, useState, type FormEvent, type ReactNode } from "react";
import TurnstileWidget from "@/components/TurnstileWidget";
import { BESPOKE_TURNSTILE_ACTION, TURNSTILE_SITE_KEY } from "@/lib/bespoke-public";
import { GOLF_ENQUIRY_ANCHOR, GOLF_ENQUIRY_EMAIL, GOLF_ENQUIRY_FORM_ENABLED, GOLF_SEVERAL_DAYS_ENABLED } from "@/lib/golf-config";
import { GolfEnquiryError, submitGolfEnquiry } from "@/lib/golf-api";
import { captureGolfPartnerTag, golfSourceFields } from "@/lib/golf-referral";
import { reportGolfEnquiry } from "@/lib/golf-tracking";
import { TERMS_LAST_UPDATED } from "@/lib/terms";
import {
  GOLF_AIRPORTS,
  GOLF_COURSES,
  GOLF_MAX_ACCOMMODATIONS,
  GOLF_MAX_PASSENGERS,
  GOLF_MAX_ROUNDS,
  GOLF_PHONE_REGIONS,
  GOLF_REFERRAL_SOURCES,
  type GolfCourseId,
  type GolfRequestType,
} from "../../../shared/golf-enquiry";
import s from "./GolfEnquiryForm.module.css";

type Round = { courseId: string; courseOther: string; date: string; teeOffTime: string; returnCollectionTime: string };
type Stay = { name: string; address: string };

const EMPTY_ROUND: Round = { courseId: "", courseOther: "", date: "", teeOffTime: "", returnCollectionTime: "" };
const COUNT_OPTIONS = Array.from({ length: GOLF_MAX_PASSENGERS + 1 }, (_, i) => i);
const BAG_OPTIONS = Array.from({ length: 25 }, (_, i) => i);

const TYPES: Array<{ id: GolfRequestType; label: string }> = [
  { id: "one_journey", label: "One journey" },
  { id: "return", label: "Return" },
  ...(GOLF_SEVERAL_DAYS_ENABLED ? [{ id: "several_days" as const, label: "Several days" }] : []),
];

const FROM_OPTIONS = [
  { id: "airport_dub", label: "Dublin Airport" },
  { id: "airport_bfs", label: "Belfast International" },
  { id: "airport_bhd", label: "Belfast City" },
  { id: "accommodation", label: "Our accommodation" },
  { id: "course", label: "A golf course" },
];
const TO_OPTIONS = [
  { id: "accommodation", label: "Our accommodation" },
  { id: "course", label: "A golf course" },
  { id: "airport_dub", label: "Dublin Airport" },
  { id: "airport_bfs", label: "Belfast International" },
  { id: "airport_bhd", label: "Belfast City" },
];

function todayIso(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date());
}

function Field({
  label,
  error,
  hint,
  children,
  htmlFor,
}: {
  label: string;
  error?: string;
  hint?: string;
  children: ReactNode;
  htmlFor: string;
}) {
  return (
    <div className={s.field}>
      <label htmlFor={htmlFor}>{label}</label>
      {children}
      {hint ? <span className={s.hint}>{hint}</span> : null}
      {error ? (
        <span className={s.error} role="alert">
          {error}
        </span>
      ) : null}
    </div>
  );
}

/**
 * `presetCourseId` (golf course landing pages, 28 Dec 2026): the course is already chosen in the
 * course field and in the first round. The customer can still change it.
 */
export default function GolfEnquiryForm({ presetCourseId }: { presetCourseId?: GolfCourseId } = {}) {
  const uid = useId().replace(/:/g, "");
  const id = (name: string) => `golf-${uid}-${name}`;
  const today = useMemo(todayIso, []);

  const [type, setType] = useState<GolfRequestType>("one_journey");
  const [step, setStep] = useState(1);
  // One journey / return
  const [collectFrom, setCollectFrom] = useState("");
  const [takeTo, setTakeTo] = useState("");
  const [journeyDate, setJourneyDate] = useState("");
  const [journeyTime, setJourneyTime] = useState("");
  const [flightNumber, setFlightNumber] = useState("");
  const [stay, setStay] = useState<Stay>({ name: "", address: "" });
  const [courseId, setCourseId] = useState<string>(presetCourseId ?? "");
  const [courseOther, setCourseOther] = useState("");
  const [returnDate, setReturnDate] = useState("");
  const [returnTime, setReturnTime] = useState("");
  // Several days
  const [arrivalDate, setArrivalDate] = useState("");
  const [departureDate, setDepartureDate] = useState("");
  const [arrivalAirport, setArrivalAirport] = useState("");
  const [arrivalFlight, setArrivalFlight] = useState("");
  const [stays, setStays] = useState<Stay[]>([{ name: "", address: "" }]);
  const [rounds, setRounds] = useState<Round[]>([{ ...EMPTY_ROUND, courseId: presetCourseId ?? "" }]);
  const [notes, setNotes] = useState("");
  // Party
  const [golfers, setGolfers] = useState("");
  const [others, setOthers] = useState("0");
  const [golfBags, setGolfBags] = useState("");
  const [suitcases, setSuitcases] = useState("");
  const [vehicle, setVehicle] = useState("none");
  // Details
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [region, setRegion] = useState("");
  const [phone, setPhone] = useState("");
  const [source, setSource] = useState("");
  const [referredBy, setReferredBy] = useState("");
  const [terms, setTerms] = useState(false);
  const [website, setWebsite] = useState("");
  const [token, setToken] = useState("");
  const [resetSignal, setResetSignal] = useState(0);

  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState("");
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState<string | null>(null);

  useEffect(() => {
    captureGolfPartnerTag();
  }, []);

  const touchesAirport = collectFrom.startsWith("airport_") || takeTo.startsWith("airport_");
  const fromAirport = collectFrom.startsWith("airport_");
  const needsStay = collectFrom === "accommodation" || takeTo === "accommodation";
  const needsCourse = collectFrom === "course" || takeTo === "course";
  const onlineReady = GOLF_ENQUIRY_FORM_ENABLED && Boolean(TURNSTILE_SITE_KEY);

  function stepErrors(n: number): Record<string, string> {
    const e: Record<string, string> = {};
    if (n === 1) {
      if (type === "several_days") {
        if (!arrivalDate) e.arrivalDate = "Enter your arrival date.";
        if (!departureDate) e.departureDate = "Enter your departure date.";
        else if (arrivalDate && departureDate < arrivalDate) e.departureDate = "Departure must be on or after arrival.";
        if (!arrivalAirport) e.arrivalAirport = "Choose where you arrive.";
        if (!stays.some((x) => x.name.trim() && x.address.trim().length >= 5)) e["accommodations.0"] = "Enter where you are staying.";
        rounds.forEach((r, i) => {
          if (!r.courseId) e[`rounds.${i}.courseId`] = "Choose the course.";
          if (r.courseId === "other" && !r.courseOther.trim()) e[`rounds.${i}.courseOther`] = "Enter the course name.";
          if (!r.date) e[`rounds.${i}.date`] = "Enter the date.";
          if (!r.teeOffTime) e[`rounds.${i}.teeOffTime`] = "Enter the tee-off time.";
        });
      } else {
        if (!collectFrom) e.collectFrom = "Choose where we collect you.";
        if (!takeTo) e.takeTo = "Choose where we take you.";
        if (!journeyDate) e.journeyDate = "Enter the date.";
        if (!journeyTime) e.journeyTime = "Enter the time.";
        if (needsStay && !stay.name.trim()) e.accommodationName = "Enter the accommodation name.";
        if (needsStay && stay.address.trim().length < 5) e.accommodationAddress = "Enter the full address.";
        if (needsCourse && !courseId) e.courseId = "Choose the golf course.";
        if (needsCourse && courseId === "other" && !courseOther.trim()) e.courseOther = "Enter the course name.";
        if (type === "return" && !returnDate) e.returnDate = "Enter the return date.";
        if (type === "return" && !returnTime) e.returnTime = "Enter the return time.";
      }
    }
    if (n === 2) {
      const total = Number(golfers || 0) + Number(others || 0);
      if (golfers === "") e.golfers = "Choose the number of golfers.";
      else if (total < 1) e.golfers = "Enter at least one passenger.";
      else if (total > GOLF_MAX_PASSENGERS) e.golfers = `For more than ${GOLF_MAX_PASSENGERS} passengers, please email us.`;
      if (golfBags === "") e.golfBags = "Choose the number of golf travel bags.";
      if (suitcases === "") e.suitcases = "Choose the number of suitcases.";
    }
    if (n === 3) {
      if (name.trim().length < 2) e.customerName = "Enter your full name.";
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) e.customerEmail = "Enter a valid email address.";
      if (!region) e.phoneRegion = "Choose your country or region.";
      if (phone.replace(/\D/g, "").length < 6) e.phoneNumber = "Enter your contact number.";
      if (!terms) e.termsAccepted = "Please accept the Terms & Conditions.";
    }
    return e;
  }

  function stepOfError(key: string): number {
    if (/^(customer|phone|termsAccepted|referr|turnstile)/.test(key)) return 3;
    if (/^(golfers|otherPassengers|golfBags|suitcases|vehicle)/.test(key)) return 2;
    return 1;
  }

  function goTo(next: number) {
    if (next > step) {
      const e = stepErrors(step);
      setErrors(e);
      if (Object.keys(e).length) return;
    }
    setErrors({});
    setStep(next);
    if (typeof document !== "undefined") {
      document.getElementById(GOLF_ENQUIRY_ANCHOR)?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }

  async function submit(ev: FormEvent) {
    ev.preventDefault();
    if (step < 3) return goTo(step + 1);
    const e = stepErrors(3);
    setErrors(e);
    if (Object.keys(e).length) return;
    if (!token) {
      setFormError("Please wait for the security check to finish, then send again.");
      return;
    }
    setSending(true);
    setFormError("");
    const payload: Record<string, unknown> = {
      golfRequestType: type,
      golfers,
      otherPassengers: others,
      golfBags,
      suitcases,
      vehiclePreference: vehicle,
      itineraryNotes: notes,
      customerName: name,
      customerEmail: email,
      phoneRegion: region,
      phoneNumber: phone,
      ...(source ? { referralSource: source } : {}),
      ...(referredBy.trim() ? { referredBy } : {}),
      ...golfSourceFields(),
      termsAccepted: terms,
      termsVersion: TERMS_LAST_UPDATED,
      turnstileToken: token,
      website,
    };
    if (type === "several_days") {
      Object.assign(payload, {
        arrivalDate,
        departureDate,
        arrivalAirport,
        ...(arrivalAirport !== "none" && arrivalFlight ? { arrivalFlightNumber: arrivalFlight } : {}),
        accommodations: stays.filter((x) => x.name.trim() || x.address.trim()),
        rounds: rounds.map((r) => ({
          courseId: r.courseId,
          ...(r.courseId === "other" ? { courseOther: r.courseOther } : {}),
          date: r.date,
          teeOffTime: r.teeOffTime,
          ...(r.returnCollectionTime ? { returnCollectionTime: r.returnCollectionTime } : {}),
        })),
      });
    } else {
      Object.assign(payload, {
        collectFrom,
        takeTo,
        journeyDate,
        journeyTime,
        ...(touchesAirport && flightNumber ? { flightNumber } : {}),
        ...(needsStay ? { accommodationName: stay.name, accommodationAddress: stay.address } : {}),
        ...(needsCourse ? { courseId, ...(courseId === "other" ? { courseOther } : {}) } : {}),
        ...(type === "return" ? { returnDate, returnTime } : {}),
      });
    }
    try {
      const result = await submitGolfEnquiry(payload);
      reportGolfEnquiry(result.conversion);
      setSent(result.reference);
      document.getElementById(GOLF_ENQUIRY_ANCHOR)?.scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (error) {
      const err = error instanceof GolfEnquiryError ? error : new GolfEnquiryError("Something went wrong. Please try again.", 0);
      setErrors(err.errors);
      setFormError(err.message);
      const keys = Object.keys(err.errors);
      if (keys.length) setStep(Math.min(...keys.map(stepOfError)));
      setToken("");
      setResetSignal((n) => n + 1);
    } finally {
      setSending(false);
    }
  }

  const presetCourse = presetCourseId ? GOLF_COURSES.find((c) => c.id === presetCourseId)?.label : undefined;
  const heading = (
    <div className="flex max-w-[720px] flex-col gap-2.5">
      <p className={s.eyebrow}>Golf enquiry · personalised quote</p>
      <h2 className={`${s.title} golf-display`}>Plan your golf transportation</h2>
      <p className={s.lead}>
        One journey, a return, or every journey of a golf trip. Tell us what you need and we will reply with a personalised quote.
        Sending an enquiry costs nothing and books nothing.
      </p>
      {presetCourse ? (
        <p className={s.hint} data-golf-preset-course={presetCourseId}>
          Course: <strong>{presetCourse}</strong>. It is already chosen in the course field, and you can change it.
        </p>
      ) : null}
    </div>
  );

  if (!onlineReady) {
    const subject = encodeURIComponent("Golf transfer enquiry");
    const body = encodeURIComponent(
      `Hello,\n\nPlease send a personalised quote for our golf transportation.\n\nDates:\nAirport and flight (if arriving by air):\nAccommodation:\nCourses and tee-off times:${presetCourse ? ` ${presetCourse}` : ""}\nGolfers and other passengers:\nGolf travel bags:\nSuitcases:\nName and contact number:\n`,
    );
    return (
      <div className={s.form}>
        {heading}
        <div className={s.notice}>
          <strong>Email us your plan</strong>
          <span>
            Send your dates, courses, accommodation, party and luggage, and we will reply with a personalised quote. Nothing is booked
            or charged until you accept your quote.
          </span>
        </div>
        <div className={s.actions}>
          <a className={s.btn} style={{ display: "inline-flex", alignItems: "center", textDecoration: "none" }} href={`mailto:${GOLF_ENQUIRY_EMAIL}?subject=${subject}&body=${body}`}>
            Email my golf enquiry
          </a>
        </div>
      </div>
    );
  }

  if (sent) {
    return (
      <div className={s.form} aria-live="polite">
        <div className="flex flex-col gap-2.5">
          <p className={s.eyebrow}>Golf enquiry · sent</p>
          <h2 className={`${s.title} golf-display`}>Thank you</h2>
          <p className={s.lead}>
            Your golf request has been sent. Your reference is <span className={s.ref}>{sent}</span>.
          </p>
        </div>
        <ol className={s.sentList}>
          <li>
            <span>1</span>
            <span>You receive an email confirming we have your enquiry.</span>
          </li>
          <li>
            <span>2</span>
            <span>We check what is available and email your personalised quote.</span>
          </li>
          <li>
            <span>3</span>
            <span>Nothing is booked or charged until you accept your quote. Payment is by bank transfer, or cash where agreed.</span>
          </li>
        </ol>
      </div>
    );
  }

  const stepLabels = ["Your trip", "Your party", "Your details"];

  return (
    <form className={s.form} onSubmit={submit} noValidate aria-describedby={formError ? id("form-error") : undefined}>
      {heading}

      <ol className={s.steps} aria-label="Enquiry steps">
        {stepLabels.map((label, i) => (
          <li key={label} className={step === i + 1 ? s.stepOn : undefined} aria-current={step === i + 1 ? "step" : undefined}>
            <span className={s.stepNum}>{i + 1}</span>
            {label}
          </li>
        ))}
      </ol>

      {formError ? (
        <p id={id("form-error")} className={s.formError} role="alert">
          {formError}
        </p>
      ) : null}

      {step === 1 ? (
        <div className={s.group}>
          <div role="group" aria-label="What do you need?" className={s.segmented}>
            {TYPES.map((t) => (
              <button
                key={t.id}
                type="button"
                className={s.segment}
                aria-pressed={type === t.id}
                onClick={() => {
                  setType(t.id);
                  setErrors({});
                }}
              >
                {t.label}
              </button>
            ))}
          </div>

          {type !== "several_days" ? (
            <>
              <div className={s.pair}>
                <Field label="Collect us from" htmlFor={id("from")} error={errors.collectFrom}>
                  <select id={id("from")} className={`${s.control} ${s.select}`} value={collectFrom} onChange={(e) => setCollectFrom(e.target.value)} aria-invalid={Boolean(errors.collectFrom)}>
                    <option value="">Choose…</option>
                    {FROM_OPTIONS.map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Take us to" htmlFor={id("to")} error={errors.takeTo}>
                  <select id={id("to")} className={`${s.control} ${s.select}`} value={takeTo} onChange={(e) => setTakeTo(e.target.value)} aria-invalid={Boolean(errors.takeTo)}>
                    <option value="">Choose…</option>
                    {TO_OPTIONS.map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
              <div className={s.pair}>
                <Field label={fromAirport ? "Arrival date" : "Date"} htmlFor={id("date")} error={errors.journeyDate}>
                  <input id={id("date")} type="date" min={today} className={s.control} value={journeyDate} onChange={(e) => setJourneyDate(e.target.value)} aria-invalid={Boolean(errors.journeyDate)} />
                </Field>
                <Field label={fromAirport ? "Arrival time" : "Pickup time"} htmlFor={id("time")} error={errors.journeyTime}>
                  <input id={id("time")} type="time" className={s.control} value={journeyTime} onChange={(e) => setJourneyTime(e.target.value)} aria-invalid={Boolean(errors.journeyTime)} />
                </Field>
              </div>
              {touchesAirport ? (
                <Field label="Flight number" htmlFor={id("flight")} error={errors.flightNumber} hint="Optional. We monitor arriving flights.">
                  <input id={id("flight")} className={s.control} value={flightNumber} onChange={(e) => setFlightNumber(e.target.value)} autoCapitalize="characters" placeholder="e.g. EI 3256" />
                </Field>
              ) : null}
              {needsStay ? (
                <div className={s.details}>
                  <Field label="Accommodation name" htmlFor={id("stay-name")} error={errors.accommodationName}>
                    <input id={id("stay-name")} className={s.control} value={stay.name} onChange={(e) => setStay({ ...stay, name: e.target.value })} aria-invalid={Boolean(errors.accommodationName)} />
                  </Field>
                  <Field label="Accommodation address" htmlFor={id("stay-addr")} error={errors.accommodationAddress}>
                    <input id={id("stay-addr")} className={s.control} value={stay.address} onChange={(e) => setStay({ ...stay, address: e.target.value })} autoComplete="off" aria-invalid={Boolean(errors.accommodationAddress)} />
                  </Field>
                </div>
              ) : null}
              {needsCourse ? (
                <div className={s.details}>
                  <Field label="Golf course" htmlFor={id("course")} error={errors.courseId}>
                    <select id={id("course")} className={`${s.control} ${s.select}`} value={courseId} onChange={(e) => setCourseId(e.target.value)} aria-invalid={Boolean(errors.courseId)}>
                      <option value="">Choose…</option>
                      {GOLF_COURSES.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.label}
                        </option>
                      ))}
                    </select>
                  </Field>
                  {courseId === "other" ? (
                    <Field label="Course name" htmlFor={id("course-other")} error={errors.courseOther}>
                      <input id={id("course-other")} className={s.control} value={courseOther} onChange={(e) => setCourseOther(e.target.value)} />
                    </Field>
                  ) : null}
                </div>
              ) : null}
              {type === "return" ? (
                <div className={s.pair}>
                  <Field label="Return date" htmlFor={id("rdate")} error={errors.returnDate}>
                    <input id={id("rdate")} type="date" min={journeyDate || today} className={s.control} value={returnDate} onChange={(e) => setReturnDate(e.target.value)} aria-invalid={Boolean(errors.returnDate)} />
                  </Field>
                  <Field label="Return time" htmlFor={id("rtime")} error={errors.returnTime}>
                    <input id={id("rtime")} type="time" className={s.control} value={returnTime} onChange={(e) => setReturnTime(e.target.value)} aria-invalid={Boolean(errors.returnTime)} />
                  </Field>
                </div>
              ) : null}
              <p className={s.hint}>
                We ask for flight details only when a journey starts or ends at an airport.
                {GOLF_SEVERAL_DAYS_ENABLED ? " Choose Several days to add your accommodation and a row for each round." : ""}
              </p>
            </>
          ) : (
            <>
              <div className={s.pair}>
                <Field label="Arrival date" htmlFor={id("arr")} error={errors.arrivalDate}>
                  <input id={id("arr")} type="date" min={today} className={s.control} value={arrivalDate} onChange={(e) => setArrivalDate(e.target.value)} aria-invalid={Boolean(errors.arrivalDate)} />
                </Field>
                <Field label="Departure date" htmlFor={id("dep")} error={errors.departureDate}>
                  <input id={id("dep")} type="date" min={arrivalDate || today} className={s.control} value={departureDate} onChange={(e) => setDepartureDate(e.target.value)} aria-invalid={Boolean(errors.departureDate)} />
                </Field>
              </div>
              <div className={s.pair}>
                <Field label="Arriving at" htmlFor={id("airport")} error={errors.arrivalAirport}>
                  <select id={id("airport")} className={`${s.control} ${s.select}`} value={arrivalAirport} onChange={(e) => setArrivalAirport(e.target.value)} aria-invalid={Boolean(errors.arrivalAirport)}>
                    <option value="">Choose…</option>
                    {GOLF_AIRPORTS.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.label}
                      </option>
                    ))}
                    <option value="none">Not arriving by air</option>
                  </select>
                </Field>
                {arrivalAirport && arrivalAirport !== "none" ? (
                  <Field label="Flight number, if arriving by air" htmlFor={id("aflight")} error={errors.arrivalFlightNumber}>
                    <input id={id("aflight")} className={s.control} value={arrivalFlight} onChange={(e) => setArrivalFlight(e.target.value)} autoCapitalize="characters" placeholder="e.g. EI 105" />
                  </Field>
                ) : null}
              </div>

              {stays.map((x, i) => (
                <div key={`stay-${i}`} className={s.card}>
                  <div className={s.cardHead}>
                    <span>Accommodation {stays.length > 1 ? i + 1 : ""}</span>
                    {i > 0 ? (
                      <button type="button" className={s.linkBtn} onClick={() => setStays(stays.filter((_, j) => j !== i))}>
                        Remove
                      </button>
                    ) : null}
                  </div>
                  <div className={s.details}>
                    <Field label="Accommodation name" htmlFor={id(`sn${i}`)} error={errors[`accommodations.${i}`]}>
                      <input id={id(`sn${i}`)} className={s.control} value={x.name} onChange={(e) => setStays(stays.map((y, j) => (j === i ? { ...y, name: e.target.value } : y)))} />
                    </Field>
                    <Field label="Accommodation address" htmlFor={id(`sa${i}`)}>
                      <input id={id(`sa${i}`)} className={s.control} value={x.address} autoComplete="off" onChange={(e) => setStays(stays.map((y, j) => (j === i ? { ...y, address: e.target.value } : y)))} />
                    </Field>
                  </div>
                </div>
              ))}
              {stays.length < GOLF_MAX_ACCOMMODATIONS ? (
                <button type="button" className={s.linkBtn} onClick={() => setStays([...stays, { name: "", address: "" }])}>
                  Add another accommodation
                </button>
              ) : null}

              <p className={s.groupTitle}>Your rounds, up to {GOLF_MAX_ROUNDS}</p>
              {rounds.map((r, i) => {
                const set = (patch: Partial<Round>) => setRounds(rounds.map((y, j) => (j === i ? { ...y, ...patch } : y)));
                return (
                  <div key={`round-${i}`} className={s.card}>
                    <div className={s.cardHead}>
                      <span>Round {i + 1}</span>
                      {i > 0 ? (
                        <button type="button" className={s.linkBtn} onClick={() => setRounds(rounds.filter((_, j) => j !== i))}>
                          Remove
                        </button>
                      ) : null}
                    </div>
                    <Field label="Golf course" htmlFor={id(`rc${i}`)} error={errors[`rounds.${i}.courseId`]}>
                      <select id={id(`rc${i}`)} className={`${s.control} ${s.select}`} value={r.courseId} onChange={(e) => set({ courseId: e.target.value })}>
                        <option value="">Choose…</option>
                        {GOLF_COURSES.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.label}
                          </option>
                        ))}
                      </select>
                    </Field>
                    {r.courseId === "other" ? (
                      <Field label="Course name" htmlFor={id(`ro${i}`)} error={errors[`rounds.${i}.courseOther`]}>
                        <input id={id(`ro${i}`)} className={s.control} value={r.courseOther} onChange={(e) => set({ courseOther: e.target.value })} />
                      </Field>
                    ) : null}
                    <div className={s.pair}>
                      <Field label="Date" htmlFor={id(`rd${i}`)} error={errors[`rounds.${i}.date`]}>
                        <input id={id(`rd${i}`)} type="date" min={arrivalDate || today} max={departureDate || undefined} className={s.control} value={r.date} onChange={(e) => set({ date: e.target.value })} />
                      </Field>
                      <Field label="Tee-off time" htmlFor={id(`rt${i}`)} error={errors[`rounds.${i}.teeOffTime`]}>
                        <input id={id(`rt${i}`)} type="time" className={s.control} value={r.teeOffTime} onChange={(e) => set({ teeOffTime: e.target.value })} />
                      </Field>
                    </div>
                    <Field label="Preferred return collection time" htmlFor={id(`rr${i}`)} error={errors[`rounds.${i}.returnCollectionTime`]} hint="Optional">
                      <input id={id(`rr${i}`)} type="time" className={s.control} value={r.returnCollectionTime} onChange={(e) => set({ returnCollectionTime: e.target.value })} />
                    </Field>
                  </div>
                );
              })}
              {errors.rounds ? <p className={s.error}>{errors.rounds}</p> : null}
              {rounds.length < GOLF_MAX_ROUNDS ? (
                <button type="button" className={s.linkBtn} onClick={() => setRounds([...rounds, { ...EMPTY_ROUND }])}>
                  Add another round
                </button>
              ) : null}
            </>
          )}

          <Field label="Additional itinerary requirements" htmlFor={id("notes")} hint="Not sure of every detail yet? Send what you have.">
            <textarea id={id("notes")} className={s.control} value={notes} maxLength={1500} onChange={(e) => setNotes(e.target.value)} />
          </Field>
        </div>
      ) : null}

      {step === 2 ? (
        <div className={s.group}>
          <p className={s.groupTitle}>Your party and luggage</p>
          <div className={s.pair}>
            <Field label="Golfers" htmlFor={id("golfers")} error={errors.golfers}>
              <select id={id("golfers")} className={`${s.control} ${s.select}`} value={golfers} onChange={(e) => setGolfers(e.target.value)} aria-invalid={Boolean(errors.golfers)}>
                <option value="">Choose…</option>
                {COUNT_OPTIONS.map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Other passengers" htmlFor={id("others")} error={errors.otherPassengers}>
              <select id={id("others")} className={`${s.control} ${s.select}`} value={others} onChange={(e) => setOthers(e.target.value)}>
                {COUNT_OPTIONS.map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <div className={s.pair}>
            <Field label="Golf travel bags" htmlFor={id("bags")} error={errors.golfBags}>
              <select id={id("bags")} className={`${s.control} ${s.select}`} value={golfBags} onChange={(e) => setGolfBags(e.target.value)} aria-invalid={Boolean(errors.golfBags)}>
                <option value="">Choose…</option>
                {BAG_OPTIONS.map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Suitcases" htmlFor={id("cases")} error={errors.suitcases}>
              <select id={id("cases")} className={`${s.control} ${s.select}`} value={suitcases} onChange={(e) => setSuitcases(e.target.value)} aria-invalid={Boolean(errors.suitcases)}>
                <option value="">Choose…</option>
                {BAG_OPTIONS.map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <Field label="Vehicle preference, optional" htmlFor={id("vehicle")}>
            <select id={id("vehicle")} className={`${s.control} ${s.select}`} value={vehicle} onChange={(e) => setVehicle(e.target.value)}>
              <option value="none">No preference</option>
              <option value="business_class">Business Class on request (subject to availability)</option>
            </select>
          </Field>
          <div className={s.notice}>
            <strong>Subject to availability</strong>
            <span>
              Every golf request depends on vehicle availability and luggage capacity, whatever the group size. A larger group request
              is an enquiry, not a booking. Your quote confirms what we can provide.
            </span>
          </div>
        </div>
      ) : null}

      {step === 3 ? (
        <div className={s.group}>
          <p className={s.groupTitle}>Your details</p>
          <div className={s.details}>
            <Field label="Full name" htmlFor={id("name")} error={errors.customerName}>
              <input id={id("name")} className={s.control} value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" aria-invalid={Boolean(errors.customerName)} />
            </Field>
            <Field label="Email address" htmlFor={id("email")} error={errors.customerEmail}>
              <input id={id("email")} type="email" inputMode="email" className={s.control} value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" aria-invalid={Boolean(errors.customerEmail)} />
            </Field>
          </div>
          <fieldset className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
            <legend className="mb-2 text-sm font-semibold text-[#e3eaf3]">Contact number</legend>
            <div className={s.details}>
              <Field label="Country or region" htmlFor={id("region")} error={errors.phoneRegion}>
                <select id={id("region")} className={`${s.control} ${s.select}`} value={region} onChange={(e) => setRegion(e.target.value)} autoComplete="country" aria-invalid={Boolean(errors.phoneRegion)}>
                  <option value="">Choose…</option>
                  {GOLF_PHONE_REGIONS.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.dial ? `${r.label} (+${r.dial})` : r.label}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Number" htmlFor={id("phone")} error={errors.phoneNumber}>
                <input
                  id={id("phone")}
                  type="tel"
                  inputMode="tel"
                  className={s.control}
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  autoComplete="tel-national"
                  placeholder={region === "other" ? "+ country code and number" : ""}
                  aria-invalid={Boolean(errors.phoneNumber)}
                />
              </Field>
            </div>
            <span className={s.hint}>Choose your country or region, then enter your number. We save it in international format.</span>
          </fieldset>
          <div className={s.details}>
            <Field label="How did you find us? Optional" htmlFor={id("source")}>
              <select id={id("source")} className={`${s.control} ${s.select}`} value={source} onChange={(e) => setSource(e.target.value)}>
                <option value="">Choose…</option>
                {GOLF_REFERRAL_SOURCES.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.label}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Who referred you? Optional" htmlFor={id("referred")}>
              <input id={id("referred")} className={s.control} value={referredBy} maxLength={120} onChange={(e) => setReferredBy(e.target.value)} />
            </Field>
          </div>
          <label className={s.check}>
            <input type="checkbox" checked={terms} onChange={(e) => setTerms(e.target.checked)} aria-invalid={Boolean(errors.termsAccepted)} />
            <span>
              I accept the{" "}
              <Link href="/terms/" target="_blank">
                Terms &amp; Conditions
              </Link>{" "}
              and have read the{" "}
              <Link href="/privacy/" target="_blank">
                Privacy Policy
              </Link>
              .
            </span>
          </label>
          {errors.termsAccepted ? <p className={s.error}>{errors.termsAccepted}</p> : null}
          <div className={s.honeypot} aria-hidden="true">
            <label>
              Website
              <input tabIndex={-1} autoComplete="off" value={website} onChange={(e) => setWebsite(e.target.value)} />
            </label>
          </div>
          <TurnstileWidget siteKey={TURNSTILE_SITE_KEY} action={BESPOKE_TURNSTILE_ACTION} onToken={setToken} resetSignal={resetSignal} />
        </div>
      ) : null}

      <div className={s.actions}>
        {step > 1 ? (
          <button type="button" className={`${s.btn} ${s.btnGhost}`} onClick={() => goTo(step - 1)}>
            Back
          </button>
        ) : null}
        {step < 3 ? (
          <button type="submit" className={s.btn}>
            {step === 1 ? "Next: your party and luggage" : "Next: your details"}
          </button>
        ) : (
          <button type="submit" className={s.btn} disabled={sending}>
            {sending ? "Sending…" : "Send my golf enquiry"}
          </button>
        )}
      </div>
      {step === 3 ? (
        <p className={s.small}>
          You will receive an email confirming we have your enquiry, and then your personalised quote. Nothing is booked or charged until
          you accept your quote. Payment is currently by bank transfer, or cash where agreed, as set out in your quote.
        </p>
      ) : null}
    </form>
  );
}
