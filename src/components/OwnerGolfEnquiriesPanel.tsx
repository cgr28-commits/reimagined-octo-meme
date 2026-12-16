"use client";

/**
 * Owner Dashboard → More → Golf enquiries (master implementation plan, 6 Dec 2026).
 * Groups: Enquiries, Quotes sent, Awaiting payment, Confirmed paid bookings, Closed.
 * Accept, decline, amend the journeys, send or revise a personalised quote (up to 14
 * days), internal notes (never shown to customers), the private busy-period flag and
 * the partner report. Uses the existing bespoke owner routes with category "golf".
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BespokeApiError,
  fetchOwnerBespokeRequest,
  fetchOwnerBespokeRequests,
  newIdempotencyKey,
  postOwnerBespokeAction,
  type BespokeCalendarStatus,
  type BespokeNotification,
  type BespokeOwnerActionInput,
  type BespokeOwnerView,
} from "@/lib/bespoke-quote-api";
import {
  BESPOKE_QUOTE_OWNER_STATUS_LABELS,
  BESPOKE_PAYMENT_REVIEW_REASON_LABELS,
  type BespokeQuoteOwnerSummary,
  type BespokeQuoteStatus,
} from "../../shared/bespoke-quote";
import {
  GOLF_PHONE_REGIONS,
  GOLF_REFERRAL_SOURCES,
  GOLF_REQUEST_TYPE_LABELS,
  golfCourseLabel,
  golfPartyLine,
  type GolfJourney,
} from "../../shared/golf-enquiry";
import { formatUkDate, formatUkInstant } from "../../shared/uk-time";
import GolfManualPaymentCard from "./golf/GolfManualPaymentCard";
import GolfCancelCard from "./golf/GolfCancelCard";
import OwnerFareRecommendation from "@/components/OwnerFareRecommendation";

type Props = { ownerKey: string };

const GROUPS: Array<{ id: string; label: string; statuses: BespokeQuoteStatus[] }> = [
  { id: "enquiries", label: "Enquiries", statuses: ["NEW", "REVIEWING"] },
  { id: "quoted", label: "Quotes sent", statuses: ["QUOTED"] },
  { id: "awaiting", label: "Awaiting payment", statuses: ["PAYMENT_STARTED", "PAID", "PAYMENT_REVIEW"] },
  { id: "confirmed", label: "Confirmed paid bookings", statuses: ["CONFIRMED"] },
  { id: "closed", label: "Closed", statuses: ["DECLINED", "CUSTOMER_DECLINED", "EXPIRED", "CANCELLED", "REFUND_REQUIRED"] },
];

const UNPAID_STATUSES = ["NEW", "REVIEWING", "QUOTED", "EXPIRED", "CUSTOMER_DECLINED"];

/** Status chip: a part-paid enquiry says so instead of "New" / "Quoted". */
function ownerStatusLabel(status: BespokeQuoteStatus, partPaid: boolean): string {
  return partPaid && UNPAID_STATUSES.includes(status) ? "Part paid — awaiting balance" : BESPOKE_QUOTE_OWNER_STATUS_LABELS[status];
}

/** Part paid by bank transfer / cash (not yet in full) → "Awaiting payment". */
function groupOf(i: BespokeQuoteOwnerSummary): string | undefined {
  if (i.manualReceivedGbp !== undefined && ["NEW", "REVIEWING", "QUOTED", "EXPIRED", "CUSTOMER_DECLINED"].includes(i.status)) return "awaiting";
  return GROUPS.find((g) => g.statuses.includes(i.status))?.id;
}

const field =
  "box-border mt-1 block min-h-11 w-full min-w-0 max-w-full rounded-xl border border-white/15 bg-navy/60 px-3 py-2.5 text-base text-white outline-none focus:border-emerald [color-scheme:dark]";
const primary =
  "min-h-11 w-full min-w-0 rounded-xl bg-emerald px-4 py-2.5 text-sm font-bold text-navy disabled:opacity-60 sm:w-auto";
const secondary =
  "min-h-11 w-full min-w-0 rounded-xl border border-white/20 px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-60 sm:w-auto";
