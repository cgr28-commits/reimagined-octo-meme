"use client";

/**
 * Owner Dashboard → More → Email Centre (email foundations, 6 Dec 2026).
 * Every customer email sent through the central sender: search and filter by customer,
 * booking reference, email type, date and delivery status; open one to see its history,
 * a safe preview of the email and the booking it belongs to; retry safely.
 * "Delivered" is shown only with delivery evidence from the email service.
 */
import { useCallback, useEffect, useState } from "react";
import { fetchEmailCentre, fetchEmailCentreDetail, retryEmailCentre, type EmailCentreQuery } from "@/lib/email-centre-api";
import { EMAIL_STATUS_LABELS, type EmailRecord, type EmailStatus, type EmailSummary } from "../../shared/email-ledger";
import { formatUkInstant } from "../../shared/uk-time";

const field =
  "box-border mt-1 block min-h-11 w-full min-w-0 max-w-full rounded-xl border border-white/15 bg-navy/60 px-3 py-2.5 text-base text-white outline-none focus:border-emerald [color-scheme:dark]";
const primary = "min-h-11 w-full min-w-0 rounded-xl bg-emerald px-4 py-2.5 text-sm font-bold text-navy disabled:opacity-60 sm:w-auto";
const secondary = "min-h-11 w-full min-w-0 rounded-xl border border-white/20 px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-60 sm:w-auto";
const card = "w-full min-w-0 max-w-full rounded-2xl border border-white/10 bg-white/[0.03] p-4";
const title = "text-xs font-semibold uppercase tracking-wider text-white/50";

// Solid chips with inline colours so the owner theme cannot wash them out.
const TONE: Record<EmailStatus, { bg: string; fg: string }> = {
  queued: { bg: "#E2E8F0", fg: "#071C38" },
  sending: { bg: "#E2E8F0", fg: "#071C38" },
  uncertain: { bg: "#B45309", fg: "#FFFFFF" },
  accepted: { bg: "#1D4ED8", fg: "#FFFFFF" },
  delivery_delayed: { bg: "#B45309", fg: "#FFFFFF" },
  delivered: { bg: "#2FBF4A", fg: "#071C38" },
  bounced: { bg: "#C2410C", fg: "#FFFFFF" },
  complained: { bg: "#B91C1C", fg: "#FFFFFF" },
  failed: { bg: "#B91C1C", fg: "#FFFFFF" },
  needs_review: { bg: "#B91C1C", fg: "#FFFFFF" },
  skipped: { bg: "#E2E8F0", fg: "#334155" },
};

function londonDay(offsetDays = 0): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + offsetDays * 86400_000));
}

