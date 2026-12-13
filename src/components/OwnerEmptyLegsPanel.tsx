"use client";

/**
 * Owner-only read-only Empty Legs table.
 * Lists the empty journeys in the diary (home to a pickup, a drop-off back home) under the
 * live Empty Run rule, and the bookings paid at an Empty Run price. Never unlocks live
 * Smart Return pricing and never changes a price.
 */
import { Fragment, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  EMPTY_LEGS_PREVIEW_ASSUMPTIONS,
  EMPTY_LEGS_PREVIEW_MAX_RANGE_DAYS,
  emptyLegsPreviewCsv,
  PRE_PICKUP_STATUS_LABEL,
  validateEmptyLegsPreviewDateRange,
  type EmptyLegCorridorDirection,
  type EmptyLegOpportunity,
  type EmptyLegsPreviewReport,
} from "../../shared/empty-legs-preview";
import {
  fetchEmptyLegsPreview,
  fetchEmptyRunSettings,
  saveEmptyRunSettings,
  type EmptyRunSettingsPublic,
} from "@/lib/smart-ops-api";

/** Live switch for the Empty Run discount (cheaper fares that fill an empty drive). */
function EmptyRunSwitch({ ownerKey }: { ownerKey: string }) {
  const [settings, setSettings] = useState<EmptyRunSettingsPublic | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    fetchEmptyRunSettings(ownerKey)
      .then((value) => {
        if (!cancelled) setSettings(value);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "Could not load");
      });
    return () => {
      cancelled = true;
    };
  }, [ownerKey]);
  async function toggle() {
    if (!settings) return;
    setSaving(true);
    setError("");
    try {
      setSettings(await saveEmptyRunSettings(ownerKey, { enabled: !settings.enabled }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save");
    } finally {
      setSaving(false);
    }
  }
  const on = settings?.enabled === true;
  return (
    <div className="rounded-2xl border border-emerald-300/30 bg-emerald-500/10 p-4" data-empty-run-switch>
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-sm font-bold text-white">Empty Run discount</p>
          <p className="mt-1 text-xs leading-snug text-white/70">
            When a confirmed job leaves an empty Belfast–Dublin corridor leg, eligible one-way journeys
            toward the pickup or back toward base can get up to {settings?.maxDiscountPercent ?? 25}% off
            (never below £{settings?.minFareGbp ?? 185}). Airport fees stay full price.
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={on}
          disabled={!settings || saving}
          onClick={() => void toggle()}
          className={`min-h-11 shrink-0 rounded-xl px-4 text-sm font-bold ${on ? "bg-emerald-500 text-white" : "bg-white/10 text-white/80"}`}
        >
          {saving ? "Saving…" : on ? "ON" : "OFF"}
        </button>
      </div>
      {error ? <p className="mt-2 text-xs text-red-200">{error}</p> : null}
    </div>
  );
}

type OwnerEmptyLegsPanelProps = {
  ownerKey: string;
};

type StatusFilter = "all" | EmptyLegOpportunity["status"];
type TypeFilter = "all" | EmptyLegOpportunity["type"];
type DirectionFilter = "all" | EmptyLegCorridorDirection;

function todayYmdLondon(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function addDaysYmd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  const utc = Date.UTC(y, m - 1, d) + days * 86_400_000;
  const dt = new Date(utc);
  const yyyy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function money(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return `£${value.toFixed(2)}`;
}

function miles(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return `${value} mi`;
}

function typeLabel(type: EmptyLegOpportunity["type"]): string {
  return type === "post_dropoff_return" ? "Post-drop-off" : "Pre-pickup";
}

function statusClass(status: EmptyLegOpportunity["status"]): string {
  if (status === "preview_priced") return "border-emerald/40 bg-emerald/10 text-emerald";
  if (status === "filled") return "border-emerald/40 bg-emerald/20 text-white";
  if (status === "unsupported_unpriced") return "border-amber-200/30 bg-amber-100/10 text-amber-100";
  return "border-white/15 bg-white/5 text-white/70";
}

/** Fare cells. Diary rows carry their own values; older rows keep the pre-pickup wording. */
function normalFareCell(item: EmptyLegOpportunity): string {
  if (item.diary) return money(item.normalTotalFareGbp);
  return item.type === "pre_pickup_positioning" ? "—" : money(item.normalTotalFareGbp);
}

function suggestedFareCell(item: EmptyLegOpportunity): string {
  if (!item.diary) return item.type === "pre_pickup_positioning" ? "Unpriced" : money(item.suggestedTotalFareGbp);
  if (item.status === "filled") return item.filledBy?.paidGbp != null ? `${money(item.filledBy.paidGbp)} paid` : "Booked";
  if (item.status === "linked") return "—";
  if (item.suggestedTotalFareGbp != null) return money(item.suggestedTotalFareGbp);
  if (item.reason === "EMPTY_RUN_AT_FLOOR") return "No discount";
  if (item.reason === "EMPTY_RUN_DISABLED") return "Switched off";
  return "When asked";
}

function statusCell(item: EmptyLegOpportunity): ReactNode {
  if (!item.diary) return item.type === "pre_pickup_positioning" ? PRE_PICKUP_STATUS_LABEL : item.statusLabel;
  // When the chip wraps, a short booking reference or a bracketed note stays in one piece.
  const label = item.statusLabel;
  const reference = item.filledBy?.reference || item.linkedTo?.reference || "";
  const tail =
    reference && reference.length <= 12 && label.endsWith(` ${reference}`)
      ? reference
      : (/ (\([^()]{1,16}\))$/.exec(label)?.[1] ?? "");
  if (!tail) return <span>{label}</span>;
  return (
    <span>
      {label.slice(0, -tail.length)}
      <span className="whitespace-nowrap">{tail}</span>
    </span>
  );
}

function channelLabel(channel: string | null): string {
  if (channel === "website") return "Website booking form";
  if (channel === "quote_link") return "Quote link (WhatsApp, phone or email)";
  if (channel === "personal_quote") return "Personal quote link";
  return "Not recorded";
}

function windowLabel(item: EmptyLegOpportunity): ReactNode {
  if (!item.windowStartLocal && !item.windowEndLocal) return "—";
  const start = item.windowStartLocal?.replace("T", " ") || "—";
  const end = item.windowEndLocal?.replace("T", " ") || "—";
  // Diary rows where the whole window is on one day: the two times on one line. The date is only
  // repeated when it is not the booking's own date (shown in the first column).
  if (item.diary && item.windowStartLocal && item.windowEndLocal && item.windowStartLocal.slice(0, 10) === item.windowEndLocal.slice(0, 10)) {
    const day = item.windowStartLocal.slice(0, 10);
    const times = `${item.windowStartLocal.slice(11, 16)} → ${item.windowEndLocal.slice(11, 16)}`;
    return (
      <>
        {day !== item.parentTripDate ? <span className="block whitespace-nowrap">{day}</span> : null}
        <span className="block whitespace-nowrap">{times}</span>
      </>
    );
  }
  return `${start} → ${end}`;
}

function SummaryCard({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-2xl border border-white/10 bg-navy/70 p-4">
      <p className="text-xs uppercase tracking-wider text-white/45">{label}</p>
      <p className="mt-1 text-2xl font-bold text-white">{value}</p>
    </div>
  );
}

export default function OwnerEmptyLegsPanel({ ownerKey }: OwnerEmptyLegsPanelProps) {
  const initialFrom = todayYmdLondon();
  const [from, setFrom] = useState(initialFrom);
  const [to, setTo] = useState(addDaysYmd(initialFrom, 21));
  const [typeFilter, setTypeFilter] = useState<TypeFilter>("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [directionFilter, setDirectionFilter] = useState<DirectionFilter>("all");
  const [vehicleFilter, setVehicleFilter] = useState("all");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [report, setReport] = useState<EmptyLegsPreviewReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    setNotice("");
    const range = validateEmptyLegsPreviewDateRange(from, to);
    if (!range.ok) {
      setReport(null);
      setError(range.error);
      setLoading(false);
      return;
    }
    try {
      const result = await fetchEmptyLegsPreview(ownerKey, range.fromYmd, range.toYmd);
      setReport(result.report);
      setNotice(result.message);
    } catch (err) {
      setReport(null);
      setError(err instanceof Error ? err.message : "Could not load Empty Legs preview");
    } finally {
      setLoading(false);
    }
  }, [ownerKey, from, to]);

  useEffect(() => {
    void load();
  }, [load]);

  const vehicleOptions = useMemo(() => {
    const set = new Set<string>();
    for (const item of report?.opportunities || []) {
      // Vehicle is not on opportunity yet — keep placeholder filter for future driver/vehicle wiring.
      void item;
    }
    return ["all"];
  }, [report]);

  const opportunities = useMemo(() => {
    let list = report?.opportunities || [];
    if (typeFilter !== "all") list = list.filter((item) => item.type === typeFilter);
    if (statusFilter !== "all") list = list.filter((item) => item.status === statusFilter);
    if (directionFilter !== "all") {
      list = list.filter((item) => item.opportunityCorridor === directionFilter);
    }
    void vehicleFilter;
    void vehicleOptions;
    return list;
  }, [report, typeFilter, statusFilter, directionFilter, vehicleFilter, vehicleOptions]);

  const totals = report?.totals;

  function downloadCsv() {
    if (!report) return;
    const csv = emptyLegsPreviewCsv(report);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `empty-legs-preview-${report.fromYmd}-to-${report.toYmd}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <section className="mb-10 w-full min-w-0 max-w-full space-y-4" data-owner-empty-legs>
      <EmptyRunSwitch ownerKey={ownerKey} />
      <div className="rounded-2xl border border-amber-200/25 bg-amber-100/10 p-4">
        <p className="text-sm font-bold text-amber-100">Table below: read-only (the Empty Run switch above is the only live discount)</p>
        {report?.mode === "diary" ? (
          <p className="mt-2 text-sm text-white/75" data-empty-legs-diary-note>
            The table lists the journeys your car makes empty: the drive from home to a pickup and the
            drive from a drop-off back home, when that drive is {report.liveEmptyRun?.minEmptyLegMiles ?? 40} miles
            or more. A drive that runs into another booking, or that a discounted booking has already
            filled, is shown but not counted. Smart Return stays OFF.
          </p>
        ) : (
          <p className="mt-2 text-sm text-white/75">
            {EMPTY_LEGS_PREVIEW_ASSUMPTIONS.label}. The table remains a simulation; the Empty Run switch above
            controls live corridor offers in both directions. Live offers use the switch&apos;s discount and fare floor.
            Airport fees and Estate stay unchanged; offers do not stack with the 5% same-booking return discount.
          </p>
        )}
        <p className="mt-2 text-xs text-white/55">
          Contribution = discounted revenue − incremental costs (detour + passenger airport fees).
          Waiting-time cost is marked unavailable until modelled. Empty miles converted into paid
          miles ≠ estimated mileage potentially eliminated.
        </p>
        {notice ? <p className="mt-2 text-xs text-white/55">{notice}</p> : null}
      </div>

      <div className="rounded-2xl border border-white/10 bg-navy/70 p-4">
        <div className="flex flex-wrap items-end gap-3">
          <label className="text-xs text-white/50">
            From
            <input
              type="date"
              value={from}
              onChange={(event) => setFrom(event.target.value)}
              className="mt-1 block min-h-11 rounded-xl border border-white/15 bg-navy px-3 text-sm text-white"
            />
          </label>
          <label className="text-xs text-white/50">
            To
            <input
              type="date"
              value={to}
              min={from}
              max={addDaysYmd(from, EMPTY_LEGS_PREVIEW_MAX_RANGE_DAYS)}
              onChange={(event) => setTo(event.target.value)}
              className="mt-1 block min-h-11 rounded-xl border border-white/15 bg-navy px-3 text-sm text-white"
            />
          </label>
          <label className="text-xs text-white/50">
            Direction
            <select
              value={directionFilter}
              onChange={(event) => setDirectionFilter(event.target.value as DirectionFilter)}
              className="mt-1 block min-h-11 rounded-xl border border-white/15 bg-navy px-3 text-sm text-white"
            >
              <option value="all">All directions</option>
              <option value="belfast_to_dublin">Greater Belfast → Dublin</option>
              <option value="dublin_to_belfast">Dublin → Greater Belfast</option>
              <option value="other">Other</option>
            </select>
          </label>
          <label className="text-xs text-white/50">
            Type
            <select
              value={typeFilter}
              onChange={(event) => setTypeFilter(event.target.value as TypeFilter)}
              className="mt-1 block min-h-11 rounded-xl border border-white/15 bg-navy px-3 text-sm text-white"
            >
              <option value="all">Post-drop-off + pre-pickup</option>
              <option value="post_dropoff_return">Post-drop-off only</option>
              <option value="pre_pickup_positioning">Pre-pickup only</option>
            </select>
          </label>
          <label className="text-xs text-white/50">
            Status
            <select
              value={statusFilter}
              onChange={(event) => setStatusFilter(event.target.value as StatusFilter)}
              className="mt-1 block min-h-11 rounded-xl border border-white/15 bg-navy px-3 text-sm text-white"
            >
              <option value="all">All statuses</option>
              <option value="preview_priced">Estimate shown</option>
              <option value="preview_ineligible">No discount</option>
              <option value="unsupported_unpriced">Priced when asked</option>
              <option value="filled">Filled by a discounted booking</option>
              <option value="linked">Linked to another booking</option>
            </select>
          </label>
          <label className="text-xs text-white/50">
            Vehicle / driver
            <select
              value={vehicleFilter}
              onChange={(event) => setVehicleFilter(event.target.value)}
              className="mt-1 block min-h-11 rounded-xl border border-white/15 bg-navy px-3 text-sm text-white"
              disabled
              title="Vehicle/driver filtering will use assignment data in a later phase"
            >
              <option value="all">All (not yet wired)</option>
            </select>
          </label>
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading}
            className="btn-secondary min-h-11 px-4"
          >
            {loading ? "Loading…" : "Refresh"}
          </button>
          <button
            type="button"
            onClick={downloadCsv}
            disabled={!report || loading}
            className="btn-secondary min-h-11 px-4"
            data-empty-legs-csv
          >
            Export CSV
          </button>
        </div>
        <p className="mt-3 text-xs text-white/45">
          Maximum range {EMPTY_LEGS_PREVIEW_MAX_RANGE_DAYS} days. To cannot be earlier than From.
          Invalid ranges are blocked in the dashboard and by the Owner API.
        </p>
      </div>

      {error ? (
        <p className="rounded-2xl border border-red-300/30 bg-red-500/10 px-4 py-3 text-sm text-red-100" role="alert">
          {error}
        </p>
      ) : null}

      <div className="grid gap-3 sm:grid-cols-2 min-[64rem]:grid-cols-3" data-empty-legs-summary>
        <SummaryCard
          label="Upcoming potential empty legs"
          value={totals ? String(totals.upcomingPotential) : "—"}
        />
        <SummaryCard
          label="Post-drop-off opportunities"
          value={totals ? String(totals.postDropoffCount) : "—"}
        />
        <SummaryCard
          label="Pre-pickup opportunities"
          value={totals ? String(totals.prePickupCount) : "—"}
        />
        <SummaryCard
          label="Estimated additional revenue potential"
          value={money(totals?.estimatedAdditionalRevenuePotentialGbp)}
        />
        <SummaryCard
          label="Empty miles converted into paid miles"
          value={miles(totals?.emptyMilesPotentiallyConvertible)}
        />
        <SummaryCard
          label="Estimated mileage potentially eliminated"
          value={miles(totals?.actualMileagePotentiallyEliminated)}
        />
      </div>
      {report?.mode === "diary" && totals && totals.filledCount + totals.linkedCount > 0 ? (
        <p className="text-xs text-white/55" data-empty-legs-not-counted>
          Not counted above: {totals.filledCount} filled by a discounted booking, {totals.linkedCount} linked
          to another booking.
        </p>
      ) : null}

      {report?.mode === "diary" ? (
        <div className="rounded-2xl border border-white/10 bg-navy/70 p-4" data-empty-run-bookings>
          <h3 className="text-sm font-bold uppercase tracking-wider text-white/50">
            Bookings paid at an Empty Run price ({report.discountedBookings.length})
          </h3>
          <p className="mt-1 text-xs text-white/45">
            Recorded at checkout from now on. A confirmed booking keeps its agreed price.
          </p>
          {report.discountedBookings.length === 0 ? (
            <p className="mt-3 text-sm text-white/60">None in these dates.</p>
          ) : (
            <ul className="mt-3 space-y-2">
              {report.discountedBookings.map((booking) => (
                <li
                  key={`${booking.reference}-${booking.tripDate}-${booking.tripTime}`}
                  className="rounded-xl border border-white/10 px-3 py-3 text-sm text-white/80"
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                    <p className="font-semibold text-white">
                      {booking.reference} · {booking.tripDate} {booking.tripTime}
                    </p>
                    <p className="font-semibold text-white">
                      {money(booking.paidGbp)} paid · saved {money(booking.savingGbp)}
                    </p>
                  </div>
                  <p className="mt-1 break-words text-white/70">{booking.routeLabel}</p>
                  <p className="mt-1 text-xs text-white/55">
                    Standard fare {money(booking.normalGbp)} · {channelLabel(booking.channel)}
                    {booking.sourceBookingId ? ` · fills the empty journey of booking ${booking.sourceBookingId}` : ""}
                  </p>
                  {booking.sourceStillInDiary === false ? (
                    <p className="mt-2 rounded-lg border border-amber-200/30 bg-amber-100/10 px-2.5 py-1.5 text-xs font-semibold text-amber-100">
                      The booking that created this empty journey is no longer in the diary for that day.
                      This customer&apos;s price stands. Check your plan for the journey.
                    </p>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}

      <div className="rounded-2xl border border-white/10 bg-navy/70 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-bold uppercase tracking-wider text-white/50">
            Live Smart Return flags
          </h3>
          <p className="text-sm font-semibold text-amber-100">
            Pricing {report?.liveSmartReturnPricing ? "ON" : "OFF"} · Corridor{" "}
            {report?.liveReturnCorridorMatching ? "ON" : "OFF"}
          </p>
        </div>
      </div>

      <div className="rounded-2xl border border-white/10 bg-navy/70 p-4">
        <h3 className="text-sm font-bold uppercase tracking-wider text-white/50">
          Shadow diagnostics
        </h3>
        <p className="mt-1 text-xs text-white/45">
          Reuses Smart Return shadow fingerprints ({report?.shadowSampleCount ?? 0} samples). No
          fabricated results — empty list means unavailable or none yet.
        </p>
        <ul className="mt-3 space-y-2 text-sm text-white/75">
          {(report?.shadowReasonCounts || []).map((row) => (
            <li
              key={row.reason}
              className="flex items-center justify-between gap-3 rounded-xl border border-white/10 px-3 py-2"
            >
              <span className="font-mono text-xs text-white/80">{row.reason}</span>
              <span className="font-semibold text-white">{row.count}</span>
            </li>
          ))}
          {!loading && report && report.shadowReasonCounts.length === 0 ? (
            <li className="text-white/50">Shadow log unavailable or empty for this environment.</li>
          ) : null}
        </ul>
      </div>

      <div className="overflow-x-auto rounded-2xl border border-white/10 bg-navy/70" data-empty-legs-table>
        <div className="border-b border-white/10 px-4 py-3">
          <h3 className="text-sm font-bold uppercase tracking-wider text-white/50">
            Opportunity table ({opportunities.length})
          </h3>
          <p className="mt-1 text-xs text-white/45">
            All fares are estimates. Live customer prices unchanged.
            {report?.mode === "diary"
              ? " Time window: when a passenger travelling the whole way would need to set off for the live rule to apply. Distances are estimates."
              : ""}
          </p>
        </div>
        {loading && !report ? (
          <p className="px-4 py-3 text-sm text-white/55">Loading confirmed bookings…</p>
        ) : null}
        {!loading && opportunities.length === 0 ? (
          <p className="px-4 py-3 text-sm text-white/60">
            {report?.mode === "diary"
              ? `No empty journeys of ${report.liveEmptyRun?.minEmptyLegMiles ?? 40} miles or more match these dates and filters.`
              : "No long-distance / Dublin corridor parents match these filters."}
          </p>
        ) : null}
        {opportunities.length > 0 ? (
          <table className="min-w-full text-left text-sm text-white/80">
            <thead className="bg-white/[0.03] text-xs uppercase tracking-wider text-white/45">
              <tr>
                <th className="px-3 py-3 font-semibold min-[64rem]:px-2">Date</th>
                <th className="px-3 py-3 font-semibold min-[64rem]:px-2">Existing journey</th>
                <th className="px-3 py-3 font-semibold min-[64rem]:px-2">Empty-leg direction</th>
                <th className="px-3 py-3 font-semibold min-[64rem]:px-2">Type</th>
                <th className="px-3 py-3 font-semibold min-[64rem]:px-2">Time window</th>
                <th className="px-3 py-3 font-semibold min-[64rem]:px-2">Normal fare</th>
                <th className="px-3 py-3 font-semibold min-[64rem]:px-2">Suggested fare</th>
                <th className="px-3 py-3 font-semibold min-[64rem]:px-2">Incremental contribution</th>
                <th className="px-3 py-3 font-semibold min-[64rem]:px-2">Empty mi → paid</th>
                <th className="px-3 py-3 font-semibold min-[64rem]:px-2">Status</th>
              </tr>
            </thead>
            <tbody>
              {opportunities.map((item) => {
                const open = expandedId === item.id;
                return (
                  <Fragment key={item.id}>
                    <tr
                      className="border-t border-white/10 hover:bg-white/[0.03]"
                      data-empty-leg-type={item.type}
                      data-empty-leg-status={item.status}
                    >
                      <td className="px-3 py-3 min-[64rem]:px-2 whitespace-nowrap">
                        <button
                          type="button"
                          className="text-left font-semibold text-white underline-offset-2 hover:underline"
                          onClick={() => setExpandedId(open ? null : item.id)}
                          aria-expanded={open}
                        >
                          {item.parentTripDate}
                        </button>
                        <div className="text-xs text-white/45">{item.parentTripTime}</div>
                      </td>
                      <td className="px-3 py-3 min-[64rem]:px-2">{item.parentDirectionLabel}</td>
                      <td className="px-3 py-3 min-[64rem]:px-2">{item.opportunityDirectionLabel}</td>
                      <td className="px-3 py-3 min-[64rem]:px-2 whitespace-nowrap">{typeLabel(item.type)}</td>
                      <td className="px-3 py-3 min-[64rem]:px-2 text-xs">{windowLabel(item)}</td>
                      <td className="px-3 py-3 min-[64rem]:px-2 whitespace-nowrap">{normalFareCell(item)}</td>
                      <td className="px-3 py-3 min-[64rem]:px-2 whitespace-nowrap">{suggestedFareCell(item)}</td>
                      <td className="px-3 py-3 min-[64rem]:px-2 whitespace-nowrap">
                        {money(item.economics.contributionVsIncrementalGbp)}
                      </td>
                      <td className="px-3 py-3 min-[64rem]:px-2 whitespace-nowrap">
                        {miles(item.economics.emptyMilesConvertedToPaid)}
                      </td>
                      <td className="px-3 py-3 min-[64rem]:px-2">
                        <span
                          className={`inline-flex border px-2.5 py-1 text-xs font-semibold ${item.diary ? "rounded-xl whitespace-nowrap min-[64rem]:min-w-[8.25rem] min-[64rem]:whitespace-normal " : "rounded-full "}${statusClass(item.status)}`}
                        >
                          {statusCell(item)}
                        </span>
                      </td>
                    </tr>
                    {open ? (
                      <tr className="border-t border-white/5 bg-black/20">
                        <td colSpan={10} className="px-4 py-4">
                          <div className="grid gap-3 sm:grid-cols-2 min-[64rem]:grid-cols-3 text-sm text-white/75">
                            <div>
                              <p className="text-xs text-white/45">Parent booking reference</p>
                              <p className="font-mono text-xs">{item.parentBookingId}</p>
                            </div>
                            <div>
                              <p className="text-xs text-white/45">Journey timing</p>
                              <p>
                                {item.parentTripDate} {item.parentTripTime}
                              </p>
                            </div>
                            <div>
                              <p className="text-xs text-white/45">Estimated travel duration</p>
                              <p>
                                {item.estimatedDurationMinutes != null
                                  ? `${item.estimatedDurationMinutes} min`
                                  : "—"}
                              </p>
                            </div>
                            <div>
                              <p className="text-xs text-white/45">Route alignment</p>
                              <p>{item.alignment != null ? item.alignment : "—"}</p>
                            </div>
                            <div>
                              <p className="text-xs text-white/45">Detour estimate</p>
                              <p>{miles(item.economics.estimatedDetourMiles)}</p>
                            </div>
                            <div>
                              <p className="text-xs text-white/45">Smart Return / reason</p>
                              <p className="font-mono text-xs">{item.reason}</p>
                            </div>
                            <div>
                              <p className="text-xs text-white/45">Normal journey / total (est.)</p>
                              <p>
                                {money(item.normalJourneyFareGbp)} / {money(item.normalTotalFareGbp)}
                              </p>
                            </div>
                            <div>
                              <p className="text-xs text-white/45">Suggested journey / total (est.)</p>
                              <p>
                                {item.type === "pre_pickup_positioning" && !item.diary
                                  ? "Unpriced"
                                  : `${money(item.suggestedJourneyFareGbp)} / ${money(item.suggestedTotalFareGbp)}`}
                              </p>
                            </div>
                            <div>
                              <p className="text-xs text-white/45">Customer saving / effective %</p>
                              <p>
                                {money(item.suggestedSavingGbp)}
                                {item.effectiveDiscountPercent != null
                                  ? ` · ${item.effectiveDiscountPercent}%`
                                  : ""}
                              </p>
                            </div>
                            <div>
                              <p className="text-xs text-white/45">Airport fixed (undiscounted)</p>
                              <p>{money(item.airportFixedCostsGbp)}</p>
                            </div>
                            <div>
                              <p className="text-xs text-white/45">Estate premium (undiscounted)</p>
                              <p>{money(item.estatePremiumGbp)}</p>
                            </div>
                            <div>
                              <p className="text-xs text-white/45">Live release open</p>
                              <p>{item.liveReleaseOpen ? "Yes" : "No"}</p>
                            </div>
                            <div>
                              <p className="text-xs text-white/45">Empty miles converted into paid miles</p>
                              <p>{miles(item.economics.emptyMilesConvertedToPaid)}</p>
                            </div>
                            <div>
                              <p className="text-xs text-white/45">
                                Estimated mileage potentially eliminated
                              </p>
                              <p>{miles(item.economics.actualMileageEliminated)}</p>
                            </div>
                            <div>
                              <p className="text-xs text-white/45">Costs incurred anyway</p>
                              <p>{money(item.economics.costsIncurredAnywayGbp)}</p>
                            </div>
                            <div>
                              <p className="text-xs text-white/45">Incremental cost</p>
                              <p>{money(item.economics.incrementalCostGbp)}</p>
                            </div>
                            <div>
                              <p className="text-xs text-white/45">Waiting-time cost</p>
                              <p>Unavailable (estimate)</p>
                            </div>
                            <div>
                              <p className="text-xs text-white/45">Contribution vs incremental</p>
                              <p>{money(item.economics.contributionVsIncrementalGbp)}</p>
                            </div>
                            <div>
                              <p className="text-xs text-white/45">
                                Loaded £/hr reference (not decision basis)
                              </p>
                              <p>{money(item.economics.loadedOneWayOpCostReferenceGbp)}</p>
                            </div>
                            <div className="sm:col-span-2 min-[64rem]:col-span-3">
                              <p className="text-xs text-white/45">Operational notes / risks</p>
                              <p>{item.notes}</p>
                              <p className="mt-1 text-xs text-white/45">
                                {item.economics.economicsNote}
                              </p>
                            </div>
                          </div>
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        ) : null}
      </div>

      <div className="rounded-2xl border border-white/10 bg-navy/70 p-4">
        <p className="text-sm font-bold text-white">Controls locked — read-only enforcement</p>
        <p className="mt-1 text-sm text-white/55">
          Cannot activate Smart Return, publish fares, approve discounts, change live pricing, create
          bookings, reserve inventory, or send promos. Server save path still hard-locks customer
          Smart Return flags OFF.
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" disabled className="btn-secondary min-h-11 px-4 opacity-40">
            Activate Smart Return (locked)
          </button>
          <button type="button" disabled className="btn-secondary min-h-11 px-4 opacity-40">
            Approve discount (locked)
          </button>
          <button type="button" disabled className="btn-secondary min-h-11 px-4 opacity-40">
            Publish fare (locked)
          </button>
          <button type="button" disabled className="btn-secondary min-h-11 px-4 opacity-40">
            Reserve inventory (locked)
          </button>
        </div>
      </div>
    </section>
  );
}