const danger =
  "min-h-11 w-full min-w-0 rounded-xl border border-red-300/40 bg-red-500/10 px-4 py-2.5 text-sm font-semibold text-red-100 disabled:opacity-60 sm:w-auto";
const card = "w-full min-w-0 max-w-full rounded-2xl border border-white/10 bg-white/[0.03] p-4";
const title = "text-xs font-semibold uppercase tracking-wider text-white/50";

function gbp(n: number | undefined | null): string {
  return typeof n === "number" ? `£${n.toFixed(2)}` : "—";
}

function sourceLabel(id?: string): string {
  return GOLF_REFERRAL_SOURCES.find((s) => s.id === id)?.label ?? "Not given";
}

export default function OwnerGolfEnquiriesPanel({ ownerKey }: Props) {
  const [items, setItems] = useState<BespokeQuoteOwnerSummary[]>([]);
  const [group, setGroup] = useState("enquiries");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [showReport, setShowReport] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const all: BespokeQuoteOwnerSummary[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10; page++) {
        const data = await fetchOwnerBespokeRequests(ownerKey, { category: "golf", ...(cursor ? { cursor } : {}) });
        all.push(...data.items);
        if (!data.cursor) break;
        cursor = data.cursor;
      }
      setItems(all.sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load golf enquiries.");
    } finally {
      setLoading(false);
    }
  }, [ownerKey]);

  useEffect(() => {
    void load();
  }, [load]);

  const counts = useMemo(
    () => Object.fromEntries(GROUPS.map((g) => [g.id, items.filter((i) => groupOf(i) === g.id).length])),
    [items],
  );
  const visible = items.filter((i) => groupOf(i) === group);

  if (selected) {
    return (
      <GolfDetail
        ownerKey={ownerKey}
        reference={selected}
        onBack={() => {
          setSelected(null);
          void load();
        }}
      />
    );
  }

  return (
    <div className="w-full min-w-0 max-w-full space-y-4" id="owner-tool-panel-golf-enquiries">
      <div className="flex flex-wrap gap-2" role="group" aria-label="Golf enquiry groups">
        {GROUPS.map((g) => (
          <button
            key={g.id}
            type="button"
            aria-pressed={group === g.id && !showReport}
            onClick={() => {
              setGroup(g.id);
              setShowReport(false);
            }}
            className={`min-h-11 rounded-full px-4 py-2 text-sm font-semibold ${
              group === g.id && !showReport ? "bg-emerald text-navy" : "border border-white/15 text-white/75"
            }`}
          >
            {g.label} ({counts[g.id] ?? 0})
          </button>
        ))}
        <button
          type="button"
          aria-pressed={showReport}
          onClick={() => setShowReport(true)}
          className={`min-h-11 rounded-full px-4 py-2 text-sm font-semibold ${showReport ? "bg-white/15 text-white" : "border border-white/15 text-white/75"}`}
        >
          Partner report
        </button>
        <button type="button" onClick={() => void load()} className="min-h-11 rounded-full border border-white/15 px-4 text-sm text-white/70">
          {loading ? "Loading…" : "Refresh"}
        </button>
      </div>

      {error ? (
        <p role="alert" className="rounded-xl border border-red-300/30 bg-red-500/10 px-3 py-2 text-sm text-red-100">
          {error}
        </p>
      ) : null}

      {showReport ? (
        <PartnerReport items={items} />
      ) : (
        <>
          {!loading && visible.length === 0 && !error ? <p className="text-sm text-white/55">No golf enquiries in this group.</p> : null}
          <ul className="space-y-3">
            {visible.map((item) => (
              <li key={item.reference}>
                <button type="button" onClick={() => setSelected(item.reference)} className={`${card} block text-left hover:border-white/25`}>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded-full bg-white/10 px-2.5 py-1 text-xs font-semibold text-white">
                      {ownerStatusLabel(item.status, item.manualReceivedGbp !== undefined)}
                    </span>
                    {item.reviewOpen ? (
                      <span className="rounded-full bg-amber-500/25 px-2.5 py-1 text-xs font-semibold text-amber-100">Payment review</span>
                    ) : null}
                    {item.golfBusy ? (
                      <span className="rounded-full bg-amber-500/15 px-2.5 py-1 text-xs font-semibold text-amber-100">Busy period</span>
                    ) : null}
                    {item.manualReceivedGbp !== undefined ? (
                      <span className="rounded-full bg-emerald/20 px-2.5 py-1 text-xs font-semibold text-white">Part paid {gbp(item.manualReceivedGbp)}</span>
                    ) : null}
                    {item.golfPartner ? <span className="text-xs text-white/55">Partner: {item.golfPartner}</span> : null}
                  </div>
                  <p className="mt-2 text-base font-bold text-white">
                    {item.customerLabel} · {item.golfJourneys ?? 1} journey{item.golfJourneys === 1 ? "" : "s"}
                  </p>
                  <p className="mt-1 text-sm text-white/70">
                    From {formatUkDate(item.date)}
                    {item.time ? ` ${item.time}` : ""} · {item.passengers} passengers
                  </p>
                  <p className="mt-1 text-xs text-white/45">
                    {item.reference}
                    {item.quotedAmountGbp !== undefined ? ` · Quoted ${gbp(item.quotedAmountGbp)}` : ""}
                    {item.quoteExpiresAt && item.status === "QUOTED"
                      ? ` · Expires ${formatUkInstant(item.quoteExpiresAt, { withZoneLabel: false })}`
                      : ""}
                  </p>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

function PartnerReport({ items }: { items: BespokeQuoteOwnerSummary[] }) {
  const rows = useMemo(() => {
    const map = new Map<string, { key: string; enquiries: number; quoted: number; paid: number; value: number }>();
    for (const i of items) {
      const key = i.golfPartner ? `Partner: ${i.golfPartner}` : sourceLabel(i.golfSource);
      const row = map.get(key) ?? { key, enquiries: 0, quoted: 0, paid: 0, value: 0 };
      row.enquiries += 1;
      if (i.quotedAmountGbp !== undefined) row.quoted += 1;
      if (i.status === "CONFIRMED") {
        row.paid += 1;
        row.value += i.golfPaidGbp ?? i.quotedAmountGbp ?? 0;
      }
      map.set(key, row);
    }
    return [...map.values()].sort((a, b) => b.enquiries - a.enquiries);
  }, [items]);
  return (
    <div className={card}>
      <p className={title}>Partner report — all golf enquiries</p>
      <p className="mt-1 text-xs text-white/50">Test enquiries are included here; they never report to Google Ads.</p>
      <div className="mt-3 overflow-x-auto">
        <table className="w-full min-w-[480px] text-left text-sm text-white/85">
          <thead className="text-xs uppercase tracking-wider text-white/50">
            <tr>
              <th className="py-2 pr-3">Source</th>
              <th className="py-2 pr-3">Enquiries</th>
              <th className="py-2 pr-3">Quotes sent</th>
              <th className="py-2 pr-3">Paid bookings</th>
              <th className="py-2">Paid value</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key} className="border-t border-white/10">
                <td className="py-2 pr-3 font-semibold">{r.key}</td>
                <td className="py-2 pr-3">{r.enquiries}</td>
                <td className="py-2 pr-3">{r.quoted}</td>
                <td className="py-2 pr-3">{r.paid}</td>
                <td className="py-2">{gbp(r.value)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

type EditableJourney = Omit<GolfJourney, "number"> & { number?: number };

/** An old-sender acknowledgement stuck on "sending" past 30 minutes (matches the Worker's rule). */
function needsReview(n: BespokeNotification): boolean {
  return n.status === "sending" && Date.now() - Date.parse(n.claimedAt) > 30 * 60_000;
}

function GolfDetail({ ownerKey, reference, onBack }: { ownerKey: string; reference: string; onBack: () => void }) {
  const [r, setR] = useState<BespokeOwnerView | null>(null);
  const [notifications, setNotifications] = useState<BespokeNotification[]>([]);
  const [calendar, setCalendar] = useState<BespokeCalendarStatus | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [journeys, setJourneys] = useState<EditableJourney[]>([]);
  const [dirty, setDirty] = useState(false);
  const [amount, setAmount] = useState("");
  const [days, setDays] = useState("7");
  const [customerMessage, setCustomerMessage] = useState("");
  const [notes, setNotes] = useState("");
  const [vehicleNote, setVehicleNote] = useState("");
  const [customerLink, setCustomerLink] = useState<string | null>(null);

  const apply = useCallback((view: BespokeOwnerView) => {
    setR(view);
    setJourneys(view.golf?.journeys.map((j) => ({ ...j })) ?? []);
    setDirty(false);
    setNotes(view.owner.internalNotes ?? "");
    setVehicleNote(view.owner.vehicleNote ?? "");
  }, []);

  const reload = useCallback(async () => {
    try {
      const data = await fetchOwnerBespokeRequest(ownerKey, reference);
      apply(data.request);
      setNotifications(data.notifications);
      setCalendar(data.calendar ?? null);
    } catch (e) {
      setMessage({ tone: "error", text: e instanceof Error ? e.message : "Could not load this enquiry." });
    }
  }, [apply, ownerKey, reference]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // Set synchronously, so a fast second tap cannot start a second request before React re-renders.
  const inFlight = useRef(false);
  const runRef = useRef<((label: string, action: BespokeOwnerActionInput | Record<string, unknown>) => Promise<void>) | null>(null);

  const run = useCallback(
    async (label: string, action: BespokeOwnerActionInput | Record<string, unknown>, confirmText?: string) => {
      if (!r || busy || inFlight.current) return;
      if (confirmText && !window.confirm(confirmText)) return;
      inFlight.current = true;
      setBusy(label);
      setMessage(null);
      let sendAgain: Record<string, unknown> | null = null;
      try {
        const result = await postOwnerBespokeAction(ownerKey, {
          reference,
          expectedVersion: r.version,
          idempotencyKey: newIdempotencyKey(),
          action: action as BespokeOwnerActionInput,
        });
        apply(result.request);
        setNotifications(result.notifications);
        if (result.calendar) setCalendar(result.calendar);
        if (result.customerLink) setCustomerLink(result.customerLink);
        const email = result.email?.status;
        setMessage({
          tone: "ok",
          text: `${label}: ${result.replayed ? "already done" : "saved"}.${
            email === "accepted" || email === "sent" ? " Email accepted by the provider." : email === "skipped" ? " Email not sent (service off or not allowed)." : ""
          }`,
        });
      } catch (e) {
        if (e instanceof BespokeApiError && e.code === "version_conflict") {
          setMessage({ tone: "error", text: "This enquiry was changed elsewhere. It has been refreshed — please try again." });
          await reload();
        } else if (e instanceof BespokeApiError && e.code === "identical_quote_open" && (action as { type?: string }).type === "owner_issue_quote") {
          // The same quote is already open with the customer: nothing was sent. Only a deliberate
          // second confirmation sends it again.
          setMessage({ tone: "error", text: e.message });
          if (window.confirm(`${e.message}\n\nSend this identical quote to the customer again anyway?`)) {
            sendAgain = { ...(action as Record<string, unknown>), confirmIdenticalReissue: true };
          }
        } else {
          setMessage({ tone: "error", text: e instanceof Error ? e.message : "Action failed." });
        }
      } finally {
        inFlight.current = false;
        setBusy(null);
      }
      if (sendAgain) await runRef.current?.(label, sendAgain);
    },
    [apply, busy, ownerKey, r, reference, reload],
  );
  useEffect(() => {
    runRef.current = run;
  }, [run]);

  if (!r || !r.golf) {
    return (
      <div className="space-y-3">
        <button type="button" onClick={onBack} className={secondary}>
          ← Golf enquiries
        </button>
        <p className="text-sm text-white/60">{message?.text ?? "Loading…"}</p>
      </div>
    );
  }

  const g = r.golf;
  const editable = ["NEW", "REVIEWING", "QUOTED", "EXPIRED", "CUSTOMER_DECLINED"].includes(r.status);
  const missingTimes = journeys.filter((j) => !j.time).length;
  const region = GOLF_PHONE_REGIONS.find((x) => x.id === g.phoneRegion);
  const setJ = (i: number, patch: Partial<EditableJourney>) => {
    setJourneys(journeys.map((j, k) => (k === i ? { ...j, ...patch } : j)));
    setDirty(true);
  };

  return (
    <div className="w-full min-w-0 max-w-full space-y-4">
      <button type="button" onClick={onBack} className={secondary}>
        ← Golf enquiries
      </button>

      {message ? (
        <p
          role={message.tone === "error" ? "alert" : "status"}
          className={`rounded-xl px-3 py-2 text-sm ${message.tone === "error" ? "border border-red-300/30 bg-red-500/10 text-red-100" : "border border-emerald/30 bg-emerald/10 text-white"}`}
        >
          {message.text}
        </p>
      ) : null}

      <div className={card}>
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-full bg-white/10 px-2.5 py-1 text-xs font-semibold text-white">
            {(r.manualPayments ?? []).some((p) => !p.voidedAt) && !r.payments.some((p) => p.outcome === "accepted")
              ? ownerStatusLabel(r.status, true)
              : r.statusLabel}
          </span>
          <span className="text-xs text-white/55">{GOLF_REQUEST_TYPE_LABELS[g.requestType]}</span>
          {g.isTest ? <span className="rounded-full bg-sky-500/20 px-2.5 py-1 text-xs font-semibold text-sky-100">Test</span> : null}
          {g.busyPeriod ? <span className="rounded-full bg-amber-500/20 px-2.5 py-1 text-xs font-semibold text-amber-100">Busy period</span> : null}
        </div>
        <p className="mt-2 text-lg font-bold text-white">{r.customer.name}</p>
        <p className="mt-1 break-words text-sm text-white/75">
          <a className="underline" href={`mailto:${r.customer.email}`}>
            {r.customer.email}
          </a>{" "}
          ·{" "}
          <a className="underline" href={`tel:${r.customer.phone}`}>
            {r.customer.phone}
          </a>
          {g.phoneAsTyped ? <span className="text-white/50"> (typed “{g.phoneAsTyped}”{region ? `, ${region.label}` : ""})</span> : null}
        </p>
        <p className="mt-2 text-sm text-white/75">{golfPartyLine(g.party)}</p>
        {g.vehiclePreference === "business_class" ? <p className="mt-1 text-sm text-white/75">Business Class requested</p> : null}
        {g.arrivalDate && g.departureDate ? (
          <p className="mt-1 text-sm text-white/75">
            Trip {formatUkDate(g.arrivalDate)} to {formatUkDate(g.departureDate)}
          </p>
        ) : null}
        {g.accommodations.map((a, i) => (
          <p key={i} className="mt-1 break-words text-sm text-white/75">
            Staying: {a.name}, {a.address}
          </p>
        ))}
        {g.rounds
          .filter((x) => x.teeOffTime)
          .map((x, i) => (
            <p key={i} className="mt-1 text-sm text-white/75">
              Round {i + 1}: {golfCourseLabel(x)}, {formatUkDate(x.date)} tee-off {x.teeOffTime}
              {x.returnCollectionTime ? `, collect ${x.returnCollectionTime}` : ""}
            </p>
          ))}
        {g.itineraryNotes ? <p className="mt-2 whitespace-pre-line break-words text-sm text-white">“{g.itineraryNotes}”</p> : null}
        <p className="mt-2 text-xs text-white/50">
          Source: {sourceLabel(g.referral.source)}
          {g.referral.referredBy ? ` · Referred by ${g.referral.referredBy}` : ""}
          {g.referral.partnerTag ? ` · Partner link ${g.referral.partnerTag}` : ""}
          {g.referral.referrer ? ` · From ${g.referral.referrer}` : ""} · {r.reference}
        </p>
      </div>

      <div className={card}>
        <p className={title}>Journeys ({journeys.length})</p>
        <p className="mt-1 text-xs text-white/55">
          Each journey becomes its own job after payment. Set every pickup time before quoting. Changing journeys after a quote withdraws it.
        </p>
        <ol className="mt-3 space-y-3">
          {journeys.map((j, i) => (
            <li key={i} className="rounded-xl border border-white/10 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-bold text-white">Journey {i + 1}</span>
                {editable && journeys.length > 1 ? (
                  <button type="button" className="min-h-11 text-sm text-red-200 underline" onClick={() => { setJourneys(journeys.filter((_, k) => k !== i)); setDirty(true); }}>
                    Remove
                  </button>
                ) : null}
              </div>
              <div className="mt-2 grid gap-2 sm:grid-cols-2">
                <label className="text-xs text-white/60">
                  Date
                  <input type="date" className={field} value={j.date} disabled={!editable} onChange={(e) => setJ(i, { date: e.target.value })} />
                </label>
                <label className="text-xs text-white/60">
                  Pickup time {j.time ? "" : <strong className="text-amber-200">— to set</strong>}
                  <input type="time" className={field} value={j.time} disabled={!editable} onChange={(e) => setJ(i, { time: e.target.value })} />
                </label>
                <label className="text-xs text-white/60 sm:col-span-2">
                  Pickup
                  <input className={field} value={j.pickup} disabled={!editable} onChange={(e) => setJ(i, { pickup: e.target.value })} />
                </label>
                <label className="text-xs text-white/60 sm:col-span-2">
                  Destination
                  <input className={field} value={j.destination} disabled={!editable} onChange={(e) => setJ(i, { destination: e.target.value })} />
                </label>
                <label className="text-xs text-white/60">
                  Flight
                  <input className={field} value={j.flightNumber ?? ""} disabled={!editable} onChange={(e) => setJ(i, { flightNumber: e.target.value })} />
                </label>
                <label className="text-xs text-white/60">
                  Note for the customer
                  <input className={field} value={j.note ?? ""} disabled={!editable} onChange={(e) => setJ(i, { note: e.target.value })} />
                </label>
              </div>
            </li>
          ))}
        </ol>
        {editable ? (
          <div className="mt-3 flex flex-col gap-2 sm:flex-row">
            <button
              type="button"
              className={secondary}
              onClick={() => {
                const last = journeys[journeys.length - 1];
                setJourneys([...journeys, { kind: "transfer", date: last?.date ?? "", time: "", pickup: last?.destination ?? "", destination: "" }]);
                setDirty(true);
              }}
            >
              Add a journey
            </button>
            <button
              type="button"
              className={primary}
              disabled={!dirty || Boolean(busy)}
              onClick={() =>
                void run(
                  "Journeys",
                  { type: "owner_update_golf_journeys", journeys },
                  r.status === "QUOTED" ? "Saving new journeys withdraws the quote you sent. Continue?" : undefined,
                )
              }
            >
              Save journeys
            </button>
          </div>
        ) : null}
      </div>

      {editable ? <OwnerFareRecommendation ownerKey={ownerKey} source="bespoke" reference={r.reference} revision={r.version} /> : null}

      {editable ? (
        <div className={card}>
          <p className={title}>Review and quote</p>
          <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:flex-wrap">
            {r.status === "NEW" ? (
              <button type="button" className={secondary} disabled={Boolean(busy)} onClick={() => void run("Accepted for review", { type: "owner_start_review" })}>
                Accept — checking availability
              </button>
            ) : null}
            <button type="button" className={secondary} disabled={Boolean(busy)} onClick={() => void run("Busy period", { type: "owner_set_golf_busy", busyPeriod: !g.busyPeriod })}>
              {g.busyPeriod ? "Remove busy-period flag" : "Flag busy period (6–26 Sep 2027)"}
            </button>
          </div>
          <label className="mt-3 block text-xs text-white/60">
            Vehicle note (on the jobs)
            <input className={field} value={vehicleNote} onChange={(e) => setVehicleNote(e.target.value)} />
          </label>
          <button
            type="button"
            className={`${secondary} mt-2`}
            disabled={Boolean(busy)}
            onClick={() => void run("Availability", { type: "owner_update_availability", availability: "available", vehicleNote })}
          >
            Mark available
          </button>
          <label className="mt-3 block text-xs text-white/60">
            Internal notes (never shown to the customer)
            <textarea className={`${field} min-h-24`} value={notes} onChange={(e) => setNotes(e.target.value)} />
          </label>
          <button
            type="button"
            className={`${secondary} mt-2`}
            disabled={Boolean(busy)}
            onClick={() =>
              void run("Internal notes", {
                type: "owner_set_costs",
                estimatedDriverCostGbp: r.owner.estimatedDriverCostGbp ?? null,
                estimatedOtherCostsGbp: r.owner.estimatedOtherCostsGbp ?? null,
                internalNotes: notes,
              })
            }
          >
            Save notes
          </button>

          <div className="mt-4 grid gap-2 sm:grid-cols-2">
            <label className="text-xs text-white/60">
              Price for all journeys (£)
              <input className={field} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder={r.quote ? String(r.quote.amountGbp) : ""} />
            </label>
            <label className="text-xs text-white/60">
              Valid for (days, up to 14)
              <input className={field} inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} />
            </label>
            <label className="text-xs text-white/60 sm:col-span-2">
              Message to the customer (optional)
              <textarea className={`${field} min-h-20`} value={customerMessage} onChange={(e) => setCustomerMessage(e.target.value)} />
            </label>
          </div>
          {missingTimes > 0 ? (
            <p className="mt-2 text-sm text-amber-200">{missingTimes} journey{missingTimes === 1 ? " needs" : "s need"} a pickup time before you can quote.</p>
          ) : null}
          {dirty ? <p className="mt-2 text-sm text-amber-200">Save the journeys first.</p> : null}
          <button
            type="button"
            className={`${primary} mt-3`}
            disabled={Boolean(busy) || dirty || missingTimes > 0}
            onClick={() => {
              const amountGbp = Number(amount);
              const validityHours = Math.round(Number(days) * 24);
              if (!(amountGbp > 0) || !(validityHours >= 1 && validityHours <= 336)) {
                setMessage({ tone: "error", text: "Enter a price and a validity of 1 to 14 days." });
                return;
              }
              void run(
                r.quote ? "Revised quote sent" : "Quote sent",
                { type: "owner_issue_quote", amountGbp, validityHours, ...(customerMessage.trim() ? { customerMessage } : {}) },
                `Email a personalised quote of £${amountGbp.toFixed(2)} for ${journeys.length} journeys to ${r.customer.email}?`,
              );
            }}
          >
            {r.quote ? "Send revised quote" : "Send personalised quote"}
          </button>
          {customerLink ? <p className="mt-2 break-all text-xs text-white/60">Customer link: {customerLink}</p> : null}

          <div className="mt-4 flex flex-col gap-2 border-t border-white/10 pt-4 sm:flex-row">
            {r.quote ? (
              <button type="button" className={secondary} disabled={Boolean(busy)} onClick={() => void run("Quote email re-sent", { type: "resend_quote_email" })}>
                Re-send quote email
              </button>
            ) : null}
            <button type="button" className={danger} disabled={Boolean(busy)} onClick={() => void run("Declined", { type: "owner_decline" }, "Decline this golf enquiry?")}>
              Decline
            </button>
          </div>
        </div>
      ) : null}

      {r.quote ? (
        <div className={card}>
          <p className={title}>Quote</p>
          <p className="mt-2 text-white">
            {gbp(r.quote.amountGbp)} · version {r.quote.version} · expires {formatUkInstant(r.quote.expiresAt, { withZoneLabel: false })}
          </p>
        </div>
      ) : null}

      <GolfManualPaymentCard
        ownerKey={ownerKey}
        r={r}
        onDone={(view, next, msg) => {
          apply(view);
          if (next.length) setNotifications(next);
          setMessage(msg);
          void reload();
        }}
      />

      <GolfCancelCard
        ownerKey={ownerKey}
        r={r}
        onDone={(view, next, msg) => {
          apply(view);
          if (next.length) setNotifications(next);
          setMessage(msg);
          void reload();
        }}
      />

      {r.payments.length ? (
        <div className={card}>
          <p className={title}>Payments</p>
          {r.payments.map((p) => (
            <p key={p.paymentReference} className="mt-2 break-all text-sm text-white/80">
              {gbp(p.amountGbp)} · {p.outcome === "accepted" ? "accepted" : "needs review"} · {p.manual ? "bank transfer / cash (no Google Ads conversion)" : "online"} · {p.paymentReference}
              {p.reviewReasons?.length ? ` · ${p.reviewReasons.map((x) => BESPOKE_PAYMENT_REVIEW_REASON_LABELS[x]).join("; ")}` : ""}
            </p>
          ))}
          {r.review?.open ? (
            <div className="mt-3 flex flex-col gap-2 sm:flex-row">
              <button type="button" className={primary} disabled={Boolean(busy)} onClick={() => void run("Payment accepted", { type: "owner_resolve_review", resolution: "accept_payment", note: "Accepted from Golf enquiries" }, "Accept this payment and create the booking and jobs?")}>
                Accept payment
              </button>
              <button type="button" className={danger} disabled={Boolean(busy)} onClick={() => void run("Refund required", { type: "owner_resolve_review", resolution: "manual_refund_required", note: "Refund from Golf enquiries" }, "Mark this payment for a manual refund?")}>
                Manual refund required
              </button>
            </div>
          ) : null}
          {r.bookingReference ? <p className="mt-2 text-sm text-white">Booking {r.bookingReference} — one job per journey in Jobs.</p> : null}
          {g.isTest && r.status === "CONFIRMED" ? (
            <p className="mt-1 text-xs text-white/60">Test booking: never added to the calendar.</p>
          ) : calendar && r.status === "CONFIRMED" ? (
            <p className="mt-1 text-xs text-white/60">
              Calendar: {calendar.eventIds.length} of {journeys.length} journeys logged.
              {calendar.configured && calendar.eventIds.length < journeys.length ? (
                <button type="button" className="ml-2 underline" disabled={Boolean(busy)} onClick={() => void run("Calendar", { type: "retry_calendar" })}>
                  Retry calendar
                </button>
              ) : null}
            </p>
          ) : null}
        </div>
      ) : null}

      {notifications.length ? (
        <div className={card}>
          <p className={title}>Emails</p>
          <ul className="mt-2 space-y-1 text-xs text-white/65">
            {notifications.map((n) => (
              <li key={n.key}>
                {n.kind} — {needsReview(n) ? "Needs review" : n.status}
                {n.provider === "email-centre" ? " · Email Centre" : ""}
                {n.delivery ? ` (${n.delivery})` : ""}
                {n.status === "failed" && n.error ? <span className="block text-amber-200/90">Not sent: {n.error}</span> : null}
                {needsReview(n) ? (
                  <span className="block text-amber-200/90">Delivery uncertain — it may have reached the customer. Check with them before contacting them again; it cannot be resent from here.</span>
                ) : null}
              </li>
            ))}
          </ul>
          {/* Resend only when we KNOW nothing went out: a failed acknowledgement and no copy
              that is sending, accepted or handed to the Email Centre. The server enforces the same. */}
          {notifications.some((n) => n.kind === "request_acknowledgement" && n.status === "failed") &&
          !notifications.some((n) => n.kind === "request_acknowledgement" && n.status !== "failed" && n.status !== "skipped") ? (
            <div className="mt-3">
              <p className="text-xs text-amber-200/90">
                The acknowledgement was not sent.
              </p>
              <button
                type="button"
                className={`${secondary} mt-2`}
                disabled={Boolean(busy)}
                onClick={() =>
                  void run(
                    "Acknowledgement re-sent",
                    { type: "resend_notification", kind: "acknowledgement" },
                    "Send the enquiry acknowledgement to the customer now?",
                  )
                }
              >
                Resend acknowledgement
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