function typeLabel(type: string): string {
  return type.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

/** Held because the Resend allowance is used up: waiting, not failed. */
function HeldNote({ heldFor, nextAttemptAt }: { heldFor: "daily_quota" | "monthly_quota"; nextAttemptAt?: string }) {
  const when = nextAttemptAt ? formatUkInstant(nextAttemptAt, { withZoneLabel: false }) : "";
  const text =
    heldFor === "daily_quota"
      ? `Held: today's Resend allowance is used up. Sends automatically${when ? ` at ${when}` : " after midnight"}.`
      : `Held: this month's Resend allowance is used up. Checked again${when ? ` at ${when}` : " every 6 hours"}.`;
  return (
    <p className="mt-2 break-words rounded-xl px-3 py-2 text-sm font-semibold" style={{ backgroundColor: "#FFF4DB", color: "#7A4D00", WebkitTextFillColor: "#7A4D00" }}>
      {text}
    </p>
  );
}

function Chip({ status }: { status: EmailStatus }) {
  const t = TONE[status];
  return (
    <span className="rounded-full px-2.5 py-1 text-xs font-semibold" style={{ backgroundColor: t.bg, color: t.fg, WebkitTextFillColor: t.fg }}>
      {EMAIL_STATUS_LABELS[status]}
    </span>
  );
}

export default function OwnerEmailCentrePanel({ ownerKey }: { ownerKey: string }) {
  const [query, setQuery] = useState<EmailCentreQuery>({ from: londonDay(-6), to: londonDay(0), status: "" });
  const [items, setItems] = useState<EmailSummary[]>([]);
  const [types, setTypes] = useState<string[]>([]);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await fetchEmailCentre(ownerKey, query);
      setItems(data.items);
      setTypes(data.types);
      setCounts(data.counts);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load the Email Centre.");
    } finally {
      setLoading(false);
    }
  }, [ownerKey, query]);

  useEffect(() => {
    void load();
  }, [load]);

  if (selected) return <EmailDetail ownerKey={ownerKey} id={selected} onBack={() => { setSelected(null); void load(); }} />;

  const attention = (counts.failed ?? 0) + (counts.bounced ?? 0) + (counts.complained ?? 0) + (counts.needs_review ?? 0) + (counts.uncertain ?? 0) + (counts.queued ?? 0);
  const set = (patch: Partial<EmailCentreQuery>) => setQuery((q) => ({ ...q, ...patch }));

  return (
    <div className="w-full min-w-0 max-w-full space-y-4" id="owner-tool-panel-email-centre">
      <p className="text-sm text-white/70">
        Customer emails sent through the Email Centre, with what the email service reported. <strong className="text-white">Delivered</strong> is shown only when the receiving mail server confirmed it.
      </p>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
        {[
          ["Emails", items.length],
          ["Delivered", counts.delivered ?? 0],
          ["Accepted", (counts.accepted ?? 0) + (counts.delivery_delayed ?? 0)],
          ["Needs attention", attention],
          ["Bounced", counts.bounced ?? 0],
        ].map(([label, n]) => (
          <div key={label as string} className={card}>
            <p className="text-xl font-bold text-white">{n as number}</p>
            <p className="text-xs text-white/60">{label as string}</p>
          </div>
        ))}
      </div>

      <div className={`${card} grid gap-2 sm:grid-cols-6`}>
        <label className="text-xs text-white/60 sm:col-span-2">
          Customer, email or subject
          <input className={field} value={query.q ?? ""} onChange={(e) => set({ q: e.target.value })} placeholder="Name or email" />
        </label>
        <label className="text-xs text-white/60">
          Booking reference
          <input className={field} value={query.ref ?? ""} onChange={(e) => set({ ref: e.target.value })} placeholder="MAT-…" />
        </label>
        <label className="text-xs text-white/60">
          Email type
          <select className={field} value={query.type ?? ""} onChange={(e) => set({ type: e.target.value })}>
            <option value="">All types</option>
            {types.map((t) => (
              <option key={t} value={t}>
                {typeLabel(t)}
              </option>
            ))}
          </select>
        </label>
        <label className="text-xs text-white/60">
          Status
          <select className={field} value={query.status ?? ""} onChange={(e) => set({ status: e.target.value as EmailCentreQuery["status"] })}>
            <option value="">All statuses</option>
            <option value="attention">Needs attention</option>
            {(Object.keys(EMAIL_STATUS_LABELS) as EmailStatus[]).map((s) => (
              <option key={s} value={s}>
                {EMAIL_STATUS_LABELS[s]}
              </option>
            ))}
          </select>
        </label>
        <label className="flex min-h-11 items-end gap-2 pb-2 text-sm text-white/80">
          <input type="checkbox" className="h-5 w-5" checked={query.tests === true} onChange={(e) => set({ tests: e.target.checked })} />
          Show tests
        </label>
        <label className="text-xs text-white/60">
          From
          <input type="date" className={field} value={query.from ?? ""} onChange={(e) => set({ from: e.target.value })} />
        </label>
        <label className="text-xs text-white/60">
          To
          <input type="date" className={field} value={query.to ?? ""} onChange={(e) => set({ to: e.target.value })} />
        </label>
        <div className="flex items-end sm:col-span-4">
          <button type="button" className={secondary} onClick={() => void load()} disabled={loading}>
            {loading ? "Loading…" : "Refresh"}
          </button>
        </div>
      </div>

      {error ? <p role="alert" className="rounded-xl px-3 py-2 text-sm font-semibold" style={{ backgroundColor: "#B91C1C", color: "#FFFFFF", WebkitTextFillColor: "#FFFFFF" }}>{error}</p> : null}
      {!loading && !error && items.length === 0 ? <p className="text-sm text-white/55">No emails match these filters.</p> : null}

      <ul className="space-y-2">
        {items.map((it) => (
          <li key={it.id}>
            <button type="button" onClick={() => setSelected(it.id)} className={`${card} block text-left hover:border-white/25`}>
              <div className="flex flex-wrap items-center gap-2">
                <Chip status={it.status} />
                {it.isTest ? <span className="rounded-full bg-white/10 px-2.5 py-1 text-xs text-white/70">Test</span> : null}
                <span className="text-xs text-white/55">{typeLabel(it.type)}</span>
              </div>
              <p className="mt-2 break-words text-sm font-bold text-white">{it.subject}</p>
              <p className="mt-1 break-words text-xs text-white/60">
                {it.toName ? `${it.toName} · ` : ""}
                {it.to}
                {it.ref ? ` · ${it.ref}` : ""} · {formatUkInstant(it.createdAt, { withZoneLabel: false })}
                {it.attempts > 1 ? ` · ${it.attempts} tries` : ""}
              </p>
              {it.heldFor ? <HeldNote heldFor={it.heldFor} nextAttemptAt={it.nextAttemptAt} /> : null}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function EmailDetail({ ownerKey, id, onBack }: { ownerKey: string; id: string; onBack: () => void }) {
  const [data, setData] = useState<{ record: EmailRecord; html: string | null; booking: Record<string, unknown> | null; retry: { allowed: boolean; reason: string } } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await fetchEmailCentreDetail(ownerKey, id));
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "Could not load this email.");
    }
  }, [ownerKey, id]);

  useEffect(() => {
    void load();
  }, [load]);

  const retry = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const r = await retryEmailCentre(ownerKey, id);
      setMessage(r.status ? `Now: ${EMAIL_STATUS_LABELS[r.status]}.` : "Done.");
      await load();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "Retry refused.");
    } finally {
      setBusy(false);
    }
  };

  if (!data) {
    return (
      <div className="space-y-3">
        <button type="button" onClick={onBack} className={secondary}>
          ← Email Centre
        </button>
        <p className="text-sm text-white/60">{message ?? "Loading…"}</p>
      </div>
    );
  }
  const r = data.record;
  return (
    <div className="w-full min-w-0 max-w-full space-y-4">
      <button type="button" onClick={onBack} className={secondary}>
        ← Email Centre
      </button>
      {message ? <p role="status" className="rounded-xl border border-white/15 px-3 py-2 text-sm text-white">{message}</p> : null}
      <div className={card}>
        <div className="flex flex-wrap items-center gap-2">
          <Chip status={r.status} />
          <span className="text-xs text-white/55">{typeLabel(r.type)}</span>
          {r.isTest ? <span className="rounded-full bg-white/10 px-2.5 py-1 text-xs text-white/70">Test</span> : null}
        </div>
        <p className="mt-2 break-words text-base font-bold text-white">{r.subject}</p>
        <p className="mt-1 break-words text-sm text-white/75">
          To {r.toName ? `${r.toName} <${r.to}>` : r.to}
          {r.ref ? ` · ${r.ref}` : ""}
        </p>
        {r.heldFor ? (
          <HeldNote heldFor={r.heldFor} nextAttemptAt={r.nextAttemptAt} />
        ) : r.lastError ? (
          <p className="mt-2 break-words rounded-xl px-3 py-2 text-sm font-semibold" style={{ backgroundColor: "#B91C1C", color: "#FFFFFF", WebkitTextFillColor: "#FFFFFF" }}>{r.lastError}</p>
        ) : null}
        <p className="mt-2 text-xs text-white/55">{data.retry.reason}</p>
        {data.retry.allowed ? (
          <button type="button" className={`${primary} mt-2`} disabled={busy} onClick={() => void retry()}>
            {busy ? "Retrying…" : "Retry safely"}
          </button>
        ) : null}
      </div>

      {data.booking ? (
        <div className={card}>
          <p className={title}>Booking</p>
          <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
            {Object.entries(data.booking)
              .filter(([, v]) => v !== undefined && v !== null && v !== "" && typeof v !== "object")
              .slice(0, 14)
              .map(([k, v]) => (
                <div key={k} className="contents">
                  <dt className="text-white/55">{typeLabel(k.replace(/([A-Z])/g, " $1").toLowerCase())}</dt>
                  <dd className="break-words text-white">{String(v)}</dd>
                </div>
              ))}
          </dl>
        </div>
      ) : null}

      <div className={card}>
        <p className={title}>History</p>
        <ol className="mt-2 space-y-1 text-xs text-white/70">
          {r.history.map((h, i) => (
            <li key={i}>
              {formatUkInstant(h.at, { withZoneLabel: false })} · {h.from === "new" ? "Created" : EMAIL_STATUS_LABELS[h.from]} → {EMAIL_STATUS_LABELS[h.to]} ({h.source})
              {h.note ? ` · ${h.note}` : ""}
            </li>
          ))}
        </ol>
      </div>

      {data.html ? (
        <div className={card}>
          <p className={title}>Email as sent</p>
          {/* Sandboxed: no scripts, no forms, links cannot navigate the dashboard. */}
          <iframe title="Email preview" sandbox="" srcDoc={data.html} className="mt-2 h-[720px] w-full rounded-xl border border-white/10 bg-white" />
        </div>
      ) : null}
    </div>
  );
}
