"use client";

/**
 * WhatsApp Message Centre sections (owner, 20 Dec 2026): message switches, history, costs, safety.
 * Matches the Email Centre: navy panels, emerald actions, 44 px touch targets, masked numbers only.
 */
import { useEffect, useMemo, useState } from "react";
import {
  CENTRE_GROUPS,
  EMERGENCY_STOP_CONFIRM_WORD,
  EMERGENCY_STOP_KEEPS,
  EMERGENCY_STOP_STOPS,
  type CentreRates,
} from "../../shared/whatsapp-message-centre";
import {
  CentreError,
  fetchCentreHistory,
  fetchCentreUsage,
  fetchPictureCardSwitches,
  retryCentreMessage,
  saveCentreRates,
  saveCentreSwitches,
  savePictureCardSwitch,
  sendCentreTest,
  setCentreEmergencyStop,
  type CentreHistoryRow,
  type CentreOverview,
  type CentreUsage,
} from "@/lib/whatsapp-message-centre-api";

const PICTURE_KIND: Record<string, string> = {
  mat_booking_confirmed: "booking_confirmed",
  mat_add_flight_number: "add_flight_number",
  mat_driver_details: "driver_details",
  mat_driver_on_the_way_live: "driver_on_the_way",
  mat_driver_on_the_way: "driver_on_the_way",
  mat_driver_arrived: "driver_arrived",
  mat_driver_arrived_airport: "driver_arrived",
  mat_airport_pickup: "airport_pickup",
  mat_journey_reminder: "journey_reminder",
};

const STATUS_TONE: Record<CentreHistoryRow["status"], { label: string; bg: string; fg: string }> = {
  accepted: { label: "Accepted", bg: "#E2E8F0", fg: "#071C38" },
  sent: { label: "Sent", bg: "#E2E8F0", fg: "#071C38" },
  delivered: { label: "Delivered", bg: "#2FBF4A", fg: "#071C38" },
  read: { label: "Read", bg: "#2FBF4A", fg: "#071C38" },
  failed: { label: "Failed", bg: "#FFD9D6", fg: "#7A1410" },
};

const HEADER_TONE: Record<NonNullable<CentreHistoryRow["header"]>, { label: string; bg: string; fg: string }> = {
  picture: { label: "Picture sent", bg: "#2FBF4A", fg: "#071C38" },
  banner: { label: "Banner sent", bg: "#E2E8F0", fg: "#071C38" },
  text: { label: "Text fallback", bg: "#FFE8B3", fg: "#5A3B00" },
};

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

function clock(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
}

function when(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
}
function money(n: number | null | undefined): string {
  return typeof n === "number" ? `£${n.toFixed(2)}` : "Not set";
}
function Pill({ label, bg, fg }: { label: string; bg: string; fg: string }) {
  return (
    <span className="rounded-full px-2.5 py-1 text-xs font-semibold" style={{ backgroundColor: bg, color: fg, WebkitTextFillColor: fg }}>
      {label}
    </span>
  );
}
function Note({ text, tone = "info" }: { text: string; tone?: "info" | "warn" | "error" }) {
  const style = tone === "error" ? { backgroundColor: "#B91C1C", color: "#FFFFFF" } : tone === "warn" ? { backgroundColor: "#FFF4DB", color: "#7A4D00" } : { backgroundColor: "rgba(255,255,255,0.08)", color: "#FFFFFF" };
  return (
    <p role={tone === "error" ? "alert" : "status"} className="break-words rounded-xl px-3 py-2 text-sm font-semibold" style={{ ...style, WebkitTextFillColor: style.color }}>
      {text}
    </p>
  );
}

// ---------------------------------------------------------------------------
// Messages: switches with a review step, picture card switches, wording, owner test
// ---------------------------------------------------------------------------

