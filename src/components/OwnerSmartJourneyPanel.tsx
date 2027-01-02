"use client";

/**
 * Smart Journey — owner-only dashboard (Stage 1c; Pricing tab added in Stage 2b).
 *
 * Shows where and when the owner's own car is travelling, the empty drives in between, and which
 * passenger journeys could fit. Planning only: it never changes customer availability, bookings,
 * prices, payments or customer messages, and it never offers a discount. Off until the owner
 * switches it on; the dashboard entry itself only appears in builds with
 * NEXT_PUBLIC_SMART_JOURNEY_DASHBOARD=1.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { getServedAirport, matchServedAirportCode } from "../../shared/served-airports";
import { fetchWorkerAddressDetails, fetchWorkerAddressSuggestions, type WorkerAddressSuggestion } from "@/lib/addresses-api";
import {
  smartJourneyApi,
  SmartJourneyError,
  type SjCommitment,
  type SjDiaryResponse,
  type SjEnquiryInput,
  type SjEnquiryType,
  type SjManualJourney,
  type SjMatchResult,
  type SjOpportunityView,
  type SjPlace,
  type SjRouteSketch,
  type SjSegment,
  type SjSettingsResponse,
  type SjStoredChoice,
  type SjStoredPlace,
  type SmartJourneySettings,
  type SjPricingCandidate,
  type SjPricingPreview,
  type SjOnwardSettings,
  type SjPricingResponse,
  type SjPricingSettings,
  type SjVehicleClass,
  type SjActivationReport,
  type SjActivationStatus,
  type SjOffersSwitch,
  type SjCorridorPilot,
  type SjCorridorReport,
} from "@/lib/smart-journey-api";
import s from "./OwnerSmartJourneyPanel.module.css";

type Tab = "diary" | "check" | "saved" | "journeys" | "pricing" | "settings";
type Movement = Extract<SjSegment, { type: "empty" }>["movement"];
type Match = SjMatchResult["matches"][number];

const TABS: { id: Tab; label: string }[] = [
  { id: "diary", label: "Diary" },
  { id: "check", label: "Check" },
  { id: "saved", label: "Saved" },
  { id: "journeys", label: "Journeys" },
  { id: "pricing", label: "Pricing" },
  { id: "settings", label: "Settings" },
];

/* ---------------------------------------------------------------- formatting */

const TZ = "Europe/London";
const hhmmFmt = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const ymdFmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ });

function hhmm(ms: number): string {
  return hhmmFmt.format(new Date(ms));
}
function londonYmd(ms: number): string {
  return ymdFmt.format(new Date(ms));
}
function todayYmd(): string {
  return londonYmd(Date.now());
}
function addDays(ymd: string, days: number): string {
  return new Date(Date.parse(`${ymd}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}
function weekday(ymd: string): number {
  return new Date(`${ymd}T12:00:00Z`).getUTCDay();
}
function mondayOf(ymd: string): string {
  return addDays(ymd, -((weekday(ymd) + 6) % 7));
}
function dayLabel(ymd: string, opts: Intl.DateTimeFormatOptions = { weekday: "short", day: "numeric", month: "short" }): string {
  return new Intl.DateTimeFormat("en-GB", { ...opts, timeZone: "UTC" }).format(new Date(`${ymd}T12:00:00Z`));
}
function miles(m: number | null | undefined): string {
  if (m === null || m === undefined) return "–";
  if (m < 0.05) return "0 mi";
  return `${m < 10 ? m.toFixed(1) : Math.round(m)} mi`;
}
function mins(m: number | null | undefined): string {
  if (m === null || m === undefined) return "–";
  const v = Math.round(m);
  if (v < 60) return `${v} min`;
  return `${Math.floor(v / 60)} h ${String(v % 60).padStart(2, "0")}`;
}
function shortPlace(p: { label: string; airportCode?: string | null }): string {
  if (p.airportCode) return getServedAirport(p.airportCode)?.label ?? p.label;
  return p.label.split(",").slice(0, 2).join(",").trim();
}
function errorText(err: unknown): string {
  if (err instanceof SmartJourneyError) return err.errors.length ? err.errors.join(" ") : err.message;
  return err instanceof Error ? err.message : "Something went wrong.";
}

const COMMITMENT_KIND: Record<SjCommitment["kind"], string> = {
  website_booking: "Website booking",
  external_booking: "Booking from elsewhere",
  school_run: "School run",
  personal: "Personal",
  repositioning: "Repositioning",
  planned_empty: "Planned empty drive",
};
const MOVEMENT_KIND: Record<Movement["kind"], string> = {
  empty_outbound: "Empty drive out",
  empty_return: "Empty drive home",
  between_bookings: "Empty drive between jobs",
  repositioning: "Repositioning drive",
  planned_empty: "Your planned empty drive",
};
const MANUAL_KIND: Record<SjManualJourney["kind"], { label: string; hint: string }> = {
  external_booking: { label: "Passenger booking from elsewhere", hint: "OTS, telephone or cash job. The car is occupied." },
  planned_empty: { label: "Empty drive I'm making", hint: "You're driving it anyway. It can carry a passenger." },
  repositioning: { label: "Empty repositioning drive", hint: "Moving the car somewhere without a passenger." },
  school_run: { label: "School run", hint: "Never offered to passengers." },
  personal: { label: "Personal", hint: "Car in use for you. Never offered to passengers." },
};
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/* ---------------------------------------------------------------- small pieces */

function Pill({ tone, children }: { tone: "confirmed" | "provisional" | "inferred" | "owner" | "unavailable" | "grey" | "good" | "possible"; children: ReactNode }) {
  const cls = {
    confirmed: s.pillConfirmed,
    provisional: s.pillProvisional,
    inferred: s.pillInferred,
    owner: s.pillOwner,
    unavailable: s.pillUnavailable,
    grey: s.pillGrey,
    good: s.pillGood,
    possible: s.pillPossible,
  }[tone];
  return <span className={`${s.pill} ${cls}`}>{children}</span>;
}

function Notice({ kind, children }: { kind: "warning" | "error" | "success"; children: ReactNode }) {
  return (
    <div className={s[kind]} role={kind === "error" ? "alert" : "status"}>
      {children}
    </div>
  );
}

function Route({ from, to }: { from: { label: string; airportCode?: string | null }; to: { label: string; airportCode?: string | null } }) {
  return (
    <p className={s.route}>
      {shortPlace(from)}
      <span className={s.arrow} aria-label="to">
        →
      </span>
      {shortPlace(to)}
    </p>
  );
}

/* ---------------------------------------------------------------- route sketch */

function RouteSketch({ ownerKey, from, to, label }: { ownerKey: string; from: { lat: number; lng: number }; to: { lat: number; lng: number }; label: string }) {
  const [sketch, setSketch] = useState<SjRouteSketch | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    smartJourneyApi
      .route(ownerKey, from, to)
      .then((r) => !cancelled && setSketch(r))
      .catch((e) => !cancelled && setError(errorText(e)));
    return () => {
      cancelled = true;
    };
  }, [ownerKey, from.lat, from.lng, to.lat, to.lng]); // eslint-disable-line react-hooks/exhaustive-deps

  if (error) return <p className={s.reason}>Route sketch unavailable: {error}</p>;
  if (!sketch) return <p className={s.reason}>Drawing the road route…</p>;

  const W = 340;
  const H = 190;
  const pad = 18;
  const pts = sketch.points;
  const lats = pts.map((p) => p[0]);
  const lngs = pts.map((p) => p[1]);
  const midLat = (Math.min(...lats) + Math.max(...lats)) / 2;
  const kx = Math.cos((midLat * Math.PI) / 180);
  const xs = lngs.map((l) => l * kx);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...lats);
  const maxY = Math.max(...lats);
  const scale = Math.min((W - pad * 2) / Math.max(maxX - minX, 1e-6), (H - pad * 2) / Math.max(maxY - minY, 1e-6));
  const ox = (W - (maxX - minX) * scale) / 2;
  const oy = (H - (maxY - minY) * scale) / 2;
  const xy = pts.map(([la, ln]) => [ox + (ln * kx - minX) * scale, H - (oy + (la - minY) * scale)] as const);
  const path = xy.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  const [sx, sy] = xy[0];
  const [ex, ey] = xy[xy.length - 1];
  const road = sketch.source === "road";

  return (
    <figure className={s.sketch} style={{ margin: "10px 0 0" }}>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label={`Route sketch: ${label}`} style={{ display: "block" }}>
        <defs>
          <pattern id="sj-grid" width="20" height="20" patternUnits="userSpaceOnUse">
            <path d="M20 0H0V20" fill="none" stroke="#e6ebf2" strokeWidth="1" />
          </pattern>
        </defs>
        <rect width={W} height={H} fill="url(#sj-grid)" />
        <path d={path} fill="none" stroke="#071C38" strokeWidth="6" strokeLinecap="round" strokeLinejoin="round" opacity="0.9" />
        <path d={path} fill="none" stroke="#2FBF4A" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" strokeDasharray={road ? undefined : "6 5"} />
        <circle cx={sx} cy={sy} r="6.5" fill="#071C38" stroke="#fff" strokeWidth="2.5" />
        <circle cx={ex} cy={ey} r="6.5" fill="#2FBF4A" stroke="#071C38" strokeWidth="2.5" />
      </svg>
      <figcaption className={s.sketchCaption}>
        {road ? "Road route sketch (planned, not tracked)" : "Straight-line estimate: the road route couldn't be drawn"} · ● start · ◯ finish
      </figcaption>
    </figure>
  );
}

/* ---------------------------------------------------------------- place picker */

const AIRPORT_PICKS = ["BFS", "BHD", "DUB", "LDY"] as const;

function airportPlace(code: string): SjStoredPlace | null {
  const a = getServedAirport(code);
  return a ? { label: a.label, lat: a.lat, lng: a.lng, airportCode: a.code } : null;
}

/** A chosen place's airport: picked as an airport, or named by its address (as customer offers read addresses). */
function airportByName(p: SjStoredPlace | null): string | null {
  return p ? (p.airportCode ?? matchServedAirportCode(p.label)) : null;
}

/**
 * The kind of journey, by the rule customer offers use: a pickup at an airport is an airport collection (its time is
 * the flight's landing time), airport to airport included; otherwise a drop-off at an airport is an airport drop-off.
 */
function journeyType(pickupAirport: string | null | undefined, dropoffAirport: string | null | undefined): SjEnquiryType {
  return pickupAirport ? "airport_collection" : dropoffAirport ? "airport_dropoff" : "standard";
}

function PlacePicker({
  label,
  value,
  onChange,
  home,
  id,
}: {
  label: string;
  value: SjStoredPlace | null;
  onChange: (p: SjStoredPlace | null) => void;
  home: SjPlace | null;
  id: string;
}) {
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<WorkerAddressSuggestion[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (timer.current) clearTimeout(timer.current);
    if (query.trim().length < 3) {
      setItems([]);
      return;
    }
    const controller = new AbortController();
    timer.current = setTimeout(() => {
      fetchWorkerAddressSuggestions(query.trim(), "", controller.signal)
        .then((r) => setItems(r?.suggestions?.slice(0, 6) ?? []))
        .catch(() => setItems([]));
    }, 300);
    return () => controller.abort();
  }, [query]);

  const pick = async (item: WorkerAddressSuggestion) => {
    setBusy(true);
    setError("");
    try {
      const d = await fetchWorkerAddressDetails(item.id, "", query, item.mainText);
      if (!d || d.lat === null || d.lng === null) throw new Error("That address has no map position. Try another.");
      onChange({ label: d.displayAddress || d.formattedAddress || d.address || item.label, lat: d.lat, lng: d.lng });
      setQuery("");
      setItems([]);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={s.field}>
      <span className={s.fieldLabel} id={`${id}-label`}>
        {label}
      </span>
      {value ? (
        <div className={s.picked}>
          <span>{shortPlace(value)}</span>
          <button type="button" className={`${s.btn} ${s.btnSmall}`} onClick={() => onChange(null)}>
            Change
          </button>
        </div>
      ) : (
        <>
          <input
            className={s.input}
            aria-labelledby={`${id}-label`}
            placeholder="Search an address or postcode"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            autoComplete="off"
          />
          <div className={s.chips}>
            {home?.point ? (
              <button type="button" className={s.chip} onClick={() => onChange({ label: "Home (BT36)", lat: home.point!.lat, lng: home.point!.lng })}>
                Home
              </button>
            ) : null}
            {AIRPORT_PICKS.map((code) => (
              <button key={code} type="button" className={s.chip} onClick={() => onChange(airportPlace(code))}>
                {getServedAirport(code)?.label ?? code}
              </button>
            ))}
          </div>
          {items.length ? (
            <ul className={s.suggestions}>
              {items.map((item) => (
                <li key={item.id}>
                  <button type="button" className={s.suggestion} disabled={busy} onClick={() => pick(item)}>
                    <strong>{item.mainText}</strong>
                    {item.secondaryText ? <span style={{ color: "#5B6B80" }}> · {item.secondaryText}</span> : null}
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          {error ? <span className={s.fieldHint} style={{ color: "#B42318" }}>{error}</span> : null}
        </>
      )}
    </div>
  );
}

/* ---------------------------------------------------------------- diary */

function commitmentState(c: SjCommitment): { tone: "confirmed" | "provisional"; text: string; reason?: string } {
  if (c.assignment?.status === "pending_other") return { tone: "provisional", text: "Provisional", reason: "Offered to another driver, not accepted yet" };
  if (c.status === "tentative") {
    if (c.id.startsWith("request:")) return { tone: "provisional", text: "Provisional", reason: "Short-notice request waiting for your decision" };
    return { tone: "provisional", text: "Provisional", reason: "Not confirmed yet (unpaid, pending or awaiting approval)" };
  }
  return { tone: "confirmed", text: "Confirmed" };
}

function CommitmentCard({ seg }: { seg: Extract<SjSegment, { type: "commitment" }> }) {
  const c = seg.commitment;
  const st = commitmentState(c);
  const passenger = c.kind === "website_booking" || c.kind === "external_booking";
  return (
    <div className={`${s.job} ${st.tone === "provisional" ? s.jobProvisional : ""}`}>
      <div className={s.spread}>
        <div className={s.row}>
          <span className={s.time}>
            {hhmm(seg.startMs)}–{hhmm(seg.plannedEndMs)}
          </span>
          <span className={s.kind}>{c.label?.trim() || COMMITMENT_KIND[c.kind]}</span>
        </div>
        <Pill tone={st.tone}>{st.text}</Pill>
      </div>
      <Route from={c.from} to={c.to} />
      <div className={s.facts}>
        <span className={s.fact}>{COMMITMENT_KIND[c.kind]}</span>
        {seg.route.miles >= 0.05 ? (
          <>
            <span className={s.fact}>
              <strong>{miles(seg.route.miles)}</strong> {passenger || c.kind === "school_run" ? "with passenger" : ""}
            </span>
            <span className={s.fact}>{mins(seg.route.minutes)} driving</span>
          </>
        ) : (
          <span className={s.fact}>Car in use</span>
        )}
        {seg.crossesMidnight ? <span className={s.fact}>Runs past midnight</span> : null}
      </div>
      {seg.collection ? (
        <p className={s.reason}>
          Lands {hhmm(seg.collection.landingMs)} · collect about {hhmm(seg.collection.plannedCollectionMs)} · latest {hhmm(seg.collection.latestCollectionMs)}. Planning assumptions, not
          guarantees.
        </p>
      ) : null}
      {st.reason ? <p className={s.reason}>{st.reason}. Drives next to it are provisional and never offered at a discount.</p> : null}
    </div>
  );
}

const CHOICES: { id: SjStoredChoice["choice"]; label: string }[] = [
  { id: "return_home", label: "Go home between" },
  { id: "stay", label: "Stay and wait there" },
  { id: "direct", label: "Go straight on" },
  { id: "reposition", label: "Move the car to…" },
];

function GapControl({
  ownerKey,
  gapKey,
  current,
  home,
  onChanged,
}: {
  ownerKey: string;
  gapKey: string;
  current: SjStoredChoice | undefined;
  home: SjPlace | null;
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<SjStoredPlace | null>(null);
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [afterId, beforeId] = gapKey.split(">");

  const save = async (choice: SjStoredChoice["choice"], p?: SjStoredPlace | null) => {
    setBusy(true);
    setError("");
    try {
      await smartJourneyApi.setChoice(ownerKey, { afterId, beforeId, choice, ...(p ? { place: p } : {}) });
      setOpen(false);
      setPicking(false);
      onChanged();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const clear = async () => {
    setBusy(true);
    try {
      await smartJourneyApi.clearChoice(ownerKey, gapKey);
      setOpen(false);
      onChanged();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <button type="button" className={`${s.btn} ${s.btnSmall}`} onClick={() => setOpen(true)} data-sj="change-plan">
        Change plan
      </button>
    );
  }
  return (
    <div style={{ width: "100%" }}>
      <p className={s.reason} style={{ marginTop: 4 }}>
        What will the car do between these jobs? {current ? "You've set this gap." : "Right now this is our best guess."}
      </p>
      <div className={s.choiceGrid}>
        {CHOICES.map((c) => (
          <button
            key={c.id}
            type="button"
            disabled={busy}
            className={`${s.btn} ${s.btnSmall} ${current?.choice === c.id ? s.btnNavy : ""}`}
            onClick={() => (c.id === "reposition" ? setPicking(true) : save(c.id))}
          >
            {c.label}
          </button>
        ))}
      </div>
      {picking ? (
        <div style={{ marginTop: 10 }}>
          <PlacePicker id={`gap-${gapKey}`} label="Where will the car wait?" value={place} onChange={setPlace} home={home} />
          <button type="button" className={`${s.btn} ${s.btnPrimary}`} disabled={!place || busy} onClick={() => save("reposition", place)}>
            Save
          </button>
        </div>
      ) : null}
      <div className={s.actions}>
        {current ? (
          <button type="button" className={`${s.btn} ${s.btnSmall}`} disabled={busy} onClick={clear}>
            Back to best guess
          </button>
        ) : null}
        <button type="button" className={`${s.btn} ${s.btnSmall}`} onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
      {error ? <p className={s.reason} style={{ color: "#B42318" }}>{error}</p> : null}
    </div>
  );
}

function EmptyCard({
  ownerKey,
  m,
  showGapControl,
  choice,
  home,
  onChanged,
  nextKind,
}: {
  ownerKey: string;
  m: Movement;
  nextKind?: SjCommitment["kind"];
  showGapControl: boolean;
  choice: SjStoredChoice | undefined;
  home: SjPlace | null;
  onChanged: () => void;
}) {
  const [sketch, setSketch] = useState(false);
  const usable = m.offerable && m.listed && !m.provisional;
  const latestSafeMs = m.followedById ? m.arriveLatestMs - m.nextBufferMinutes * 60_000 : null;
  return (
    <div className={`${s.emptyCard} ${usable ? s.emptyCardListed : m.offerable && m.provisional ? s.emptyCardProvisional : ""}`}>
      <div className={s.spread}>
        <div className={s.row}>
          <span className={s.time}>
            {hhmm(m.plannedDepartMs)}–{hhmm(m.plannedArriveMs)}
          </span>
          <span className={s.kind}>{MOVEMENT_KIND[m.kind]}</span>
        </div>
        {m.basis === "owner_confirmed" ? <Pill tone="owner">You confirmed</Pill> : <Pill tone="inferred">Best guess</Pill>}
      </div>
      <Route from={m.from} to={m.to} />
      <div className={s.facts}>
        <span className={s.fact}>
          <strong>{miles(m.route.miles)}</strong> empty{m.route.source !== "road" ? " (estimate)" : ""}
        </span>
        <span className={s.fact}>{mins(m.route.minutes)} driving</span>
        {m.crossesMidnight ? <span className={s.fact}>Runs past midnight</span> : null}
      </div>
      {latestSafeMs !== null ? (
        <p className={s.reason}>
          Planned arrival {hhmm(m.plannedArriveMs)} · latest safe arrival{" "}
          {londonYmd(latestSafeMs) !== londonYmd(m.plannedArriveMs) ? `${dayLabel(londonYmd(latestSafeMs), { weekday: "short" })} ` : ""}
          {hhmm(latestSafeMs)}
          {m.nextId
            ? ` (keeps the ${m.nextBufferMinutes}-min margin before the ${hhmm(m.arriveLatestMs)} ${nextKind === "website_booking" || nextKind === "external_booking" || nextKind === "school_run" ? "pickup" : "start"})`
            : ` (keeps the ${m.nextBufferMinutes}-min margin before the next job)`}
        </p>
      ) : null}
      <div className={s.row} style={{ marginTop: 8 }}>
        {!m.offerable ? (
          <Pill tone="grey">Not for passengers</Pill>
        ) : m.provisional ? (
          <Pill tone="provisional">Provisional · only if the job is confirmed</Pill>
        ) : m.listed ? (
          <Pill tone="good">Could carry a passenger</Pill>
        ) : (
          <Pill tone="grey">Short drive · still matched</Pill>
        )}
      </div>
      {!m.offerable && m.notOfferableReason ? <p className={s.reason}>Not offered: {m.notOfferableReason}.</p> : null}
      {m.provisional ? <p className={s.reason}>{m.provisionalReasons.map((r) => r.replace(/^provisional: /, "")).join("; ")}.</p> : null}
      <div className={s.actions}>
        {m.from.point && m.to.point ? (
          <button type="button" className={`${s.btn} ${s.btnSmall}`} aria-expanded={sketch} onClick={() => setSketch((v) => !v)} data-sj="route-sketch">
            {sketch ? "Hide route" : "Route sketch"}
          </button>
        ) : null}
        {showGapControl && m.gapKey ? <GapControl ownerKey={ownerKey} gapKey={m.gapKey} current={choice} home={home} onChanged={onChanged} /> : null}
      </div>
      {sketch && m.from.point && m.to.point ? (
        <RouteSketch ownerKey={ownerKey} from={m.from.point} to={m.to.point} label={`${shortPlace(m.from)} to ${shortPlace(m.to)}`} />
      ) : null}
    </div>
  );
}

type TimelineItem =
  | { t: number; kind: "seg"; seg: SjSegment }
  | { t: number; kind: "blocked"; startMs: number; endMs: number; label?: string };

function DiaryView({ ownerKey, onCheckFrom }: { ownerKey: string; onCheckFrom: (date: string) => void }) {
  const [view, setView] = useState<"day" | "week">("day");
  const [day, setDay] = useState(todayYmd());
  const [diary, setDiary] = useState<SjDiaryResponse | null>(null);
  const [choices, setChoices] = useState<Record<string, SjStoredChoice>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const monday = mondayOf(day);

  const latest = useRef(0);
  const load = useCallback(async () => {
    const ticket = ++latest.current;
    setLoading(true);
    setError("");
    try {
      const [d, c] = await Promise.all([smartJourneyApi.diary(ownerKey, monday, addDays(monday, 6)), smartJourneyApi.choices(ownerKey)]);
      // Only the newest request may update the screen (an older week must never overwrite it).
      if (ticket !== latest.current) return;
      setDiary(d);
      setChoices(c.choices ?? {});
    } catch (e) {
      if (ticket === latest.current) setError(errorText(e));
    } finally {
      if (ticket === latest.current) setLoading(false);
    }
  }, [ownerKey, monday]);

  useEffect(() => {
    void load();
  }, [load]);

  const totals = useMemo(() => {
    if (!diary) return null;
    const days = view === "day" ? diary.days.filter((d) => d.day === day) : diary.days;
    const booked = days.reduce((a, d) => a + d.bookedMiles, 0);
    const empty = days.reduce((a, d) => a + d.emptyMiles, 0);
    // Split the empty miles: only confirmed, offerable drives count as room for paying passengers.
    const moves = diary.segments
      .filter((sg): sg is Extract<SjSegment, { type: "empty" }> => sg.type === "empty")
      .map((sg) => sg.movement)
      .filter((m) => (view === "day" ? m.day === day : true));
    const sum = (f: (m: Movement) => boolean) => moves.filter(f).reduce((a, m) => a + m.route.miles, 0);
    return {
      booked,
      empty,
      share: booked + empty > 0 ? Math.round((empty / (booked + empty)) * 100) : 0,
      estimates: days.some((d) => d.includesEstimates),
      available: sum((m) => m.offerable && !m.provisional),
      provisional: sum((m) => m.offerable && m.provisional),
      restricted: sum((m) => !m.offerable),
    };
  }, [diary, view, day]);

  const dayItems = useMemo<TimelineItem[]>(() => {
    if (!diary) return [];
    const segs: TimelineItem[] = diary.segments
      .filter((sg) => (sg.type === "empty" ? sg.movement.day : sg.day) === day)
      .map((sg) => ({ t: sg.type === "empty" ? sg.movement.plannedDepartMs : sg.startMs, kind: "seg" as const, seg: sg }));
    const blocks: TimelineItem[] = diary.blocked
      .filter((b) => b.endMs > b.startMs && londonYmd(b.startMs) <= day && londonYmd(b.endMs - 1) >= day)
      .map((b) => ({ t: b.startMs, kind: "blocked" as const, ...b }));
    return [...segs, ...blocks].sort((a, b) => a.t - b.t);
  }, [diary, day]);

  const upcoming = useMemo(() => {
    if (!diary) return [] as Movement[];
    const today = todayYmd();
    return diary.segments
      .filter((sg): sg is Extract<SjSegment, { type: "empty" }> => sg.type === "empty")
      .map((sg) => sg.movement)
      .filter((m) => m.offerable && m.listed && m.day >= today && m.plannedArriveMs > Date.now());
  }, [diary]);

  const seenGaps = new Set<string>();
  const kinds = new Map<string, SjCommitment["kind"]>(
    (diary?.segments ?? []).flatMap((sg) => (sg.type === "commitment" ? [[sg.commitment.id, sg.commitment.kind] as const] : [])),
  );

  return (
    <>
      <section className={s.hero} aria-label="Mileage summary">
        <div className={s.spread}>
          <div className={s.segmented} role="tablist" aria-label="Diary view">
            {(["day", "week"] as const).map((v) => (
              <button key={v} type="button" role="tab" aria-selected={view === v} className={`${s.segBtn} ${view === v ? s.segBtnOn : ""}`} onClick={() => setView(v)}>
                {v === "day" ? "Day" : "Week"}
              </button>
            ))}
          </div>
          <button type="button" className={`${s.btn} ${s.btnSmall}`} onClick={() => setDay(todayYmd())}>
            Today
          </button>
        </div>
        <div className={s.dateNav} style={{ marginTop: 12 }}>
          <button type="button" className={s.iconBtn} aria-label={view === "day" ? "Previous day" : "Previous week"} onClick={() => setDay(addDays(day, view === "day" ? -1 : -7))}>
            ‹
          </button>
          <div className={s.dateLabel}>
            {view === "day" ? dayLabel(day, { weekday: "long", day: "numeric", month: "long" }) : `${dayLabel(monday, { day: "numeric", month: "short" })} – ${dayLabel(addDays(monday, 6), { day: "numeric", month: "short" })}`}
          </div>
          <button type="button" className={s.iconBtn} aria-label={view === "day" ? "Next day" : "Next week"} onClick={() => setDay(addDays(day, view === "day" ? 1 : 7))}>
            ›
          </button>
        </div>
        <div className={s.stats}>
          <div className={s.stat}>
            <div className={s.statValue}>{totals ? miles(totals.booked) : "–"}</div>
            <div className={s.statLabel}>Booked miles</div>
          </div>
          <div className={s.stat}>
            <div className={s.statValue}>{totals ? miles(totals.empty) : "–"}</div>
            <div className={s.statLabel}>Empty miles</div>
          </div>
          <div className={s.stat}>
            <div className={s.statValue}>{totals ? `${totals.share}%` : "–"}</div>
            <div className={s.statLabel}>Empty share</div>
            <div className={s.bar} aria-hidden>
              <div className={s.barFill} style={{ width: `${totals?.share ?? 0}%` }} />
            </div>
          </div>
        </div>
        {totals && totals.empty > 0 ? (
          <div className={s.split} aria-label="Empty miles by kind">
            <span>
              <strong>{miles(totals.available)}</strong> could carry passengers
            </span>
            <span>
              <strong>{miles(totals.provisional)}</strong> provisional
            </span>
            <span>
              <strong>{miles(totals.restricted)}</strong> not for passengers
            </span>
          </div>
        ) : null}
        <p className={s.heroNote}>Planned road-route miles{totals?.estimates ? ", some straight-line estimates" : ""}. Personal driving isn&rsquo;t counted.</p>
      </section>

      {error ? <Notice kind="error">{error}</Notice> : null}
      {loading && (!diary || diary.from !== monday) ? <p className={s.empty}>Loading your diary…</p> : null}

      {diary && view === "week" ? (
        <>
          <h3 className={s.sectionLabel}>Empty drives to fill</h3>
          {[...upcoming.filter((m) => !m.provisional), ...upcoming.filter((m) => m.provisional)].length ? (
            [...upcoming.filter((m) => !m.provisional), ...upcoming.filter((m) => m.provisional)].map((m, i, all) => (
              <div key={m.id}>
              {m.provisional && (i === 0 || !all[i - 1].provisional) ? (
                <p className={s.reason} style={{ margin: "10px 4px 6px" }}>
                  Provisional: these depend on a job that isn&rsquo;t confirmed yet.
                </p>
              ) : null}
              <button type="button" className={s.weekRow} onClick={() => { setDay(m.day); setView("day"); }} style={{ gridTemplateColumns: "1fr auto" }}>
                <span>
                  <span className={s.weekDay}>
                    {dayLabel(m.day)} · {hhmm(m.plannedDepartMs)}
                  </span>
                  <span className={s.weekDate} style={{ display: "block", marginTop: 2 }}>
                    {shortPlace(m.from)} → {shortPlace(m.to)}
                  </span>
                </span>
                <span className={s.row} style={{ justifyContent: "flex-end" }}>
                  <span className={s.weekNums}>{miles(m.route.miles)}</span>
                  {m.provisional ? <Pill tone="provisional">Provisional</Pill> : <Pill tone="good">Can fill</Pill>}
                </span>
              </button>
              </div>
            ))
          ) : (
            <div className={s.card}>
              <p className={s.muted}>No empty drives of {diary.settings.listMinEmptyMiles} miles or more left this week.</p>
            </div>
          )}
          <h3 className={s.sectionLabel}>Week at a glance</h3>
          {Array.from({ length: 7 }, (_, i) => addDays(monday, i)).map((d) => {
            const t = diary.days.find((x) => x.day === d);
            const total = (t?.bookedMiles ?? 0) + (t?.emptyMiles ?? 0);
            const onDay = diary.segments.filter((sg) => (sg.type === "empty" ? sg.movement.day : sg.day) === d);
            const jobs = onDay.filter((sg) => sg.type === "commitment" && ["website_booking", "external_booking", "school_run"].includes(sg.commitment.kind)).length;
            const own = onDay.filter((sg) => sg.type === "commitment" && ["personal", "repositioning", "planned_empty"].includes(sg.commitment.kind)).length;
            const drives = onDay.filter((sg) => sg.type === "empty").length;
            const summary = jobs
              ? `${jobs} passenger job${jobs === 1 ? "" : "s"}`
              : drives || own
                ? `No passenger jobs · ${drives} empty drive${drives === 1 ? "" : "s"}`
                : "Nothing planned";
            return (
              <button key={d} type="button" className={s.weekRow} onClick={() => { setDay(d); setView("day"); }} aria-label={`Open ${dayLabel(d, { weekday: "long", day: "numeric", month: "long" })}`}>
                <span>
                  <span className={s.weekDay}>{dayLabel(d, { weekday: "short" })}</span>
                  <span className={s.weekDate} style={{ display: "block" }}>
                    {dayLabel(d, { day: "numeric", month: "short" })}
                  </span>
                </span>
                <span>
                  <span className={s.weekBar} aria-hidden>
                    {total > 0 ? (
                      <>
                        <span className={s.weekBooked} style={{ width: `${((t?.bookedMiles ?? 0) / total) * 100}%` }} />
                        <span className={s.weekEmpty} style={{ width: `${((t?.emptyMiles ?? 0) / total) * 100}%` }} />
                      </>
                    ) : null}
                  </span>
                  <span className={s.weekDate} style={{ display: "block", marginTop: 4 }}>
                    {summary}
                  </span>
                </span>
                <span className={s.weekNums}>
                  {total > 0 ? (
                    <>
                      {miles(t?.bookedMiles)} booked
                      <br />
                      {miles(t?.emptyMiles)} empty · {t?.emptySharePercent ?? 0}%
                    </>
                  ) : (
                    "–"
                  )}
                </span>
              </button>
            );
          })}
          <div className={s.legend}>
            <Pill tone="confirmed">Booked miles</Pill>
            <Pill tone="good">Empty miles</Pill>
          </div>
        </>
      ) : null}

      {diary && view === "day" ? (
        <>
          <div className={s.legend} aria-label="Key">
            <Pill tone="confirmed">Confirmed</Pill>
            <Pill tone="provisional">Provisional</Pill>
            <Pill tone="inferred">Best guess</Pill>
            <Pill tone="owner">You confirmed</Pill>
            <Pill tone="unavailable">Unavailable</Pill>
          </div>
          <h3 className={s.sectionLabel}>Where the car is going</h3>
          {dayItems.length ? (
            <div className={s.timeline}>
              {dayItems.map((it, i) => {
                if (it.kind === "blocked") {
                  return (
                    <div key={`b${i}`} className={s.item}>
                      <span className={`${s.dot} ${s.dotBlocked}`} aria-hidden />
                      <div className={s.blockedCard}>
                        <div className={s.spread}>
                          <span className={s.time}>
                            {hhmm(it.startMs)}–{hhmm(it.endMs)}
                          </span>
                          <Pill tone="unavailable">Unavailable</Pill>
                        </div>
                        <p className={s.reason}>Blocked in Availability{it.label ? `: ${it.label}` : ""}. Nothing is matched in this time.</p>
                      </div>
                    </div>
                  );
                }
                const seg = it.seg;
                if (seg.type === "commitment") {
                  const prov = commitmentState(seg.commitment).tone === "provisional";
                  return (
                    <div key={seg.commitment.id} className={s.item}>
                      <span className={`${s.dot} ${prov ? s.dotProvisional : ""}`} aria-hidden />
                      <CommitmentCard seg={seg} />
                    </div>
                  );
                }
                const m = seg.movement;
                const first = m.gapKey ? !seenGaps.has(m.gapKey) : false;
                if (m.gapKey) seenGaps.add(m.gapKey);
                return (
                  <div key={m.id} className={s.item}>
                    <span className={`${s.dot} ${s.dotEmpty}`} aria-hidden />
                    <EmptyCard ownerKey={ownerKey} m={m} nextKind={m.nextId ? kinds.get(m.nextId) : undefined} showGapControl={first} choice={m.gapKey ? choices[m.gapKey] : undefined} home={diary.base} onChanged={load} />
                  </div>
                );
              })}
            </div>
          ) : (
            <div className={s.card}>
              <p className={s.muted}>Nothing planned for the car on this day.</p>
            </div>
          )}
          <div className={s.actions} style={{ marginBottom: 10 }}>
            <button type="button" className={`${s.btn} ${s.btnPrimary}`} onClick={() => onCheckFrom(day)}>
              Check an enquiry for this day
            </button>
          </div>
          {diary.otherDrivers.filter((c) => c.date === day).length ? (
            <>
              <h3 className={s.sectionLabel}>Other drivers&rsquo; jobs (not your car)</h3>
              {diary.otherDrivers
                .filter((c) => c.date === day)
                .map((c) => (
                  <div key={c.id} className={s.card}>
                    <div className={s.spread}>
                      <span className={s.time}>{c.time}</span>
                      <Pill tone="grey">{c.assignment?.status === "other" && c.assignment.driverName ? c.assignment.driverName : "Other driver"}</Pill>
                    </div>
                    <Route from={c.from} to={c.to} />
                  </div>
                ))}
            </>
          ) : null}
          {diary.skipped.length ? (
            <p className={s.reason} style={{ margin: "8px 4px 0" }}>
              {diary.skipped.length} job{diary.skipped.length === 1 ? " isn't" : "s aren't"} shown this week: {[...new Set(diary.skipped.map((x) => x.reason))].join("; ")}.
            </p>
          ) : null}
        </>
      ) : null}
      {diary ? <p className={s.reason} style={{ margin: "12px 4px 0" }}>{diary.airportAssumption}</p> : null}
    </>
  );
}

/* ---------------------------------------------------------------- check an enquiry */

/** "Not the collection time": landing vs planned and latest collection, from the owner's settings. */
function collectionNote(time: string, settings: SmartJourneySettings | null, toAirport = false): string {
  const ready = settings?.airportCollectionReadyMinutes ?? 30;
  const wait = settings?.airportCollectionWaitMinutes ?? 60;
  const m = /^(\d{2}):(\d{2})$/.exec(time);
  if (!m) return "Enter the flight's landing time, not the collection time.";
  const at = (add: number) => {
    const t = (Number(m[1]) * 60 + Number(m[2]) + add) % 1440;
    return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
  };
  const suggested = toAirport
    ? "Airport to airport: only the landing time itself is suggested, never later, to protect an onward flight."
    : "Only the landing time or later is ever suggested.";
  return `This is the landing time, not the collection time. Collection is planned for about ${at(ready)} (landing + ${ready} min), latest ${at(wait)}. Planning assumptions, not guarantees. ${suggested}`;
}

function MatchCard({ m, settings }: { m: Match; settings: SmartJourneySettings | null }) {
  const tone = m.rating === "good" ? "good" : m.rating === "possible" ? "possible" : "grey";
  const label = m.rating === "good" ? "Good fit" : m.rating === "possible" ? "Possible" : "Doesn't fit";
  const shift = m.shiftMinutes ?? 0;
  return (
    <div className={s.card}>
      <div className={s.spread}>
        <div className={s.row}>
          <span className={s.time}>{m.pickupMs ? hhmm(m.pickupMs) : "–"}</span>
          <span className={s.kind}>
            pickup{m.pickupMs && shift !== 0 ? ` (${shift > 0 ? `${mins(shift)} later` : `${mins(-shift)} earlier`} than asked)` : m.pickupMs ? " as asked" : ""}
          </span>
        </div>
        <Pill tone={tone}>{label}</Pill>
      </div>
      <p className={s.reason}>
        Uses your {MOVEMENT_KIND[m.movementKind].toLowerCase()} · {m.matchType === "full_route" ? "on the way" : "part of the way, with a detour"}
      </p>
      <div className={s.metrics}>
        <div className={s.metric}>
          <div className={s.metricValue}>{m.extraMiles === null ? "–" : `+${miles(m.extraMiles)}`}</div>
          <div className={s.metricLabel}>Extra miles</div>
        </div>
        <div className={s.metric}>
          <div className={s.metricValue}>{m.extraDrivingMinutes === null ? "–" : `+${mins(m.extraDrivingMinutes)}`}</div>
          <div className={s.metricLabel}>Extra driving</div>
        </div>
        <div className={s.metric}>
          <div className={s.metricValue}>{mins(m.extraWaitingMinutes)}</div>
          <div className={s.metricLabel}>Waiting</div>
        </div>
        <div className={s.metric}>
          <div className={s.metricValue} style={{ color: m.spareMinutes !== null && m.spareMinutes < (settings?.goodMinSpareMinutes ?? 15) ? "#92400E" : undefined }}>
            {mins(m.spareMinutes)}
          </div>
          <div className={s.metricLabel}>Spare after {settings?.safetyMarginMinutes ?? 30}-min margin</div>
        </div>
      </div>
      {m.collection ? (
        <p className={s.reason}>
          Lands {hhmm(m.collection.landingMs)} · collect about {hhmm(m.collection.plannedCollectionMs)} · latest {hhmm(m.collection.latestCollectionMs)} (planning assumptions, not guarantees).
        </p>
      ) : null}
      <div className={s.row} style={{ marginTop: 8 }}>
        {m.provisional ? <Pill tone="provisional">Provisional</Pill> : null}
        {!m.routesVerified ? <Pill tone="grey">Includes estimates</Pill> : null}
      </div>
      {m.reasons.length ? (
        <ul className={s.reason} style={{ paddingLeft: 18, marginBottom: 0 }}>
          {m.reasons.slice(0, 4).map((r) => (
            <li key={r}>{r.charAt(0).toUpperCase() + r.slice(1)}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function CheckView({ ownerKey, home, initialDate, settings, onSaved }: { ownerKey: string; home: SjPlace | null; initialDate: string; settings: SmartJourneySettings | null; onSaved: () => void }) {
  const [from, setFrom] = useState<SjStoredPlace | null>(null);
  const [to, setTo] = useState<SjStoredPlace | null>(null);
  const [date, setDate] = useState(initialDate);
  const [time, setTime] = useState("09:00");
  const [type, setType] = useState<SjEnquiryType>("standard");
  const [label, setLabel] = useState("");
  const [result, setResult] = useState<SjMatchResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");
  const [showExcluded, setShowExcluded] = useState(false);

  useEffect(() => setDate(initialDate), [initialDate]);
  useEffect(() => {
    // Airport type follows the places chosen, by the customer-offer rule: airport to airport is an airport collection.
    setType(journeyType(from?.airportCode, to?.airportCode));
  }, [from?.airportCode, to?.airportCode]);

  const enquiry = (): SjEnquiryInput | null => (from && to ? { from, to, date, time, type, ...(label.trim() ? { label: label.trim() } : {}) } : null);

  const check = async () => {
    const e = enquiry();
    if (!e) return setError("Choose where the passenger starts and finishes.");
    setBusy(true);
    setError("");
    setSaved("");
    try {
      const r = await smartJourneyApi.check(ownerKey, e);
      setResult(r.result);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  const save = async () => {
    const e = enquiry();
    if (!e) return;
    setBusy(true);
    try {
      await smartJourneyApi.saveOpportunity(ownerKey, e);
      setSaved("Saved. It will be re-checked whenever you open Saved, and archived after its date.");
      onSaved();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const fits = result?.matches.filter((m) => m.rating !== "no_fit") ?? [];
  const noFits = result?.matches.filter((m) => m.rating === "no_fit") ?? [];

  return (
    <>
      <section className={s.card}>
        <h3 className={s.cardTitle}>Check an enquiry</h3>
        <p className={s.muted} style={{ marginBottom: 12 }}>
          See if a passenger&rsquo;s journey fits around your diary. Nothing is sent to the customer and no price is changed.
        </p>
        <PlacePicker id="check-from" label="Passenger pickup" value={from} onChange={setFrom} home={home} />
        <PlacePicker id="check-to" label="Passenger drop-off" value={to} onChange={setTo} home={home} />
        <div className={s.twoCol}>
          <label className={s.field}>
            <span className={s.fieldLabel}>Date</span>
            <input className={s.input} type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
          <label className={s.field}>
            <span className={s.fieldLabel}>{type === "airport_collection" ? "Flight landing time" : type === "airport_dropoff" ? "Pickup time (for the flight)" : "Pickup time"}</span>
            <input className={s.input} type="time" value={time} onChange={(e) => setTime(e.target.value)} />
          </label>
        </div>
        {type !== "standard" ? (
          <p className={s.reason} style={{ marginTop: -4, marginBottom: 12 }}>
            {type === "airport_collection"
              ? collectionNote(time, settings, Boolean(airportByName(to)))
              : "Airport drop-off: the time the passenger must be collected to make the flight. Never suggested later."}
          </p>
        ) : null}
        <label className={s.field}>
          <span className={s.fieldLabel}>Name or note (optional)</span>
          <input className={s.input} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. Phone enquiry, Mrs B" maxLength={120} />
        </label>
        <button type="button" className={`${s.btn} ${s.btnPrimary}`} style={{ width: "100%" }} disabled={busy || !from || !to} onClick={check} data-sj="check">
          {busy ? "Checking…" : "Check fit"}
        </button>
      </section>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {saved ? <Notice kind="success">{saved}</Notice> : null}
      {result ? (
        <>
          {result.enquiryBlockedReason ? <Notice kind="warning">Not offerable: {result.enquiryBlockedReason}.</Notice> : null}
          <h3 className={s.sectionLabel}>{fits.length ? `${fits.length} way${fits.length === 1 ? "" : "s"} it fits` : "No good fit"}</h3>
          {fits.map((m) => (
            <MatchCard key={`${m.movementId}-${m.pickupMs}`} m={m} settings={settings} />
          ))}
          {!fits.length && noFits.length ? (
            <>
              <p className={s.muted} style={{ margin: "0 4px 10px" }}>
                Closest option, and why it doesn&rsquo;t work:
              </p>
              <MatchCard m={noFits[0]} settings={settings} />
            </>
          ) : null}
          {!result.matches.length && !result.enquiryBlockedReason ? (
            <div className={s.card}>
              <p className={s.muted}>No empty drive that day could carry this passenger.</p>
            </div>
          ) : null}
          {result.excluded.length ? (
            <>
              <button type="button" className={`${s.btn} ${s.btnSmall}`} onClick={() => setShowExcluded((v) => !v)} style={{ margin: "0 0 10px" }}>
                {showExcluded ? "Hide" : "Show"} {result.excluded.length} left out (detour over {settings?.recommendMaxExtraMiles ?? 30} extra miles)
              </button>
              {showExcluded ? result.excluded.map((m) => <MatchCard key={`x-${m.movementId}`} m={m} settings={settings} />) : null}
            </>
          ) : null}
          {!result.enquiryBlockedReason ? (
            <button type="button" className={`${s.btn} ${s.btnNavy}`} style={{ width: "100%" }} disabled={busy} onClick={save} data-sj="save-opportunity">
              Save this opportunity
            </button>
          ) : null}
        </>
      ) : null}
    </>
  );
}

/* ---------------------------------------------------------------- saved opportunities */

function SavedView({ ownerKey, refresh }: { ownerKey: string; refresh: number }) {
  const [items, setItems] = useState<SjOpportunityView[] | null>(null);
  const [archived, setArchived] = useState(false);
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState("");

  const load = useCallback(async () => {
    setError("");
    try {
      const r = await smartJourneyApi.opportunities(ownerKey, archived);
      setItems(r.opportunities);
    } catch (e) {
      setError(errorText(e));
    }
  }, [ownerKey, archived]);
  useEffect(() => {
    void load();
  }, [load, refresh]);

  const act = async (id: string, action: "archive" | "restore") => {
    setBusyId(id);
    try {
      await smartJourneyApi.archiveOpportunity(ownerKey, id, action);
      await load();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusyId("");
    }
  };

  const stateView = (o: SjOpportunityView) =>
    o.state === "valid"
      ? { tone: "confirmed" as const, text: "Still fits" }
      : o.state === "changed"
        ? { tone: "possible" as const, text: "Changed" }
        : o.state === "no_longer_valid"
          ? { tone: "unavailable" as const, text: "No longer fits" }
          : { tone: "grey" as const, text: o.archivedReason === "date_passed" ? "Archived · date passed" : "Archived" };
  const ratingPill = (r: string | undefined) =>
    r === "good" ? <Pill tone="good">Good fit</Pill> : r === "possible" ? <Pill tone="possible">Possible</Pill> : r ? <Pill tone="grey">Doesn&rsquo;t fit</Pill> : null;
  const figures = (a: NonNullable<SjOpportunityView["assessment"]>, muted = false) => (
    <div className={s.facts} style={muted ? { color: "#5B6B80" } : undefined}>
      <span className={s.fact}>
        Pickup <strong style={muted ? { color: "#5B6B80" } : undefined}>{a.pickupMs ? hhmm(a.pickupMs) : "–"}</strong>
      </span>
      <span className={s.fact}>+{miles(a.extraMiles)}</span>
      <span className={s.fact}>+{mins(a.extraDrivingMinutes)} driving</span>
      <span className={s.fact}>{mins(a.spareMinutes)} spare after the margin</span>
    </div>
  );

  return (
    <>
      <div className={s.spread} style={{ margin: "4px 4px 10px" }}>
        <h3 className={s.sectionLabel} style={{ margin: 0 }}>
          Saved opportunities
        </h3>
        <button type="button" className={`${s.btn} ${s.btnSmall}`} onClick={() => setArchived((v) => !v)}>
          {archived ? "Hide archived" : "Show archived"}
        </button>
      </div>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {items === null ? <p className={s.empty}>Loading…</p> : null}
      {items?.length === 0 ? (
        <div className={s.card}>
          <p className={s.muted}>Nothing saved yet. Check an enquiry and tap &ldquo;Save this opportunity&rdquo;.</p>
        </div>
      ) : null}
      {items?.map((o) => {
        const st = stateView(o);
        return (
          <div key={o.id} className={s.card} style={o.status === "archived" ? { opacity: 0.8 } : undefined}>
            <div className={s.spread}>
              <div className={s.row}>
                <span className={s.time}>
                  {dayLabel(o.enquiry.date)} · {o.enquiry.time}
                </span>
              </div>
              <Pill tone={st.tone}>{st.text}</Pill>
            </div>
            {o.label ? <p className={s.kind} style={{ margin: "4px 0 0" }}>{o.label}</p> : null}
            <Route from={o.enquiry.from} to={o.enquiry.to} />
            {o.status === "saved" && o.state === "valid" && o.current ? (
              <>
                <div className={s.row} style={{ marginTop: 8 }}>
                  {ratingPill(o.current.rating)}
                  {o.current.provisional ? <Pill tone="provisional">Provisional</Pill> : null}
                </div>
                {figures(o.current)}
                {o.current.rating === "possible" && o.current.spareMinutes !== null && o.current.spareMinutes < 15 ? (
                  <p className={s.reason}>Tight: only {mins(o.current.spareMinutes)} spare after the safety margin.</p>
                ) : null}
              </>
            ) : null}
            {o.status === "saved" && o.state !== "valid" ? (
              <>
                {o.assessment ? (
                  <div className={s.before}>
                    <div className={s.row}>
                      <span className={s.beforeLabel}>When saved</span>
                      {ratingPill(o.assessment.rating)}
                    </div>
                    {figures(o.assessment, true)}
                  </div>
                ) : null}
                <div className={s.now}>
                  <div className={s.row}>
                    <span className={s.beforeLabel}>Now</span>
                    {o.current && o.current.rating !== "no_fit" ? ratingPill(o.current.rating) : <Pill tone="unavailable">No current fit</Pill>}
                    {o.current?.provisional ? <Pill tone="provisional">Provisional</Pill> : null}
                  </div>
                  {o.current && o.current.rating !== "no_fit" ? figures(o.current) : <p className={s.reason}>No empty drive fits this journey any more.</p>}
                </div>
              </>
            ) : null}
            {o.changes.length ? (
              <ul className={s.reason} style={{ paddingLeft: 18, marginBottom: 0 }}>
                {o.changes.map((c) => (
                  <li key={c}>{c}</li>
                ))}
              </ul>
            ) : null}
            <div className={s.actions}>
              {o.status === "saved" ? (
                <button type="button" className={`${s.btn} ${s.btnSmall}`} disabled={busyId === o.id} onClick={() => act(o.id, "archive")}>
                  Archive
                </button>
              ) : (
                <button type="button" className={`${s.btn} ${s.btnSmall}`} disabled={busyId === o.id} onClick={() => act(o.id, "restore")}>
                  Restore
                </button>
              )}
            </div>
          </div>
        );
      })}
    </>
  );
}

/* ---------------------------------------------------------------- manual journeys */

type Draft = {
  id?: string;
  kind: SjManualJourney["kind"];
  label: string;
  externalSource: "ots" | "telephone" | "cash" | "other";
  confirmed: boolean;
  date: string;
  time: string;
  endTime: string;
  from: SjStoredPlace | null;
  to: SjStoredPlace | null;
  repeats: boolean;
  weekdays: number[];
  until: string;
  note: string;
};

function draftOf(j?: SjManualJourney): Draft {
  if (!j) {
    const d = todayYmd();
    return { kind: "external_booking", label: "", externalSource: "ots", confirmed: true, date: d, time: "09:00", endTime: "", from: null, to: null, repeats: false, weekdays: [], until: addDays(d, 84), note: "" };
  }
  return {
    id: j.id,
    kind: j.kind,
    label: j.label,
    externalSource: j.externalSource ?? "ots",
    confirmed: j.confirmed,
    date: j.date,
    time: j.time,
    endTime: j.endTime ?? "",
    from: j.from,
    to: j.to,
    repeats: !!j.recurrence,
    weekdays: j.recurrence?.weekdays ?? [weekday(j.date)],
    until: j.recurrence?.until ?? addDays(j.date, 84),
    note: j.note ?? "",
  };
}

function JourneyForm({ ownerKey, home, initial, onDone, onCancel }: { ownerKey: string; home: SjPlace | null; initial?: SjManualJourney; onDone: (warning?: string) => void; onCancel: () => void }) {
  const [d, setD] = useState<Draft>(() => draftOf(initial));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD((x) => ({ ...x, [k]: v }));

  const submit = async () => {
    setBusy(true);
    setError("");
    const journey: Partial<SjManualJourney> & Record<string, unknown> = {
      ...(d.id ? { id: d.id } : {}),
      kind: d.kind,
      label: d.label.trim(),
      date: d.date,
      time: d.time,
      endTime: d.endTime || null,
      from: d.from ?? undefined,
      to: d.to ?? undefined,
      note: d.note.trim(),
      ...(d.kind === "external_booking" ? { externalSource: d.externalSource, confirmed: d.confirmed } : {}),
      recurrence: d.repeats ? { weekdays: d.weekdays, until: d.until, skipDates: initial?.recurrence?.skipDates ?? [] } : null,
    };
    try {
      const r = d.id ? await smartJourneyApi.updateJourney(ownerKey, journey) : await smartJourneyApi.addJourney(ownerKey, journey);
      onDone(r.availabilityWarning);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const occupies = d.kind !== "planned_empty";
  const top = useRef<HTMLElement | null>(null);
  useEffect(() => {
    top.current?.scrollIntoView({ block: "start" });
  }, []);
  return (
    <section className={s.card} ref={top}>
      <h3 className={s.cardTitle}>{d.id ? "Edit journey" : "Add a journey"}</h3>
      <div className={s.field}>
        <span className={s.fieldLabel}>Type</span>
        <div className={s.chips} role="radiogroup" aria-label="Type of journey">
          {(Object.keys(MANUAL_KIND) as SjManualJourney["kind"][]).map((k) => (
            <button key={k} type="button" role="radio" aria-checked={d.kind === k} className={`${s.chip} ${d.kind === k ? s.chipOn : ""}`} onClick={() => set("kind", k)}>
              {MANUAL_KIND[k].label}
            </button>
          ))}
        </div>
        <span className={s.fieldHint}>{MANUAL_KIND[d.kind].hint}</span>
      </div>
      <label className={s.field}>
        <span className={s.fieldLabel}>Short label</span>
        <input className={s.input} value={d.label} onChange={(e) => set("label", e.target.value)} maxLength={120} placeholder={d.kind === "external_booking" ? "e.g. OTS job – 2 passengers" : "e.g. Drive to Armagh"} />
      </label>
      {d.kind === "external_booking" ? (
        <>
          <div className={s.field}>
            <span className={s.fieldLabel}>Where it came from</span>
            <div className={s.chips}>
              {(["ots", "telephone", "cash", "other"] as const).map((src) => (
                <button key={src} type="button" className={`${s.chip} ${d.externalSource === src ? s.chipOn : ""}`} onClick={() => set("externalSource", src)}>
                  {src === "ots" ? "OTS" : src[0].toUpperCase() + src.slice(1)}
                </button>
              ))}
            </div>
          </div>
          <div className={s.field}>
            <div className={s.switchRow}>
              <span>
                <span className={s.fieldLabel}>Confirmed</span>
                <span className={s.fieldHint} style={{ marginTop: 0 }}>
                  Off = still being arranged. Drives next to it are shown as provisional.
                </span>
              </span>
              <button type="button" role="switch" aria-checked={d.confirmed} aria-label="Confirmed" className={`${s.toggle} ${d.confirmed ? s.toggleOn : ""}`} onClick={() => set("confirmed", !d.confirmed)} />
            </div>
          </div>
        </>
      ) : null}
      <div className={s.twoCol}>
        <label className={s.field}>
          <span className={s.fieldLabel}>{d.repeats ? "First date" : "Date"}</span>
          <input className={s.input} type="date" value={d.date} onChange={(e) => set("date", e.target.value)} />
        </label>
        <label className={s.field}>
          <span className={s.fieldLabel}>{d.from?.airportCode && !d.to?.airportCode ? "Flight landing time" : "Start time"}</span>
          <input className={s.input} type="time" value={d.time} onChange={(e) => set("time", e.target.value)} />
        </label>
      </div>
      <label className={s.field}>
        <span className={s.fieldLabel}>{d.kind === "personal" ? "Free again at" : "Finished by (optional)"}</span>
        <input className={s.input} type="time" value={d.endTime} onChange={(e) => set("endTime", e.target.value)} required={d.kind === "personal"} />
        <span className={s.fieldHint}>
          {d.kind === "personal"
            ? "Needed so the diary knows how long the car is busy. An earlier time than the start means the next day."
            : "Add it if the car is busy longer than the drive (waiting, a return). An earlier time than the start means the next day."}
        </span>
      </label>
      <PlacePicker id="j-from" label="From" value={d.from} onChange={(p) => set("from", p)} home={home} />
      <PlacePicker id="j-to" label="To" value={d.to} onChange={(p) => set("to", p)} home={home} />
      <div className={s.field}>
        <div className={s.switchRow}>
          <span className={s.fieldLabel}>Repeats every week</span>
          <button
            type="button"
            role="switch"
            aria-checked={d.repeats}
            aria-label="Repeats every week"
            className={`${s.toggle} ${d.repeats ? s.toggleOn : ""}`}
            onClick={() => setD((x) => ({ ...x, repeats: !x.repeats, weekdays: x.weekdays.length ? x.weekdays : [weekday(x.date)] }))}
          />
        </div>
        {d.repeats ? (
          <>
            <div className={s.chips} style={{ marginTop: 8 }}>
              {[1, 2, 3, 4, 5, 6, 0].map((w) => (
                <button
                  key={w}
                  type="button"
                  aria-pressed={d.weekdays.includes(w)}
                  className={`${s.chip} ${d.weekdays.includes(w) ? s.chipOn : ""}`}
                  onClick={() => set("weekdays", d.weekdays.includes(w) ? d.weekdays.filter((x) => x !== w) : [...d.weekdays, w])}
                >
                  {WEEKDAYS[w]}
                </button>
              ))}
            </div>
            <label className={s.field} style={{ marginTop: 10 }}>
              <span className={s.fieldLabel}>Until</span>
              <input className={s.input} type="date" value={d.until} onChange={(e) => set("until", e.target.value)} />
            </label>
          </>
        ) : null}
      </div>
      <label className={s.field}>
        <span className={s.fieldLabel}>Note (optional)</span>
        <textarea className={s.textarea} rows={2} value={d.note} onChange={(e) => set("note", e.target.value)} maxLength={500} />
      </label>
      {occupies ? (
        <Notice kind="warning">
          This doesn&rsquo;t change when customers can book. If it means you can&rsquo;t take bookings then, block that time in Availability as well.
        </Notice>
      ) : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      <div className={s.actions}>
        <button type="button" className={`${s.btn} ${s.btnPrimary}`} disabled={busy} onClick={submit} data-sj="save-journey">
          {busy ? "Saving…" : d.id ? "Save changes" : "Add journey"}
        </button>
        <button type="button" className={s.btn} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </section>
  );
}

function JourneysView({ ownerKey, home, onChanged }: { ownerKey: string; home: SjPlace | null; onChanged: () => void }) {
  const [items, setItems] = useState<SjManualJourney[] | null>(null);
  const [editing, setEditing] = useState<SjManualJourney | "new" | null>(null);
  const [confirmDelete, setConfirmDelete] = useState("");
  const [warning, setWarning] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      const r = await smartJourneyApi.journeys(ownerKey);
      setItems([...r.journeys].sort((a, b) => `${a.date}${a.time}`.localeCompare(`${b.date}${b.time}`)));
    } catch (e) {
      setError(errorText(e));
    }
  }, [ownerKey]);
  useEffect(() => {
    void load();
  }, [load]);

  const remove = async (id: string) => {
    try {
      await smartJourneyApi.deleteJourney(ownerKey, id);
      setConfirmDelete("");
      await load();
      onChanged();
    } catch (e) {
      setError(errorText(e));
    }
  };

  if (editing) {
    return (
      <JourneyForm
        ownerKey={ownerKey}
        home={home}
        initial={editing === "new" ? undefined : editing}
        onCancel={() => setEditing(null)}
        onDone={async (w) => {
          setEditing(null);
          setWarning(w ?? "");
          await load();
          onChanged();
        }}
      />
    );
  }

  return (
    <>
      {warning ? <Notice kind="warning">{warning}</Notice> : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      <button type="button" className={`${s.btn} ${s.btnPrimary}`} style={{ width: "100%", marginBottom: 10 }} onClick={() => { setWarning(""); setEditing("new"); }} data-sj="add-journey">
        + Add a journey
      </button>
      <p className={s.muted} style={{ margin: "0 4px 10px" }}>
        Jobs and drives that aren&rsquo;t website bookings. They&rsquo;re kept here only: not added to Google Calendar, and customer availability is never changed.
      </p>
      {items === null ? <p className={s.empty}>Loading…</p> : null}
      {items?.length === 0 ? (
        <div className={s.card}>
          <p className={s.muted}>No journeys added yet.</p>
        </div>
      ) : null}
      {items?.map((j) => (
        <div key={j.id} className={s.card}>
          <div className={s.spread}>
            <div className={s.row}>
              <span className={s.time}>
                {j.recurrence ? j.time : `${dayLabel(j.date)} · ${j.time}`}
                {j.endTime ? `–${j.endTime}` : ""}
              </span>
              <span className={s.kind}>{j.label}</span>
            </div>
            {j.kind === "external_booking" ? (
              j.confirmed ? <Pill tone="confirmed">Confirmed</Pill> : <Pill tone="provisional">Provisional</Pill>
            ) : (
              <Pill tone={j.kind === "planned_empty" ? "owner" : "grey"}>{MANUAL_KIND[j.kind].label}</Pill>
            )}
          </div>
          <Route from={j.from} to={j.to} />
          <div className={s.facts}>
            {j.kind === "external_booking" ? <span className={s.fact}>{j.externalSource === "ots" ? "OTS" : (j.externalSource ?? "").replace(/^./, (c) => c.toUpperCase())}</span> : null}
            {j.recurrence ? (
              <span className={s.fact}>
                Every {j.recurrence.weekdays.map((w) => WEEKDAYS[w]).join(", ")} · {dayLabel(j.date, { day: "numeric", month: "short" })} to {dayLabel(j.recurrence.until, { day: "numeric", month: "short" })}
              </span>
            ) : null}
          </div>
          {j.note ? <p className={s.reason}>{j.note}</p> : null}
          <div className={s.actions}>
            <button type="button" className={`${s.btn} ${s.btnSmall}`} onClick={() => setEditing(j)}>
              Edit
            </button>
            {confirmDelete === j.id ? (
              <>
                <button type="button" className={`${s.btn} ${s.btnSmall} ${s.btnDanger}`} onClick={() => remove(j.id)}>
                  Delete{j.recurrence ? " every repeat" : ""}
                </button>
                <button type="button" className={`${s.btn} ${s.btnSmall}`} onClick={() => setConfirmDelete("")}>
                  Keep
                </button>
              </>
            ) : (
              <button type="button" className={`${s.btn} ${s.btnSmall} ${s.btnDanger}`} onClick={() => setConfirmDelete(j.id)}>
                Delete
              </button>
            )}
          </div>
        </div>
      ))}
    </>
  );
}

/* ---------------------------------------------------------------- settings */

const SETTING_GROUPS: { title: string; note?: string; fields: { key: keyof SmartJourneySettings; label: string; unit: "min" | "mi"; hint?: string }[] }[] = [
  {
    title: "Your diary",
    fields: [
      { key: "listMinEmptyMiles", label: "List empty drives from", unit: "mi", hint: "Shorter drives still match; they just aren't listed." },
      { key: "safetyMarginMinutes", label: "Safety margin before the next job", unit: "min", hint: "A longer buffer already on a job is kept." },
      { key: "homeBetweenExtraMinutes", label: "Go home between jobs if there's at least", unit: "min", hint: "On top of the drive home and back out." },
    ],
  },
  {
    title: "Airports",
    note: "Planning assumptions, not guarantees that a passenger will be ready.",
    fields: [
      { key: "airportCollectionReadyMinutes", label: "Landing to passenger ready", unit: "min" },
      { key: "airportCollectionWaitMinutes", label: "Waiting included on a collection", unit: "min" },
      { key: "airportCollectionLaterMinutes", label: "Collection may be suggested later by up to", unit: "min" },
      { key: "airportDropoffEarlierMinutes", label: "Drop-off may be suggested earlier by up to", unit: "min" },
    ],
  },
  {
    title: "Matching",
    fields: [
      { key: "flexEarlierMinutes", label: "Other pickups: earlier by up to", unit: "min" },
      { key: "flexLaterMinutes", label: "Other pickups: later by up to", unit: "min" },
      { key: "emptyDriveFlexMinutes", label: "An empty drive may move by up to", unit: "min" },
      { key: "goodMaxExtraMiles", label: "Good fit: extra miles up to", unit: "mi" },
      { key: "goodMaxExtraMinutes", label: "Good fit: extra driving up to", unit: "min" },
      { key: "goodMaxShiftMinutes", label: "Good fit: pickup moved by up to", unit: "min" },
      { key: "goodMinSpareMinutes", label: "Good fit: spare time at least", unit: "min" },
      { key: "recommendMaxExtraMiles", label: "Leave out detours over", unit: "mi" },
    ],
  },
];

/* ---------------------------------------------------------------- customer offers + reservations (Stage 2c) */

function CustomerOffersControls({ ownerKey }: { ownerKey: string }) {
  const [sw, setSw] = useState<SjOffersSwitch | null>(null);
  const [status, setStatus] = useState<SjActivationStatus | null>(null);
  const [report, setReport] = useState<SjActivationReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmOff, setConfirmOff] = useState(false);

  const load = useCallback(() => {
    smartJourneyApi.offersSwitch(ownerKey).then(setSw).catch((e) => setError(errorText(e)));
    smartJourneyApi.activationStatus(ownerKey).then(setStatus).catch(() => undefined);
  }, [ownerKey]);
  useEffect(load, [load]);

  const setOffers = async (enabled: boolean) => {
    setBusy(true);
    setError("");
    try {
      setSw(await smartJourneyApi.setOffersSwitch(ownerKey, enabled));
      setConfirmOff(false);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const check = async (dryRun: boolean) => {
    setBusy(true);
    setError("");
    try {
      setReport(await smartJourneyApi.activate(ownerKey, dryRun));
      load();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const modeText = status ? (status.mode === "enforce" ? "On: every booking channel reserves its time" : status.mode === "shadow" ? "Watching only (never blocks a booking)" : "Off on this server") : "…";
  return (
    <>
      <section className={s.card} data-sj="offers-switch">
        <div className={s.switchRow}>
          <span>
            <span className={s.fieldLabel}>Smart Journey fares for customers</span>
            <span className={s.fieldHint} style={{ marginTop: 0 }}>
              {sw?.allowedOnThisServer === false
                ? "Not switched on for customers on this server yet."
                : sw?.enabled
                  ? "On: suitable quotes show an optional Smart Journey fare, 24 hours a day."
                  : "Off: customers only see the normal quote."}
            </span>
          </span>
          {sw?.enabled ? (
            confirmOff ? (
              <button type="button" className={`${s.btn} ${s.btnSmall} ${s.btnDanger}`} disabled={busy} onClick={() => setOffers(false)} data-sj="offers-off">
                Stop offers
              </button>
            ) : (
              <button type="button" role="switch" aria-checked={true} aria-label="Smart Journey fares on" className={`${s.toggle} ${s.toggleOn}`} onClick={() => setConfirmOff(true)} />
            )
          ) : (
            <button
              type="button"
              role="switch"
              aria-checked={false}
              aria-label="Smart Journey fares off"
              className={s.toggle}
              disabled={busy || sw?.allowedOnThisServer === false}
              onClick={() => setOffers(true)}
              data-sj="offers-on"
            />
          )}
        </div>
        <p className={s.fieldHint}>Emergency switch: turning it off stops new offers at once. Confirmed bookings and payments already in progress are not affected.</p>
      </section>
      {error ? <Notice kind="error">{error}</Notice> : null}
      <section className={s.card} data-sj="reservations-activation">
        <h3 className={s.cardTitle}>Shared reservations</h3>
        <p className={s.muted} style={{ marginBottom: 8 }}>{modeText}</p>
        {status && status.mode !== "off" ? (
          <p className={s.fieldHint} style={{ marginTop: 0, marginBottom: 10 }}>
            {status.manualJourneysProtected} external bookings, school runs and personal times protected over the next 60 days.
          </p>
        ) : null}
        <div className={s.actions}>
          <button type="button" className={`${s.btn} ${s.btnSmall}`} disabled={busy} onClick={() => check(true)} data-sj="activation-check">
            Check bookings and open payments
          </button>
          {status && status.mode !== "off" ? (
            <button type="button" className={`${s.btn} ${s.btnSmall} ${s.btnNavy}`} disabled={busy} onClick={() => check(false)} data-sj="activation-apply">
              Protect them now
            </button>
          ) : null}
        </div>
        {report ? (
          <ul className={s.reason} style={{ paddingLeft: 18, marginTop: 10, marginBottom: 0 }} data-sj="activation-report">
            <li>
              {report.paidBookings.checked} upcoming confirmed bookings{report.dryRun ? " to protect" : `, ${report.paidBookings.claimed} protected`}
            </li>
            <li>
              {report.openPaymentPages.checked} payment pages still open{report.dryRun ? " to hold" : `, ${report.openPaymentPages.held} held`}
            </li>
            {report.manualJourneys ? <li>{report.manualJourneys.claimed} manual journeys added, {report.manualJourneys.released} removed</li> : null}
            {[...report.paidBookings.clashes, ...report.openPaymentPages.clashes, ...(report.manualJourneys?.clashes ?? [])].slice(0, 5).map((c) => (
              <li key={c} style={{ color: "#92400E" }}>
                Check: {c}
              </li>
            ))}
          </ul>
        ) : null}
      </section>
    </>
  );
}

function SettingsView({ ownerKey, data, onSaved }: { ownerKey: string; data: SjSettingsResponse; onSaved: (r: SjSettingsResponse) => void }) {
  const [values, setValues] = useState<SmartJourneySettings>(data.settings);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [error, setError] = useState("");
  const [confirmOff, setConfirmOff] = useState(false);

  const save = async (body: { activated?: boolean; settings?: Partial<SmartJourneySettings> }, ok: string) => {
    setBusy(true);
    setError("");
    setMsg("");
    try {
      const r = await smartJourneyApi.saveSettings(ownerKey, body);
      setValues(r.settings);
      onSaved({ ...data, ...r });
      setMsg(ok);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {msg ? <Notice kind="success">{msg}</Notice> : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      {SETTING_GROUPS.map((g) => (
        <section key={g.title} className={s.card}>
          <h3 className={s.cardTitle}>{g.title}</h3>
          {g.note ? <p className={s.muted} style={{ marginBottom: 10 }}>{g.note}</p> : null}
          {g.fields.map((f) => (
            <label key={f.key} className={s.field}>
              <span className={s.fieldLabel}>{f.label}</span>
              <div className={s.row} style={{ flexWrap: "nowrap" }}>
                <input
                  className={s.input}
                  style={{ maxWidth: 120 }}
                  type="number"
                  inputMode="numeric"
                  min={0}
                  value={values[f.key]}
                  onChange={(e) => setValues((v) => ({ ...v, [f.key]: Number(e.target.value) }))}
                />
                <span className={s.muted}>{f.unit === "mi" ? "miles" : "minutes"}</span>
              </div>
              {f.hint ? <span className={s.fieldHint}>{f.hint}</span> : null}
            </label>
          ))}
        </section>
      ))}
      <div className={s.actions} style={{ marginBottom: 14 }}>
        <button type="button" className={`${s.btn} ${s.btnPrimary}`} disabled={busy} onClick={() => save({ settings: values }, "Settings saved.")} data-sj="save-settings">
          Save settings
        </button>
        {data.defaults ? (
          <button type="button" className={s.btn} disabled={busy} onClick={() => save({ settings: data.defaults }, "Back to the agreed defaults.")}>
            Reset to defaults
          </button>
        ) : null}
      </div>
      <CustomerOffersControls ownerKey={ownerKey} />
      <BelfastDublinPilotControls ownerKey={ownerKey} />
      <section className={s.card}>
        <div className={s.switchRow}>
          <span>
            <span className={s.fieldLabel}>Smart Journey is on</span>
            <span className={s.fieldHint} style={{ marginTop: 0 }}>
              Owner-only planning. Turning it off hides the diary; your journeys and saved opportunities are kept.
            </span>
          </span>
          {confirmOff ? (
            <button type="button" className={`${s.btn} ${s.btnSmall} ${s.btnDanger}`} disabled={busy} onClick={() => save({ activated: false }, "Smart Journey is off.")}>
              Turn off
            </button>
          ) : (
            <button type="button" role="switch" aria-checked={true} aria-label="Smart Journey on" className={`${s.toggle} ${s.toggleOn}`} onClick={() => setConfirmOff(true)} />
          )}
        </div>
      </section>
    </>
  );
}

/* ---------------------------------------------------------------- pricing (Stage 2b) */

const VEHICLES: { id: SjVehicleClass; label: string }[] = [
  { id: "standard", label: "Standard saloon" },
  { id: "estate", label: "Estate" },
  { id: "seven_seater", label: "8-Seater" },
  { id: "business", label: "Business Class" },
];

function gbp(n: number): string {
  return `£${n.toFixed(2).replace(/\.00$/, "")}`;
}

function MoneyInput({ value, onChange, step = 1, label, suffix }: { value: number; onChange: (n: number) => void; step?: number; label: string; suffix?: string }) {
  return (
    <div className={s.row} style={{ flexWrap: "nowrap" }}>
      {suffix ? null : <span className={s.muted}>£</span>}
      <input
        className={s.input}
        style={{ maxWidth: 110 }}
        type="number"
        inputMode="decimal"
        min={0}
        step={step}
        aria-label={label}
        value={Number.isFinite(value) ? value : 0}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      {suffix ? <span className={s.muted}>{suffix}</span> : null}
    </div>
  );
}

function OverrideEditor({ ownerKey, candidate, onSaved }: { ownerKey: string; candidate: SjPricingCandidate; onSaved: () => void }) {
  const existing = candidate.override;
  const [mode, setMode] = useState<"discount" | "fixed" | "minimum" | "none">(
    existing?.noOffer ? "none" : existing?.fixedFareGbp !== undefined ? "fixed" : existing?.discountPercent !== undefined || existing?.minimumPriceGbp === undefined ? "discount" : "minimum",
  );
  const [discount, setDiscount] = useState<number>(existing?.discountPercent ?? 20);
  const [fixed, setFixed] = useState<number>(existing?.fixedFareGbp ?? 50);
  const [minimum, setMinimum] = useState<number>(existing?.minimumPriceGbp ?? 40);
  const [tolls, setTolls] = useState<number>(existing?.extraCostsGbp ?? 0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const when = candidate.pickupMs ? ` · ${dayLabel(londonYmd(candidate.pickupMs))} ${hhmm(candidate.pickupMs)}` : "";
  const save = async (clear = false) => {
    if (!candidate.driveKey) return;
    setBusy(true);
    setError("");
    try {
      await smartJourneyApi.savePricing(ownerKey, {
        override: clear
          ? { driveKey: candidate.driveKey, clear: true }
          : {
              driveKey: candidate.driveKey,
              label: `${candidate.driveLabel}${when}`,
              ...(mode === "none" ? { noOffer: true } : mode === "discount" ? { discountPercent: discount } : mode === "fixed" ? { fixedFareGbp: fixed } : { minimumPriceGbp: minimum }),
              ...(mode !== "none" && tolls > 0 ? { extraCostsGbp: tolls } : {}),
            },
      });
      onSaved();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div style={{ marginTop: 10, paddingTop: 10, borderTop: "1px solid rgba(7,28,56,0.1)" }} data-sj="override-editor">
      <span className={s.fieldLabel}>This drive only</span>
      <div className={s.segmented} role="radiogroup" aria-label="Price for this drive" style={{ margin: "6px 0 10px", display: "grid", gridTemplateColumns: "1fr 1fr", gap: 4 }}>
        {(
          [
            ["discount", "Discount"],
            ["fixed", "Fixed fare"],
            ["minimum", "Minimum"],
            ["none", "No offer"],
          ] as const
        ).map(([id, label]) => (
          <button key={id} type="button" role="radio" aria-checked={mode === id} className={`${s.segBtn} ${mode === id ? s.segBtnOn : ""}`} onClick={() => setMode(id)}>
            {label}
          </button>
        ))}
      </div>
      {mode === "discount" ? <MoneyInput label="Discount for this drive" value={discount} onChange={setDiscount} suffix="% off" /> : null}
      {mode === "fixed" ? <MoneyInput label="Fixed fare for this drive" value={fixed} onChange={setFixed} step={1} /> : null}
      {mode === "minimum" ? <MoneyInput label="Minimum fare for this drive" value={minimum} onChange={setMinimum} step={0.5} /> : null}
      {mode === "none" ? <p className={s.reason}>Customers see the normal fare for any journey using this drive.</p> : null}
      {mode !== "none" ? (
        <label className={s.field} style={{ marginTop: 10 }}>
          <span className={s.fieldLabel}>Tolls or other costs on this drive</span>
          <MoneyInput label="Tolls or other costs on this drive" value={tolls} onChange={setTolls} step={0.1} />
        </label>
      ) : null}
      {mode !== "none" ? <p className={s.reason}>Your safeguards still apply: maximum discount, minimum fares and minimum contribution.</p> : null}
      {error ? <p className={s.reason} style={{ color: "#B91C1C" }}>{error}</p> : null}
      <div className={s.actions} style={{ marginTop: 10 }}>
        <button type="button" className={`${s.btn} ${s.btnSmall} ${s.btnPrimary}`} disabled={busy} onClick={() => save()} data-sj="save-override">
          Save for this drive
        </button>
        {existing ? (
          <button type="button" className={`${s.btn} ${s.btnSmall}`} disabled={busy} onClick={() => save(true)}>
            Use normal pricing
          </button>
        ) : null}
      </div>
    </div>
  );
}

function CandidateCard({ ownerKey, c, onChanged }: { ownerKey: string; c: SjPricingCandidate; onChanged: () => void }) {
  const [editing, setEditing] = useState(false);
  const o = c.offer;
  return (
    <div className={s.card}>
      <div className={s.spread}>
        <div className={s.row}>
          <span className={s.time}>{c.pickupMs ? hhmm(c.pickupMs) : "–"}</span>
          <span className={s.kind}>{c.matchType === "full_route" ? "on the way" : "with a detour"}{c.extraMiles !== null ? ` · +${miles(c.extraMiles)}` : ""}</span>
        </div>
        {o.offer ? <Pill tone="good">{gbp(o.priceGbp)}</Pill> : <Pill tone="grey">Normal fare</Pill>}
      </div>
      <p className={s.reason}>Uses {c.driveLabel}{c.override ? " · your price for this drive applies" : ""}</p>
      <ul className={s.reason} style={{ paddingLeft: 18, marginBottom: 0 }}>
        {[...o.explanation, ...(!o.offer && o.reason === "not_eligible" ? c.reasons.slice(1, 4) : [])].map((line) => (
          <li key={line}>{line.charAt(0).toUpperCase() + line.slice(1)}</li>
        ))}
      </ul>
      {c.driveKey ? (
        editing ? (
          <OverrideEditor
            ownerKey={ownerKey}
            candidate={c}
            onSaved={() => {
              setEditing(false);
              onChanged();
            }}
          />
        ) : (
          <button type="button" className={`${s.btn} ${s.btnSmall}`} style={{ marginTop: 10 }} onClick={() => setEditing(true)} data-sj="edit-override">
            {c.override ? "Change price for this drive" : "Set a price for this drive"}
          </button>
        )
      ) : null}
    </div>
  );
}

function PricingPreviewCard({ ownerKey, home, onChanged }: { ownerKey: string; home: SjPlace | null; onChanged: () => void }) {
  const [from, setFrom] = useState<SjStoredPlace | null>(null);
  const [to, setTo] = useState<SjStoredPlace | null>(null);
  const [date, setDate] = useState(todayYmd());
  const [time, setTime] = useState("09:00");
  const [vehicle, setVehicle] = useState<SjVehicleClass>("standard");
  const [passengers, setPassengers] = useState(1);
  const [suitcases, setSuitcases] = useState(1);
  const [fare, setFare] = useState("");
  const [result, setResult] = useState<SjPricingPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // Labels the time. The Worker ignores the type sent and works it out itself, by the same rule as for customers.
  const type = journeyType(airportByName(from), airportByName(to));

  const run = async () => {
    if (!from || !to) return setError("Choose where the passenger starts and finishes.");
    setBusy(true);
    setError("");
    try {
      const entered = Number(fare);
      setResult(
        await smartJourneyApi.pricingPreview(ownerKey, {
          from,
          to,
          date,
          time,
          type,
          vehicle,
          passengers,
          suitcases,
          ...(fare.trim() && Number.isFinite(entered) && entered > 0 ? { normalFareGbp: entered } : {}),
        }),
      );
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const best = result?.offer ?? null;
  // One customer sees one fare: the lower of the two, and an onward fare only while it is switched on.
  const onwardOffer = result?.onward?.enabled ? result.onward.offer : null;
  const onwardWins = Boolean(onwardOffer && (!best || onwardOffer.priceGbp < best.priceGbp));
  return (
    <>
      <section className={s.card}>
        <h3 className={s.cardTitle}>What would a customer pay?</h3>
        <p className={s.muted} style={{ marginBottom: 12 }}>
          Try a journey against your diary and these prices. Preview only: nothing is saved or sent.
        </p>
        <PlacePicker id="price-from" label="Passenger pickup" value={from} onChange={setFrom} home={home} />
        <PlacePicker id="price-to" label="Passenger drop-off" value={to} onChange={setTo} home={home} />
        <div className={s.twoCol}>
          <label className={s.field}>
            <span className={s.fieldLabel}>Date</span>
            <input className={s.input} type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
          <label className={s.field}>
            <span className={s.fieldLabel}>{type === "airport_collection" ? "Flight landing time" : "Pickup time"}</span>
            <input className={s.input} type="time" value={time} onChange={(e) => setTime(e.target.value)} />
          </label>
        </div>
        <label className={s.field}>
          <span className={s.fieldLabel}>Vehicle</span>
          <select className={s.select} value={vehicle} onChange={(e) => setVehicle(e.target.value as SjVehicleClass)}>
            {VEHICLES.map((v) => (
              <option key={v.id} value={v.id}>
                {v.label}
              </option>
            ))}
          </select>
        </label>
        <div className={s.twoCol}>
          <label className={s.field}>
            <span className={s.fieldLabel}>Passengers</span>
            <input className={s.input} type="number" inputMode="numeric" min={1} max={16} value={passengers} onChange={(e) => setPassengers(Number(e.target.value))} />
          </label>
          <label className={s.field}>
            <span className={s.fieldLabel}>Suitcases</span>
            <input className={s.input} type="number" inputMode="numeric" min={0} max={16} value={suitcases} onChange={(e) => setSuitcases(Number(e.target.value))} />
          </label>
        </div>
        <label className={s.field}>
          <span className={s.fieldLabel}>Normal fare (optional)</span>
          <input className={s.input} type="number" inputMode="decimal" min={0} step={0.01} value={fare} onChange={(e) => setFare(e.target.value)} placeholder="Leave blank to use the website price" />
          <span className={s.fieldHint}>Blank uses your website quote tool, exactly as a customer would get it.</span>
        </label>
        <button type="button" className={`${s.btn} ${s.btnPrimary}`} style={{ width: "100%" }} disabled={busy || !from || !to} onClick={run} data-sj="price-preview">
          {busy ? "Working it out…" : "Show the price"}
        </button>
      </section>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {result ? (
        <>
          <section className={s.card} data-sj="price-result">
            <span className={s.fieldLabel}>Normal fare {result.fare.source === "entered" ? "(entered)" : "(website price)"}</span>
            <div className={s.metricValue} style={{ fontSize: 20 }}>{gbp(result.fare.normalFareGbp)}</div>
            {onwardWins ? (
              <p className={s.reason} style={{ marginTop: 8 }} data-sj="onward-wins">The customer would be offered the onward fare below: {gbp(onwardOffer!.priceGbp)}.</p>
            ) : best ? (
              <>
                <span className={s.fieldLabel} style={{ marginTop: 10, display: "block" }}>Smart Journey price</span>
                <div className={s.metricValue} style={{ fontSize: 28, color: "#16803C" }}>{gbp(best.priceGbp)}</div>
                <p className={s.reason}>
                  Saves {gbp(best.savingGbp)} ({best.savingPercent}%)
                  {best.pickupMs ? ` · pickup ${hhmm(best.pickupMs)}${best.shiftMinutes ? ` (${best.shiftMinutes > 0 ? `${mins(best.shiftMinutes)} later` : `${mins(-best.shiftMinutes)} earlier`} than asked)` : ""}` : ""} · leaves {gbp(best.contributionGbp)} after extra costs
                </p>
              </>
            ) : (
              <p className={s.reason} style={{ marginTop: 8 }}>{result.reason} The customer would see the normal fare.</p>
            )}
          </section>
          {result.onward ? (
            <section className={s.card} data-sj="onward-result">
              <span className={s.fieldLabel}>Onward fare {!result.onward.enabled ? "(switched off: customers don't see it)" : onwardWins || !result.onward.offer ? "" : "(not used: the customer gets the price above)"}</span>
              {result.onward.offer ? (
                <>
                  <div className={s.metricValue} style={{ fontSize: 22, color: result.onward.enabled ? "#16803C" : undefined }}>{gbp(result.onward.offer.priceGbp)}</div>
                  <p className={s.reason}>
                    Saves {gbp(result.onward.offer.savingGbp)} · leaves {gbp(result.onward.offer.contributionGbp)} after every cost, with nobody aboard on the way back
                  </p>
                  <ul className={s.reason} style={{ paddingLeft: 18, marginBottom: 0 }}>
                    {[...(result.onward.fit?.reasons ?? []), ...result.onward.explanation].map((r) => (
                      <li key={r}>{r.charAt(0).toUpperCase() + r.slice(1)}</li>
                    ))}
                  </ul>
                </>
              ) : (
                <p className={s.reason} style={{ marginTop: 6 }}>None: {result.onward.reason}.</p>
              )}
            </section>
          ) : null}
          {result.candidates.length ? <h3 className={s.sectionLabel}>Each fitting drive</h3> : null}
          {result.candidates.map((c) => (
            <CandidateCard
              key={`${c.movementId}-${c.pickupMs}`}
              ownerKey={ownerKey}
              c={c}
              onChanged={() => {
                onChanged();
                void run();
              }}
            />
          ))}
        </>
      ) : null}
    </>
  );
}

/** Onward fares: a discount for a journey starting near where a confirmed job ends. Saved on its own. */
function OnwardCard({ saved, busy, onSave }: { saved: SjOnwardSettings; busy: boolean; onSave: (v: Partial<SjOnwardSettings>, ok: string) => Promise<SjOnwardSettings | null> }) {
  const [v, setV] = useState<SjOnwardSettings>(saved);
  // Shown as saved after a save of these figures; other saves on the page never discard what is being typed here.
  const savedFigures = JSON.stringify({ ...saved, enabled: false });
  useEffect(() => setV(JSON.parse(savedFigures) as SjOnwardSettings), [savedFigures]);
  const set = <K extends keyof SjOnwardSettings>(k: K, n: SjOnwardSettings[K]) => setV((x) => ({ ...x, [k]: n }));
  const { enabled: _on, ...figures } = v;
  void _on;
  return (
    <section className={s.card} data-sj="pricing-onward">
      <div className={s.switchRow}>
        <span>
          <span className={s.cardTitle} style={{ display: "block" }}>Onward fares</span>
          <span className={s.fieldHint} style={{ marginTop: 0 }}>
            {saved.enabled ? "On: customers starting near where a job ends can get a discount." : "Off: customers don't see onward fares."}
          </span>
        </span>
        <button
          type="button"
          role="switch"
          aria-checked={saved.enabled}
          aria-label="Onward fares"
          disabled={busy}
          className={`${s.toggle} ${saved.enabled ? s.toggleOn : ""}`}
          onClick={() => void onSave({ enabled: !saved.enabled }, saved.enabled ? "Onward fares are off." : "Onward fares are on.")}
        />
      </div>
      <p className={s.muted} style={{ margin: "10px 0" }}>
        You stay available after each job unless you block the time or plan the gap yourself. After a job in the Republic, only journeys back to Northern Ireland are offered.
      </p>
      <label className={s.field}>
        <span className={s.fieldLabel}>After a job in Northern Ireland</span>
        <MoneyInput label="Onward discount" value={v.discountPercent} onChange={(n) => set("discountPercent", n)} suffix="% off" />
      </label>
      <label className={s.field}>
        <span className={s.fieldLabel}>Back from the Republic</span>
        <MoneyInput label="Return from the Republic discount" value={v.roiReturnDiscountPercent} onChange={(n) => set("roiReturnDiscountPercent", n)} suffix="% off" />
        <span className={s.fieldHint}>Where your empty drive home already gives a bigger discount, the customer gets that one. Never both.</span>
      </label>
      <label className={s.field}>
        <span className={s.fieldLabel}>Must leave at least</span>
        <MoneyInput label="Onward minimum contribution" value={v.minimumContributionGbp} onChange={(n) => set("minimumContributionGbp", n)} />
        <span className={s.fieldHint}>After every cost, including driving back with nobody aboard.</span>
      </label>
      <div className={s.twoCol}>
        <label className={s.field}>
          <span className={s.fieldLabel}>Tolls, Republic trips</span>
          <MoneyInput label="Cross-border costs" value={v.crossBorderCostsGbp} onChange={(n) => set("crossBorderCostsGbp", n)} step={0.5} />
        </label>
        <label className={s.field}>
          <span className={s.fieldLabel}>Longest wait</span>
          <MoneyInput label="Longest wait after a job" value={v.maxWaitMinutes} onChange={(n) => set("maxWaitMinutes", n)} step={15} suffix="min" />
        </label>
      </div>
      <button type="button" className={`${s.btn} ${s.btnPrimary}`} disabled={busy} onClick={() => void onSave(figures, "Onward figures saved.").then((now) => now && setV(now))} data-sj="save-onward">
        Save onward figures
      </button>
    </section>
  );
}

function PricingView({ ownerKey, home }: { ownerKey: string; home: SjPlace | null }) {
  const [data, setData] = useState<SjPricingResponse | null>(null);
  const [values, setValues] = useState<SjPricingSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(() => {
    smartJourneyApi
      .pricing(ownerKey)
      .then((r) => {
        setData(r);
        setValues(r.settings);
      })
      .catch((e) => setError(errorText(e)));
  }, [ownerKey]);
  useEffect(load, [load]);

  const save = async (body: Parameters<typeof smartJourneyApi.savePricing>[1], ok: string) => {
    setBusy(true);
    setError("");
    setMsg("");
    try {
      const r = await smartJourneyApi.savePricing(ownerKey, { ...body, ...(data ? { ifVersion: data.version } : {}) });
      setData((d) => ({ ...(d ?? r), ...r }));
      if (body.settings) setValues(r.settings);
      setMsg(ok);
      return r;
    } catch (e) {
      setError(errorText(e));
      return null;
    } finally {
      setBusy(false);
    }
  };

  if (!values || !data) return error ? <Notice kind="error">{error}</Notice> : <p className={s.empty}>Loading…</p>;
  const set = <K extends keyof SjPricingSettings>(k: K, v: SjPricingSettings[K]) => setValues((x) => (x ? { ...x, [k]: v } : x));
  const setVehicle = (k: "minimumFareGbp" | "runningCostPerMileGbp", c: SjVehicleClass, n: number) => setValues((x) => (x ? { ...x, [k]: { ...x[k], [c]: n } } : x));
  const overrides = Object.entries(data.overrides);

  return (
    <>
      <PricingPreviewCard ownerKey={ownerKey} home={home} onChanged={load} />

      {msg ? <Notice kind="success">{msg}</Notice> : null}
      {error ? <Notice kind="error">{error}</Notice> : null}

      <section className={s.card} data-sj="pricing-discounts">
        <h3 className={s.cardTitle}>Discounts</h3>
        <p className={s.muted} style={{ marginBottom: 10 }}>Taken off the normal fare. Airport charges are never discounted.</p>
        <label className={s.field}>
          <span className={s.fieldLabel}>Passenger on the way</span>
          <MoneyInput label="Full-route discount" value={values.fullRouteDiscountPercent} onChange={(n) => set("fullRouteDiscountPercent", n)} suffix="% off" />
          <span className={s.fieldHint}>They cover (nearly) the whole empty drive.</span>
        </label>
        <label className={s.field}>
          <span className={s.fieldLabel}>Passenger with a detour</span>
          <MoneyInput label="Partial-route discount" value={values.partialRouteDiscountPercent} onChange={(n) => set("partialRouteDiscountPercent", n)} suffix="% off" />
        </label>
        <label className={s.field}>
          <span className={s.fieldLabel}>Never more than</span>
          <MoneyInput label="Maximum discount" value={values.maxDiscountPercent} onChange={(n) => set("maxDiscountPercent", n)} suffix="% off" />
          <span className={s.fieldHint}>Applies to your own drive prices too.</span>
        </label>
      </section>

      {data.onward ? <OnwardCard saved={data.onward} busy={busy} onSave={(onward, ok) => save({ onward }, ok).then((r) => r?.onward ?? null)} /> : null}

      <section className={s.card} data-sj="pricing-vehicles">
        <h3 className={s.cardTitle}>Minimum fares and running costs</h3>
        <p className={s.muted} style={{ marginBottom: 10 }}>Running cost is fuel and wear for each extra mile the detour adds.</p>
        {VEHICLES.map((v) => (
          <div key={v.id} className={s.field}>
            <span className={s.fieldLabel}>{v.label}</span>
            <div className={s.twoCol}>
              <label>
                <span className={s.fieldHint} style={{ marginTop: 0 }}>Minimum fare</span>
                <MoneyInput label={`${v.label} minimum fare`} value={values.minimumFareGbp[v.id]} onChange={(n) => setVehicle("minimumFareGbp", v.id, n)} />
              </label>
              <label>
                <span className={s.fieldHint} style={{ marginTop: 0 }}>Per extra mile</span>
                <MoneyInput label={`${v.label} running cost per mile`} value={values.runningCostPerMileGbp[v.id]} onChange={(n) => setVehicle("runningCostPerMileGbp", v.id, n)} step={0.01} />
              </label>
            </div>
          </div>
        ))}
      </section>

      <section className={s.card} data-sj="pricing-contribution">
        <h3 className={s.cardTitle}>What each journey must earn</h3>
        <div className={s.field}>
          <span className={s.fieldLabel}>Card processing fee</span>
          <div className={s.twoCol}>
            <label>
              <span className={s.fieldHint} style={{ marginTop: 0 }}>Percentage</span>
              <MoneyInput label="Card fee percentage" value={values.cardFeePercent} onChange={(n) => set("cardFeePercent", n)} step={0.01} suffix="%" />
            </label>
            <label>
              <span className={s.fieldHint} style={{ marginTop: 0 }}>Per payment</span>
              <MoneyInput label="Card fee per payment" value={values.cardFeeFixedGbp} onChange={(n) => set("cardFeeFixedGbp", n)} step={0.01} />
            </label>
          </div>
          <span className={s.fieldHint}>Counted as a cost of each Smart Journey booking.</span>
        </div>
        <label className={s.field}>
          <span className={s.fieldLabel}>Minimum contribution</span>
          <MoneyInput label="Minimum contribution" value={values.minimumContributionGbp} onChange={(n) => set("minimumContributionGbp", n)} step={0.5} />
          <span className={s.fieldHint}>Left over after the extra running cost, airport charges, tolls and the card fee.</span>
        </label>
        <label className={s.field}>
          <span className={s.fieldLabel}>Smallest saving worth offering</span>
          <MoneyInput label="Minimum saving" value={values.minimumSavingGbp} onChange={(n) => set("minimumSavingGbp", n)} step={0.5} />
          <span className={s.fieldHint}>Below this, the customer simply sees the normal fare.</span>
        </label>
      </section>

      <div className={s.actions} style={{ marginBottom: 14 }}>
        <button type="button" className={`${s.btn} ${s.btnPrimary}`} disabled={busy} onClick={() => save({ settings: values }, "Pricing saved.")} data-sj="save-pricing">
          Save pricing
        </button>
        {data.defaults ? (
          <button type="button" className={s.btn} disabled={busy} onClick={() => save({ settings: data.defaults }, "Back to the starting values.")}>
            Reset to starting values
          </button>
        ) : null}
      </div>

      <section className={s.card} data-sj="pricing-overrides">
        <h3 className={s.cardTitle}>Your prices for single drives</h3>
        {overrides.length ? (
          overrides.map(([key, o]) => (
            <div key={key} className={s.spread} style={{ padding: "8px 0", borderTop: "1px solid rgba(7,28,56,0.08)" }}>
              <span>
                <span className={s.fieldLabel}>{o.label ?? key}</span>
                <span className={s.fieldHint} style={{ marginTop: 0 }}>
                  {o.noOffer
                    ? "No offer"
                    : [
                        o.discountPercent !== undefined ? `${o.discountPercent}% off` : "",
                        o.fixedFareGbp !== undefined ? `fixed ${gbp(o.fixedFareGbp)}` : "",
                        o.minimumPriceGbp !== undefined ? `at least ${gbp(o.minimumPriceGbp)}` : "",
                        o.extraCostsGbp ? `${gbp(o.extraCostsGbp)} tolls/other` : "",
                      ]
                        .filter(Boolean)
                        .join(", ")}
                </span>
              </span>
              <button type="button" className={`${s.btn} ${s.btnSmall}`} disabled={busy} onClick={() => save({ override: { driveKey: key, clear: true } }, "Back to normal pricing for that drive.")}>
                Remove
              </button>
            </div>
          ))
        ) : (
          <p className={s.muted}>None yet. Set one from &ldquo;What would a customer pay?&rdquo; above.</p>
        )}
      </section>
    </>
  );
}

/* ---------------------------------------------------------------- Belfast–Dublin pilot (17 Dec 2026) */

/** The emergency stop and its lift are full-size buttons: easy to hit on a phone (44 px, Apple's minimum). */
const STOP_BUTTON = { minHeight: 44 } as const;

/** Exported so the isolated card harness (scripts/pilot-stop-card-harness.ts) can show this card on its own. */
export function BelfastDublinPilotControls({ ownerKey }: { ownerKey: string }) {
  const [data, setData] = useState<SjCorridorPilot | null>(null);
  const [report, setReport] = useState<SjCorridorReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmStop, setConfirmStop] = useState(false);
  const [stopError, setStopError] = useState("");
  const monthStart = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date()).slice(0, 8) + "01";
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date());
  const later = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + 180 * 86_400_000));

  const load = useCallback(() => {
    smartJourneyApi.pilot(ownerKey).then(setData).catch((e) => setError(errorText(e)));
    smartJourneyApi.pilotReport(ownerKey, monthStart, later).then((r) => setReport(r.report)).catch(() => undefined);
  }, [ownerKey, monthStart, later]);
  useEffect(load, [load]);

  const run = async (fn: () => Promise<SjCorridorPilot>) => {
    setBusy(true);
    setError("");
    try {
      const next = await fn();
      setData((d) => ({ ...(d ?? next), ...next }));
      setConfirmStop(false);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  // The emergency stop and its lift. A failure is shown right at the button, and the card is read again so it
  // shows where things really stand.
  const runStop = async (resume: boolean) => {
    setBusy(true);
    setError("");
    setStopError("");
    try {
      const next = await smartJourneyApi.stopPilot(ownerKey, resume);
      setData((d) => ({ ...(d ?? next), ...next }));
      setConfirmStop(false);
    } catch (e) {
      setStopError(errorText(e));
      await smartJourneyApi.pilot(ownerKey).then(setData).catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };
  const st = data?.settings;
  // The stop is kept in the reservation ledger, the same everywhere at once. "Everywhere" is said only when the
  // ledger itself confirms it. A stop showing only in this location's settings copy is a lift still on its way.
  const central = data?.central;
  const stopEverywhere = Boolean(st?.emergencyStop && (!central || (central.verified && central.stopped)));
  const stopLocalOnly = Boolean(st?.emergencyStop && central?.verified && !central.stopped);
  const stopUnreadable = Boolean(central && !central.verified);
  const money = (n: number) => `£${n.toFixed(2)}`;
  void today;
  return (
    <section className={s.card} data-sj="corridor-pilot">
      <h3 className={s.cardTitle}>Smart Journey fares</h3>
      <p className={s.fieldHint} style={{ marginTop: 0 }}>
        {(st?.area ?? "service") === "service"
          ? "Smart Journey fares for one-way journeys anywhere in your service area that fit a drive you would otherwise make empty, local airport runs included (never journeys wholly within the Republic). Everyone else gets the normal instant quote."
          : "Smart Journey fares only for one-way journeys between the Belfast area (including Belfast International and Belfast City airports) and Dublin Airport or Dublin city, in either direction. Everyone else gets the normal instant quote."}{" "}
        Customers see these fares only when this AND the customer fares switch above are on.
      </p>
      <div className={s.switchRow} data-sj="offer-area">
        <span>
          <span className={s.fieldLabel}>Where fares are offered</span>
          <span className={s.fieldHint} style={{ marginTop: 0 }}>{(st?.area ?? "service") === "service" ? "My whole service area" : "Belfast–Dublin only"}</span>
        </span>
        <select
          aria-label="Where Smart Journey fares are offered"
          value={st?.area ?? "service"}
          disabled={busy || !st}
          onChange={(e) => run(() => smartJourneyApi.savePilot(ownerKey, { area: e.target.value === "belfast_dublin" ? "belfast_dublin" : "service" }))}
          data-sj="offer-area-select"
        >
          <option value="service">My whole service area</option>
          <option value="belfast_dublin">Belfast–Dublin only</option>
        </select>
      </div>
      {stopEverywhere ? (
        <Notice kind="error">
          <span data-sj="pilot-stop-on">Emergency stop is ON everywhere: no pilot fares are offered, no new discounted payment can be started and unpaid discounted payment pages are closed. Bookings already confirmed and payments already being made are honoured. Ordinary bookings are not affected.</span>
          {data?.unpaidDiscountedPages ? (
            <span data-sj="pilot-stop-pages" style={{ display: "block", marginTop: 6 }}>
              {!data.unpaidDiscountedPages.checked
                ? "Open discounted payment pages could not be checked just now. They cannot be paid at a discount after 30 minutes at most. Press the stop again to retry."
                : `Unpaid discounted payment pages closed: ${data.unpaidDiscountedPages.closed ?? 0}.${data.unpaidDiscountedPages.beingPaid ? ` Being paid at that moment (honoured): ${data.unpaidDiscountedPages.beingPaid}.` : ""}${data.unpaidDiscountedPages.notClosed ? ` Could not be closed (they lapse within 30 minutes): ${data.unpaidDiscountedPages.notClosed}.` : ""}`}
            </span>
          ) : null}
        </Notice>
      ) : null}
      {stopLocalOnly ? (
        <Notice kind="warning">
          <span data-sj="pilot-stop-lifting">The emergency stop is still showing as on here, although it has been lifted centrally. A lift can take up to a minute to reach everywhere. If this message stays, press &ldquo;Lift emergency stop&rdquo; again.</span>
        </Notice>
      ) : null}
      {stopUnreadable ? (
        <Notice kind="warning">
          <span data-sj="pilot-stop-unreadable">
            {st?.emergencyStop ? "Emergency stop is showing as on. " : ""}The emergency stop could not be checked just now, so pilot fares are being refused until it can be.
          </span>
        </Notice>
      ) : null}
      <div className={s.switchRow}>
        <span>
          <span className={s.fieldLabel}>Smart Journey fares</span>
          <span className={s.fieldHint} style={{ marginTop: 0 }}>{st ? (data?.pilotLive ? "On" : st.emergencyStop ? "Stopped" : stopUnreadable && st.enabled ? "Paused" : "Off") : "…"}</span>
        </span>
        <button
          type="button"
          role="switch"
          aria-checked={Boolean(st?.enabled)}
          aria-label="Smart Journey fares"
          className={`${s.toggle} ${st?.enabled ? s.toggleOn : ""}`}
          disabled={busy || !st}
          onClick={() => run(() => smartJourneyApi.savePilot(ownerKey, { enabled: !st?.enabled }))}
          data-sj="pilot-toggle"
        />
      </div>
      {st?.area === "belfast_dublin" ? (
        <div className={s.switchRow} data-sj="short-notice-row">
          <span>
            <span className={s.fieldLabel}>Under 24 hours</span>
            <span className={s.fieldHint} style={{ marginTop: 0 }}>
              {st.shortNotice ? "On" : "Off"}. Only on a drive to or from a job that is paid in full, past free cancellation and accepted by you. Your minimum booking notice still applies.
            </span>
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={Boolean(st.shortNotice)}
            aria-label="Smart Journey fares under 24 hours"
            className={`${s.toggle} ${st.shortNotice ? s.toggleOn : ""}`}
            disabled={busy}
            onClick={() => run(() => smartJourneyApi.savePilot(ownerKey, { shortNotice: !st.shortNotice }))}
            data-sj="short-notice-toggle"
          />
        </div>
      ) : null}
      <div className={s.actions}>
        {st?.emergencyStop ? (
          <button type="button" className={s.btn} style={STOP_BUTTON} disabled={busy} onClick={() => runStop(true)} data-sj="pilot-resume">
            Lift emergency stop
          </button>
        ) : confirmStop ? (
          <button type="button" className={`${s.btn} ${s.btnDanger}`} style={STOP_BUTTON} disabled={busy} onClick={() => runStop(false)} data-sj="pilot-stop">
            Confirm emergency stop
          </button>
        ) : (
          <button type="button" className={`${s.btn} ${s.btnDanger}`} style={STOP_BUTTON} disabled={busy} onClick={() => setConfirmStop(true)} data-sj="pilot-stop-ask">
            Emergency stop
          </button>
        )}
      </div>
      {stopError ? (
        <div style={{ marginTop: 8 }}>
          <Notice kind="error">
            <span data-sj="pilot-stop-error">{stopError}</span>
          </Notice>
        </div>
      ) : null}
      <p className={s.fieldHint} data-sj="pilot-stop-hint">
        The emergency stop works everywhere at once. The fares switch, the area choice and the town switches are ordinary settings and can take up to a minute to reach everywhere.
      </p>
      {(st?.area ?? "service") === "belfast_dublin" && data?.coverage ? (
        <div data-sj="pilot-coverage" style={{ marginTop: 12 }}>
          <p className={s.fieldHint} style={{ marginTop: 0 }}>
            <strong>Belfast side (always included):</strong> {data.coverage.belfastSide.join(", ")}.
          </p>
          <p className={s.fieldHint} style={{ marginTop: 0 }}>
            <strong>Dublin side (always included):</strong> {data.coverage.dublinSide.join(", ")}.
          </p>
          <p className={s.fieldHint} style={{ marginTop: 0 }}>
            <strong>Not included:</strong> {data.coverage.notIncluded.join(", ")} and anywhere else, unless a town below is switched on.
          </p>
          <p className={s.fieldHint} style={{ marginTop: 0 }}>{data.coverage.rules.join(" · ")}.</p>
        </div>
      ) : null}
      {(st?.area ?? "service") === "belfast_dublin" ? (
        <>
      <h4 className={s.fieldLabel} style={{ marginTop: 14 }}>Extra towns along the corridor</h4>
      <p className={s.fieldHint} style={{ marginTop: 0 }}>Off until you turn them on. Each switch only adds places; it never removes the areas above. A pilot journey always runs between the Belfast side and the Dublin side, never within one side.</p>
      {st?.towns.map((t) => (
        <div key={t.id} className={s.switchRow}>
          <span>
            <span className={s.fieldLabel}>{t.name}</span>
            <span className={s.fieldHint} style={{ marginTop: 0 }}>
              {t.side === "north" ? "Belfast side" : "Dublin side"} · {t.radiusKm} km
              {data?.coverage?.townsPartlyCovered.includes(t.id) ? " · the part nearest Dublin Airport is already included" : ""}
            </span>
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={t.enabled}
            aria-label={`${t.name} in the pilot`}
            className={`${s.toggle} ${t.enabled ? s.toggleOn : ""}`}
            disabled={busy}
            onClick={() => run(() => smartJourneyApi.savePilot(ownerKey, { towns: [{ id: t.id, enabled: !t.enabled }] }))}
            data-sj={`pilot-town-${t.id}`}
          />
        </div>
      ))}
        </>
      ) : null}
      {report ? (
        <div data-sj="pilot-report" style={{ marginTop: 14 }}>
          <h4 className={s.fieldLabel}>This month (pickups from {report.from})</h4>
          <p className={s.fieldHint} style={{ marginTop: 0 }}>
            Offers shown to customers: {report.offersDisplayed} (generated: {report.offersGenerated}) · Booked: {report.acceptedBookings}
            {report.acceptanceRatePercent !== null ? ` (${report.acceptanceRatePercent}% of those shown)` : ""} · Revenue on otherwise-empty drives: {money(report.additionalRevenueGbp)} · Estimated contribution after extra costs: {money(report.estimatedContributionGbp)} · Extra miles: {report.extraMiles} · Empty miles now carrying a passenger: {report.emptyMilesSaved} · Customer savings: {money(report.customerSavingsGbp)}
          </p>
          <p className={s.fieldHint} style={{ marginTop: 0 }}>
            Belfast → Dublin: {report.byDirection.southbound.displayed} shown, {report.byDirection.southbound.accepted} booked · Dublin → Belfast: {report.byDirection.northbound.displayed} shown, {report.byDirection.northbound.accepted} booked · Local: {report.byDirection.local?.displayed ?? 0} shown, {report.byDirection.local?.accepted ?? 0} booked
          </p>
          {report.testOffers?.generated ? (
            <p className={s.fieldHint} style={{ marginTop: 0 }} data-sj="pilot-report-tests">
              Test offers, not counted above: {report.testOffers.displayed} shown (generated: {report.testOffers.generated})
            </p>
          ) : null}
        </div>
      ) : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
    </section>
  );
}

/* ---------------------------------------------------------------- main panel */

export default function OwnerSmartJourneyPanel({ ownerKey }: { ownerKey: string }) {
  const [data, setData] = useState<SjSettingsResponse | null>(null);
  const [error, setError] = useState("");
  const [tab, setTab] = useState<Tab>("diary");
  const [home, setHome] = useState<SjPlace | null>(null);
  const [checkDate, setCheckDate] = useState(todayYmd());
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    smartJourneyApi
      .settings(ownerKey)
      .then((r) => !cancelled && setData(r))
      .catch((e) => !cancelled && setError(errorText(e)));
    return () => {
      cancelled = true;
    };
  }, [ownerKey]);

  useEffect(() => {
    if (!data?.activated || home) return;
    const d = todayYmd();
    smartJourneyApi
      .diary(ownerKey, d, d)
      .then((r) => setHome(r.base))
      .catch(() => undefined);
  }, [data?.activated, home, ownerKey]);

  const turnOn = async () => {
    setBusy(true);
    try {
      const r = await smartJourneyApi.saveSettings(ownerKey, { activated: true });
      setData((x) => (x ? { ...x, ...r } : x));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={s.root} data-sj-panel>
      <header className={s.hero} style={{ marginBottom: 12 }}>
        <div className={s.heroTop}>
          <h2 className={s.heroTitle}>Smart Journey</h2>
          <span className={s.ownerOnly}>Owner only</span>
        </div>
        <p className={s.heroNote}>Where your car is going, the empty drives in between, and which passengers could fit. Owner only: customers see no Smart Journey prices or offers until you switch them on.</p>
      </header>

      {error ? <Notice kind="error">{error}</Notice> : null}
      {!data && !error ? <p className={s.empty}>Loading…</p> : null}

      {data && !data.activated ? (
        <section className={s.card}>
          <h3 className={s.cardTitle}>Smart Journey is off</h3>
          <p className={s.muted} style={{ marginBottom: 12 }}>
            It stays off until you choose to use it. Turning it on only shows this planning diary to you. Customers see nothing, prices and availability don&rsquo;t change, and Empty Run stays off.
          </p>
          <button type="button" className={`${s.btn} ${s.btnPrimary}`} disabled={busy} onClick={turnOn} data-sj="turn-on">
            Turn on for me
          </button>
        </section>
      ) : null}

      {data?.activated ? (
        <>
          <nav className={s.tabs} role="tablist" aria-label="Smart Journey">
            {TABS.map((t) => (
              <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} className={`${s.tab} ${tab === t.id ? s.tabActive : ""}`} onClick={() => setTab(t.id)} data-sj-tab={t.id}>
                {t.label}
              </button>
            ))}
          </nav>
          {tab === "diary" ? (
            <DiaryView
              key={refresh}
              ownerKey={ownerKey}
              onCheckFrom={(d) => {
                setCheckDate(d);
                setTab("check");
              }}
            />
          ) : null}
          {tab === "check" ? <CheckView ownerKey={ownerKey} home={home} initialDate={checkDate} settings={data.settings} onSaved={() => setRefresh((n) => n + 1)} /> : null}
          {tab === "saved" ? <SavedView ownerKey={ownerKey} refresh={refresh} /> : null}
          {tab === "journeys" ? <JourneysView ownerKey={ownerKey} home={home} onChanged={() => setRefresh((n) => n + 1)} /> : null}
          {tab === "pricing" ? <PricingView ownerKey={ownerKey} home={home} /> : null}
          {tab === "settings" ? <SettingsView ownerKey={ownerKey} data={data} onSaved={(r) => setData(r)} /> : null}
        </>
      ) : null}
    </div>
  );
}