export function CentreMessages({ ownerKey, overview, reload }: { ownerKey: string; overview: CentreOverview; reload: () => Promise<void> }) {
  const [off, setOff] = useState<Record<string, true>>(overview.settings.off);
  const [confirmed, setConfirmed] = useState<string[]>([]);
  const [cards, setCards] = useState<{ mode: string; kinds: Record<string, boolean> } | null | undefined>(undefined);
  const [open, setOpen] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; tone?: "info" | "warn" | "error" } | null>(null);

  useEffect(() => setOff(overview.settings.off), [overview.settings.off]);
  useEffect(() => {
    fetchPictureCardSwitches(ownerKey).then(setCards);
  }, [ownerKey]);

  const changes = overview.messages.filter((m) => Boolean(off[m.name]) !== Boolean(overview.settings.off[m.name]));
  const essentialOff = changes.filter((m) => off[m.name] && m.essential);

  async function run(work: () => Promise<string>) {
    setBusy(true);
    setNote(null);
    try {
      setNote({ text: await work() });
      await reload();
    } catch (error) {
      setNote({ text: error instanceof Error ? error.message : "Something went wrong.", tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      {overview.settings.emergencyStop.on ? <Note tone="error" text="Emergency stop is ON: no automatic WhatsApp message is going out. Lift it under Safety." /> : null}
      {CENTRE_GROUPS.map((group) => {
        const rows = overview.messages.filter((m) => m.group === group);
        if (!rows.length) return null;
        return (
          <div key={group} className="rounded-xl border border-white/15">
            <p className="border-b border-white/10 px-4 py-3 text-sm font-bold text-white">{group}</p>
            <ul className="divide-y divide-white/10">
              {rows.map((m) => {
                const on = !off[m.name];
                const kind = PICTURE_KIND[m.name];
                return (
                  <li key={m.name} data-centre-message={m.name} className="space-y-2 px-4 py-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <div className="min-w-0 flex-1">
                        <p className="break-words text-sm font-bold text-white">
                          {m.label} {m.essential ? <Pill label="Essential" bg="#2FBF4A" fg="#071C38" /> : null}
                        </p>
                        <p className="break-words text-xs text-white/60">{m.when} · Template {m.approval === "approved" ? "approved" : m.approval}</p>
                      </div>
                      <label className="flex min-h-11 items-center gap-2 text-sm font-semibold text-white">
                        <input
                          type="checkbox"
                          className="h-5 w-5 accent-[#2FBF4A]"
                          checked={on}
                          disabled={busy}
                          aria-label={`${m.label} switch`}
                          onChange={(e) => {
                            const next = { ...off };
                            if (e.target.checked) delete next[m.name];
                            else next[m.name] = true;
                            setOff(next);
                          }}
                        />
                        {on ? "On" : "Off"}
                      </label>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      {kind ? (
                        cards === undefined ? null : cards === null ? (
                          <span className="text-white/55">Picture card: not installed yet</span>
                        ) : (
                          <label className="flex min-h-11 items-center gap-2 text-white/80">
                            <input
                              type="checkbox"
                              className="h-5 w-5 accent-[#2FBF4A]"
                              checked={cards.kinds[kind] !== false}
                              disabled={busy}
                              onChange={(e) =>
                                void run(async () => {
                                  const kinds = { ...cards.kinds, [kind]: e.target.checked };
                                  await savePictureCardSwitch(ownerKey, cards.mode, kinds);
                                  setCards({ ...cards, kinds });
                                  return `Picture card for ${m.label}: ${e.target.checked ? "on" : "off"} (main picture card switch: ${cards.mode}).`;
                                })
                              }
                            />
                            Picture card
                          </label>
                        )
                      ) : null}
                      <button type="button" className="min-h-11 rounded-lg border border-white/25 px-3 font-semibold text-white" onClick={() => setOpen(open === m.name ? "" : m.name)} aria-expanded={open === m.name}>
                        {open === m.name ? "Hide wording" : "Wording"}
                      </button>
                      <button
                        type="button"
                        disabled={busy || !overview.ownerTestReady || !overview.whatsAppConnected}
                        className="min-h-11 rounded-lg border border-[#2FBF4A] px-3 font-semibold text-white disabled:opacity-50"
                        onClick={() => void run(async () => (await sendCentreTest(ownerKey, m.name)).message)}
                      >
                        Send test to my phone
                      </button>
                    </div>
                    {open === m.name ? (
                      <div className="rounded-xl bg-[#efe7de] p-3 text-[#111b21]">
                        <p className="max-w-[360px] whitespace-pre-wrap break-words rounded-lg rounded-tl-none bg-white p-3 text-sm shadow">{m.preview}</p>
                        <p className="mt-2 text-xs text-[#3b4a54]">Made-up booking. Set by the Meta-approved template; changing the words needs a new template, which needs your approval.</p>
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
      {!overview.ownerTestReady ? <Note tone="warn" text="Your verified owner mobile isn't set on the server yet, so tests are unavailable. Add it as the GitHub secret OWNER_APPROVAL_WHATSAPP; the next Worker deploy sets it." /> : null}
      <p className="text-xs text-white/55">Tests go only to your verified owner mobile with a made-up booking. WhatsApp charges each one like a normal message.</p>

      {changes.length ? (
        <div data-centre-review className="sticky bottom-2 space-y-3 rounded-xl border-2 border-[#2FBF4A] bg-[#0b2a4f] p-4 shadow-lg [html[data-mobile-light]_&]:bg-white">
          <p className="text-sm font-bold text-white">Review before saving</p>
          <ul className="list-disc space-y-1 pl-5 text-sm text-white">
            {changes.map((m) => (
              <li key={m.name}>
                {m.label}: {off[m.name] ? "OFF" : "ON"}
                {off[m.name] && m.essential ? (
                  <label className="mt-1 flex min-h-11 items-center gap-2 text-xs font-semibold text-white">
                    <input
                      type="checkbox"
                      className="h-5 w-5"
                      checked={confirmed.includes(m.name)}
                      onChange={(e) => setConfirmed(e.target.checked ? [...confirmed, m.name] : confirmed.filter((n) => n !== m.name))}
                    />
                    I understand customers will not get “{m.label}” on WhatsApp until I switch it back on.
                  </label>
                ) : null}
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy || essentialOff.some((m) => !confirmed.includes(m.name))}
              className="min-h-11 rounded-lg bg-[#2FBF4A] px-4 text-sm font-bold text-[#071C38] disabled:opacity-50"
              onClick={() =>
                void run(async () => {
                  const r = await saveCentreSwitches(ownerKey, off, confirmed).catch((e: unknown) => {
                    if (e instanceof CentreError && e.needsConfirm.length) throw new Error("Please confirm each essential message first.");
                    throw e;
                  });
                  setConfirmed([]);
                  return r.changes.length ? `Saved: ${r.changes.join("; ")}` : "No change.";
                })
              }
            >
              Save {changes.length} change{changes.length === 1 ? "" : "s"}
            </button>
            <button type="button" disabled={busy} className="min-h-11 rounded-lg border border-white/25 px-4 text-sm font-semibold text-white" onClick={() => { setOff(overview.settings.off); setConfirmed([]); }}>
              Discard
            </button>
          </div>
        </div>
      ) : null}
      {note ? <Note text={note.text} tone={note.tone} /> : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

export function CentreHistory({ ownerKey, labels }: { ownerKey: string; labels: Record<string, string> }) {
  const today = new Date().toISOString().slice(0, 10);
  const [query, setQuery] = useState({ q: "", status: "all", from: new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10), to: today });
  const [rows, setRows] = useState<CentreHistoryRow[] | null>(null);
  const [confirmId, setConfirmId] = useState("");
  const [note, setNote] = useState<{ text: string; tone?: "info" | "error" } | null>(null);
  const [busy, setBusy] = useState(false);

  async function load(q = query) {
    setRows(null);
    try {
      setRows((await fetchCentreHistory(ownerKey, q)).rows);
    } catch (error) {
      setRows([]);
      setNote({ text: error instanceof Error ? error.message : "Could not load history.", tone: "error" });
    }
  }
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerKey]);

  return (
    <div className="space-y-3">
      <form
        className="grid grid-cols-2 gap-2 sm:grid-cols-5"
        onSubmit={(e) => {
          e.preventDefault();
          void load();
        }}
      >
        <label className="col-span-2 text-xs text-white/60">
          Search (name, last 4 digits, message)
          <input value={query.q} onChange={(e) => setQuery({ ...query, q: e.target.value })} className="mt-1 min-h-11 w-full rounded-lg border border-white/20 bg-[#071c38] px-3 text-base text-white" />
        </label>
        <label className="text-xs text-white/60">
          Status
          <select value={query.status} onChange={(e) => setQuery({ ...query, status: e.target.value })} className="mt-1 min-h-11 w-full rounded-lg border border-white/20 bg-[#071c38] px-2 text-base text-white">
            <option value="all">All</option>
            <option value="accepted">Accepted (no report yet)</option>
            <option value="delivered">Delivered or read</option>
            <option value="read">Read</option>
            <option value="failed">Failed</option>
          </select>
        </label>
        <label className="text-xs text-white/60">
          From
          <input type="date" value={query.from} onChange={(e) => setQuery({ ...query, from: e.target.value })} className="mt-1 min-h-11 w-full rounded-lg border border-white/20 bg-[#071c38] px-2 text-base text-white" />
        </label>
        <label className="text-xs text-white/60">
          To
          <input type="date" value={query.to} max={today} onChange={(e) => setQuery({ ...query, to: e.target.value })} className="mt-1 min-h-11 w-full rounded-lg border border-white/20 bg-[#071c38] px-2 text-base text-white" />
        </label>
        <div className="col-span-2 flex items-end sm:col-span-5">
          <button type="submit" className="min-h-11 rounded-lg bg-[#2FBF4A] px-4 text-sm font-bold text-[#071C38]">
            Search
          </button>
        </div>
      </form>
      {note ? <Note text={note.text} tone={note.tone} /> : null}
      {rows === null ? <p className="text-sm text-white/60">Loading…</p> : rows.length === 0 ? <p className="text-sm text-white/55">No WhatsApp messages match these filters.</p> : null}
      <ul className="space-y-2">
        {(rows ?? []).map((r) => (
          <li key={r.id} data-centre-history-row className="rounded-xl border border-white/15 p-3">
            <div className="flex flex-wrap items-center gap-2">
              <Pill {...STATUS_TONE[r.status]} />
              {r.test ? <Pill label="Test" bg="#E2E8F0" fg="#071C38" /> : null}
              {r.retryOf ? <Pill label="Manual resend" bg="#E2E8F0" fg="#071C38" /> : null}
              {r.header ? <Pill {...HEADER_TONE[r.header]} /> : null}
              <span className="text-xs text-white/55">{labels[r.name] ?? r.name}</span>
              <span className="ml-auto text-xs text-white/55">{when(r.at)}</span>
            </div>
            <p className="mt-1 text-sm font-semibold text-white">
              {r.test ? "Your phone" : r.first || "Customer"} {r.phone}
            </p>
            {r.header && r.header !== "picture" && r.headerNote ? (
              <p data-centre-fallback className="mt-1 break-words text-xs text-white/75">
                Reason for fallback: {r.headerNote}
              </p>
            ) : null}
            {typeof r.pictureMs === "number" && (r.header === "picture" || r.headerNote) ? (
              <p className="mt-1 text-xs text-white/75">
                {r.header === "picture" ? `Picture ready in ${seconds(r.pictureMs)}` : `Picture stopped after ${seconds(r.pictureMs)}`}
                {r.prepared ? " (prepared in advance)" : ""}
              </p>
            ) : null}
            {r.deliveredAt || r.readAt ? (
              <p className="mt-1 text-xs text-white/75">
                {r.deliveredAt ? `Delivered ${clock(r.deliveredAt)}` : ""}
                {r.deliveredAt && r.readAt ? " · " : ""}
                {r.readAt ? `Read ${clock(r.readAt)}` : ""}
              </p>
            ) : null}
            {r.error ? <p className="mt-2 break-words rounded-lg px-2 py-1 text-xs font-semibold" style={{ backgroundColor: "#FFD9D6", color: "#7A1410", WebkitTextFillColor: "#7A1410" }}>Reason: {r.error}</p> : null}
            {r.status === "failed" && !r.test && !r.retried ? (
              <button
                type="button"
                disabled={busy}
                className="mt-2 min-h-11 rounded-lg border border-white/25 px-3 text-xs font-semibold text-white disabled:opacity-50"
                onClick={() => {
                  if (confirmId !== r.id) return setConfirmId(r.id);
                  setConfirmId("");
                  setBusy(true);
                  retryCentreMessage(ownerKey, r.id)
                    .then((x) => setNote({ text: x.message }))
                    .catch((e: unknown) => setNote({ text: e instanceof Error ? e.message : "Could not resend.", tone: "error" }))
                    .finally(() => {
                      setBusy(false);
                      void load();
                    });
                }}
              >
                {confirmId === r.id ? "Tap again to resend once to this customer" : "Resend once"}
              </button>
            ) : r.retried ? (
              <p className="mt-1 text-xs text-white/55">Already resent once.</p>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Costs: actual (reported by WhatsApp) and estimated (your saved rates), never mixed
// ---------------------------------------------------------------------------

export function CentreCosts({ ownerKey, overview, labels, reload }: { ownerKey: string; overview: CentreOverview; labels: Record<string, string>; reload: () => Promise<void> }) {
  const [month, setMonth] = useState(new Date().toISOString().slice(0, 7));
  const [usage, setUsage] = useState<CentreUsage | null>(null);
  const [rates, setRates] = useState<CentreRates>(overview.settings.rates);
  const [note, setNote] = useState<{ text: string; tone?: "info" | "error" } | null>(null);
  useEffect(() => {
    setUsage(null);
    fetchCentreUsage(ownerKey, month).then(setUsage).catch((e: unknown) => setNote({ text: e instanceof Error ? e.message : "Could not load costs.", tone: "error" }));
  }, [ownerKey, month]);

  const totals = useMemo(() => {
    const t = { sent: 0, delivered: 0, read: 0, failed: 0 };
    for (const v of Object.values(usage?.perMessage ?? {})) {
      t.sent += v.sent;
      t.delivered += v.delivered;
      t.read += v.read;
      t.failed += v.failed;
    }
    return t;
  }, [usage]);
  const rateField = (key: "utility" | "marketing" | "service" | "freeServicePerMonth" | "providerMonthly", label: string, step: string) => (
    <label className="text-xs text-white/60">
      {label}
      <input
        inputMode="decimal"
        type="number"
        min="0"
        step={step}
        value={rates[key] ?? ""}
        onChange={(e) => setRates({ ...rates, [key]: e.target.value === "" ? null : Number(e.target.value) })}
        className="mt-1 min-h-11 w-full rounded-lg border border-white/20 bg-[#071c38] px-3 text-base text-white"
      />
    </label>
  );

  return (
    <div className="space-y-4">
      <label className="block text-xs text-white/60">
        Month
        <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} className="mt-1 min-h-11 rounded-lg border border-white/20 bg-[#071c38] px-3 text-base text-white" />
      </label>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {[
          ["Template messages sent", totals.sent],
          ["Delivered", totals.delivered],
          ["Read", totals.read],
          ["Failed", totals.failed],
        ].map(([label, n]) => (
          <div key={label as string} className="rounded-xl border border-white/15 p-3">
            <p className="text-xl font-bold text-white">{usage ? (n as number) : "…"}</p>
            <p className="text-xs text-white/60">{label as string}</p>
          </div>
        ))}
      </div>

      <div className="rounded-xl border border-white/15 p-4">
        <p className="text-sm font-bold text-white">Actual: reported by WhatsApp</p>
        <p className="text-xs text-white/60">From the pricing WhatsApp sends with each delivery report (every message we sent, assistant replies included). Counts only, no money: Meta’s invoice is the final figure.</p>
        {usage && Object.keys(usage.actual).length ? (
          <table className="mt-2 w-full text-left text-sm text-white">
            <thead className="text-xs text-white/60">
              <tr>
                <th className="py-1 font-semibold">Category</th>
                <th className="py-1 font-semibold">Charged</th>
                <th className="py-1 font-semibold">Free</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(usage.actual).map(([c, v]) => (
                <tr key={c} className="border-t border-white/10">
                  <td className="py-2 capitalize">{c}</td>
                  <td className="py-2">{v.billable}</td>
                  <td className="py-2">{v.free}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="mt-2 text-sm text-white/55">{usage ? "No delivery reports with pricing yet this month." : "Loading…"}</p>
        )}
        {usage ? (
          <p className="mt-2 text-xs text-white/70">
            Free service replies used: {usage.freeService.used}
            {usage.freeService.allowance !== null ? ` of ${usage.freeService.allowance}` : " (allowance not set below)"}
          </p>
        ) : null}
      </div>

      <div className="rounded-xl border border-white/15 p-4">
        <p className="text-sm font-bold text-white">Estimated: from your saved rates</p>
        {usage ? (
          <dl className="mt-2 grid grid-cols-[1fr_auto] gap-y-1 text-sm text-white">
            {Object.entries(usage.estimate.byCategory).map(([c, v]) => (
              <div key={c} className="contents">
                <dt className="capitalize text-white/70">Meta, {c}</dt>
                <dd>{v === null ? "Rate not set" : `£${v.toFixed(2)}`}</dd>
              </div>
            ))}
            <dt className="text-white/70">Provider (360dialog) monthly fee</dt>
            <dd>{money(usage.estimate.provider)}</dd>
            <dt className="font-bold">Estimated total</dt>
            <dd className="font-bold">{usage.estimate.total === null ? "Incomplete: set the missing rates" : money(usage.estimate.total)}</dd>
          </dl>
        ) : null}
        {usage?.estimate.missing.length ? <div className="mt-2"><Note tone="warn" text={`Missing: ${usage.estimate.missing.join(", ")}`} /></div> : null}
      </div>

      <form
        className="space-y-3 rounded-xl border border-white/15 p-4"
        onSubmit={(e) => {
          e.preventDefault();
          saveCentreRates(ownerKey, rates)
            .then((r) => setNote({ text: r.changes.length ? "Rates saved." : "No change." }))
            .then(() => reload())
            .then(() => fetchCentreUsage(ownerKey, month).then(setUsage))
            .catch((err: unknown) => setNote({ text: err instanceof Error ? err.message : "Could not save rates.", tone: "error" }));
        }}
      >
        <p className="text-sm font-bold text-white">Your rates (GBP)</p>
        <p className="text-xs text-white/60">Nothing is built in. Enter the figures from your WhatsApp invoice, Meta’s rate card or 360dialog, and say where they came from.</p>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
          {rateField("utility", "Utility, per message", "0.0001")}
          {rateField("marketing", "Marketing, per message", "0.0001")}
          {rateField("service", "Service, per message", "0.0001")}
          {rateField("freeServicePerMonth", "Free service messages a month", "1")}
          {rateField("providerMonthly", "Provider monthly fee", "0.01")}
        </div>
        <div className="grid gap-2 sm:grid-cols-[1fr_auto]">
          <label className="text-xs text-white/60">
            Source
            <input value={rates.source} onChange={(e) => setRates({ ...rates, source: e.target.value })} className="mt-1 min-h-11 w-full rounded-lg border border-white/20 bg-[#071c38] px-3 text-base text-white" />
          </label>
          <label className="text-xs text-white/60">
            Checked on
            <input type="date" value={rates.checkedAt ?? ""} onChange={(e) => setRates({ ...rates, checkedAt: e.target.value || null })} className="mt-1 min-h-11 w-full rounded-lg border border-white/20 bg-[#071c38] px-3 text-base text-white" />
          </label>
        </div>
        <button type="submit" className="min-h-11 rounded-lg bg-[#2FBF4A] px-4 text-sm font-bold text-[#071C38]">
          Save rates
        </button>
      </form>
      {usage ? (
        <div className="rounded-xl border border-white/15 p-4">
          <p className="text-sm font-bold text-white">By message</p>
          <ul className="mt-2 divide-y divide-white/10 text-sm text-white">
            {Object.entries(usage.perMessage).map(([name, v]) => (
              <li key={name} className="flex flex-wrap gap-x-3 py-2">
                <span className="flex-1">{labels[name] ?? name}</span>
                <span className="text-white/70">
                  {v.sent} sent · {v.delivered} delivered · {v.read} read · {v.failed} failed
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {note ? <Note text={note.text} tone={note.tone} /> : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Safety: emergency stop and the audit history
// ---------------------------------------------------------------------------

export function CentreSafety({ ownerKey, overview, reload }: { ownerKey: string; overview: CentreOverview; reload: () => Promise<void> }) {
  const stop = overview.settings.emergencyStop;
  const [word, setWord] = useState("");
  const [reason, setReason] = useState("");
  const [note, setNote] = useState<{ text: string; tone?: "info" | "error" } | null>(null);
  const [busy, setBusy] = useState(false);

  async function apply(on: boolean) {
    setBusy(true);
    try {
      const r = await setCentreEmergencyStop(ownerKey, on, word, reason);
      setNote({ text: [r.changes[0] ?? "No change.", r.warning].filter(Boolean).join(" ") });
      setWord("");
      await reload();
    } catch (error) {
      setNote({ text: error instanceof Error ? error.message : "Could not change the emergency stop.", tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <div data-centre-emergency className="space-y-3 rounded-xl border p-4" style={{ borderColor: stop.on ? "#F87171" : "rgba(255,255,255,0.15)" }}>
        <p className="text-base font-bold text-white">Emergency stop {stop.on ? "is ON" : ""}</p>
        {stop.on ? <p className="text-sm text-white/80">Since {when(stop.at ?? "")}{stop.reason ? `: ${stop.reason}` : ""}</p> : null}
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <Pill label="STOPS" bg="#FFD9D6" fg="#7A1410" />
            <ul className="mt-2 list-disc pl-5 text-sm text-white">
              {EMERGENCY_STOP_STOPS.map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ul>
          </div>
          <div>
            <Pill label="KEEPS WORKING" bg="#2FBF4A" fg="#071C38" />
            <ul className="mt-2 list-disc pl-5 text-sm text-white">
              {EMERGENCY_STOP_KEEPS.map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ul>
          </div>
        </div>
        <p className="text-xs text-white/60">Messages that would have gone while stopped are not sent later. Your switches are kept and apply again when the stop is lifted.</p>
        <p className="text-xs text-white/60">The stop takes effect everywhere at once. If its stores can’t be read for a moment, booking and driver messages still go and every other automatic message waits.</p>
        {stop.on ? (
          <button type="button" disabled={busy} onClick={() => void apply(false)} className="min-h-11 rounded-lg bg-[#2FBF4A] px-4 text-sm font-bold text-[#071C38] disabled:opacity-50">
            Lift the emergency stop
          </button>
        ) : (
          <div className="grid gap-2 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
            <label className="text-xs text-white/60">
              Reason (optional)
              <input value={reason} onChange={(e) => setReason(e.target.value)} className="mt-1 min-h-11 w-full rounded-lg border border-white/20 bg-[#071c38] px-3 text-base text-white" />
            </label>
            <label className="text-xs text-white/60">
              Type {EMERGENCY_STOP_CONFIRM_WORD} to confirm
              <input value={word} autoCapitalize="characters" onChange={(e) => setWord(e.target.value)} className="mt-1 min-h-11 w-full rounded-lg border border-white/20 bg-[#071c38] px-3 text-base text-white" />
            </label>
            <button
              type="button"
              disabled={busy || word.trim().toUpperCase() !== EMERGENCY_STOP_CONFIRM_WORD}
              onClick={() => void apply(true)}
              className="min-h-11 rounded-lg px-4 text-sm font-bold disabled:opacity-50"
              style={{ backgroundColor: "#B91C1C", color: "#FFFFFF", WebkitTextFillColor: "#FFFFFF" }}
            >
              Stop all automatic messages
            </button>
          </div>
        )}
      </div>
      {note ? <Note text={note.text} tone={note.tone} /> : null}
      <div className="rounded-xl border border-white/15 p-4">
        <p className="text-sm font-bold text-white">Settings changes</p>
        {overview.audit.length ? (
          <ul className="mt-2 space-y-1 text-sm text-white">
            {overview.audit.map((a, i) => (
              <li key={`${a.at}-${i}`} className="break-words">
                <span className="text-xs text-white/55">{when(a.at)}</span> {a.change}
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-2 text-sm text-white/55">No changes yet.</p>
        )}
      </div>
    </div>
  );
}
