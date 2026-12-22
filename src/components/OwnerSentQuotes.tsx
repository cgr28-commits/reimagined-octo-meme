"use client";

/**
 * Quotes the owner has already sent: change the date, time, fare or validity on the same customer link, or
 * cancel it. Customers can't change an agreed date or time themselves (owner brief, 21 Dec 2026).
 */
import { useCallback, useEffect, useState } from "react";
import { ownerSentQuotes, type OwnerQuoteChange, type OwnerSentQuote } from "@/lib/quick-quote-api";
import { formatQuickQuoteAmount, type QuickQuoteValidityMode } from "../../shared/quick-quote";
import { formatUkDateTime, formatUkInstant } from "../../shared/uk-time";

const field = "min-h-12 w-full min-w-0 rounded-xl border border-white/20 bg-navy px-3 text-base text-white [color-scheme:dark]";
const primary = "min-h-12 w-full rounded-xl bg-emerald px-4 text-sm font-bold text-navy disabled:opacity-60 sm:w-auto";
const secondary = "min-h-12 w-full rounded-xl border border-white/25 px-4 text-sm font-semibold text-white disabled:opacity-60 sm:w-auto";

const STATUS: Record<string, string> = { open: "Waiting for customer", checkout_created: "Payment page opened", paid: "Paid", expired: "Run out", cancelled: "Cancelled" };
const when = (date?: string, time?: string) => (date && time ? formatUkDateTime(date, time, { withZoneLabel: false }) : "Customer to choose");

export default function OwnerSentQuotes({ ownerKey, refreshKey }: { ownerKey: string; refreshKey?: string }) {
  const [quotes, setQuotes] = useState<OwnerSentQuote[] | null>(null);
  const [error, setError] = useState("");
  const [link, setLink] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setQuotes((await ownerSentQuotes.recent(ownerKey)).quotes);
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t load your quotes.");
    }
  }, [ownerKey]);
  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  async function find(event: React.FormEvent) {
    event.preventDefault();
    const id = /[?&]id=([^&#\s]+)/.exec(link)?.[1] ?? link.trim();
    if (!id) return;
    try {
      const found = (await ownerSentQuotes.find(ownerKey, decodeURIComponent(id))).quotes[0]!;
      setQuotes((current) => [found, ...(current ?? []).filter((q) => q.id !== found.id)]);
      setOpenId(found.id);
      setLink("");
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "No quote found for that link.");
    }
  }

  return (
    <section className="min-w-0 space-y-4 rounded-2xl border border-white/10 bg-navy-dark/60 p-4" data-owner-sent-quotes>
      <div>
        <h2 className="text-lg font-bold text-white">Quotes you’ve sent</h2>
        <p className="mt-1 text-sm text-white/75">Customers can’t change an agreed date or time. Amend it here and their same link updates.</p>
      </div>
      <form onSubmit={(e) => void find(e)} className="flex flex-col gap-2 sm:flex-row">
        <input value={link} onChange={(e) => setLink(e.target.value)} aria-label="Quote link" placeholder="Paste any quote link to find it" className={field} />
        <button type="submit" className={secondary}>Find</button>
      </form>
      {error ? <p role="alert" className="rounded-xl px-4 py-3 text-sm font-semibold" style={{ background: "#FEF3F2", color: "#7A271A" }}>{error}</p> : null}
      {quotes === null && !error ? <p className="text-sm text-white/75">Loading…</p> : null}
      {quotes?.length === 0 ? <p className="text-sm text-white/75">Quotes you create will be listed here.</p> : null}
      <ul className="space-y-3">
        {quotes?.map((q) => (
          <li key={q.id} className="rounded-xl border border-white/15 bg-white/[0.04]">
            <button type="button" aria-expanded={openId === q.id} onClick={() => setOpenId(openId === q.id ? null : q.id)} className="block w-full p-4 text-left">
              <span className="flex items-baseline justify-between gap-3">
                <span className="text-sm font-semibold text-emerald">{q.expired && q.status !== "paid" && q.status !== "cancelled" ? STATUS.expired : STATUS[q.status]}</span>
                <span className="text-base font-bold text-white">{q.quotedAmountLabel}</span>
              </span>
              <span className="mt-1 block text-base font-semibold text-white">{when(q.journey.outboundDate, q.journey.outboundTime)}</span>
              {q.journey.returnJourney ? <span className="block text-sm text-white/85">Return: {when(q.journey.returnDate, q.journey.returnTime)}</span> : null}
              <span className="mt-1 block break-words text-sm text-white/75">{q.journey.pickupAddress} to {q.journey.dropoffAddress}</span>
            </button>
            {openId === q.id ? (
              <QuoteEditor
                key={`${q.id}-${q.ownerAmendments.length}`}
                ownerKey={ownerKey}
                quote={q}
                onSaved={(saved) => setQuotes((current) => current?.map((x) => (x.id === saved.id ? saved : x)) ?? null)}
              />
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

function QuoteEditor({ ownerKey, quote, onSaved }: { ownerKey: string; quote: OwnerSentQuote; onSaved: (q: OwnerSentQuote) => void }) {
  const j = quote.journey;
  const [schedule, setSchedule] = useState({ outboundDate: j.outboundDate ?? "", outboundTime: j.outboundTime ?? "", returnDate: j.returnDate ?? "", returnTime: j.returnTime ?? "" });
  const [validity, setValidity] = useState<QuickQuoteValidityMode | "same">(quote.expired ? "24h" : "same");
  const [fares, setFares] = useState<{ currentAmount: number; recalculatedAmount: number } | null>(null);
  const [fareMode, setFareMode] = useState<"recalculate" | "keep" | "custom">("recalculate");
  const [custom, setCustom] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const editable = quote.status !== "paid";

  const change = (): OwnerQuoteChange => ({
    id: quote.id,
    outboundDate: schedule.outboundDate,
    outboundTime: schedule.outboundTime,
    ...(j.returnJourney ? { returnDate: schedule.returnDate, returnTime: schedule.returnTime } : {}),
  });
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : "That didn’t go through.");
    } finally {
      setBusy(false);
    }
  }
  const set = (key: keyof typeof schedule, value: string) => {
    setSchedule((s) => ({ ...s, [key]: value }));
    setFares(null);
  };
  const input = (key: keyof typeof schedule, label: string, type: "date" | "time") => (
    <label className="block min-w-0 text-sm text-white/80">
      {label}
      <input type={type} className={`${field} mt-1`} value={schedule[key]} onChange={(e) => set(key, e.target.value)} />
    </label>
  );
  const option = (mode: typeof fareMode, text: string, amount?: number) => (
    <label className={`flex min-h-12 cursor-pointer items-center gap-3 rounded-xl border px-4 ${fareMode === mode ? "border-emerald bg-emerald/10" : "border-white/20"}`}>
      <input type="radio" name={`quote-fare-${quote.id}`} checked={fareMode === mode} onChange={() => setFareMode(mode)} className="h-5 w-5 accent-emerald" />
      <span className="flex-1 text-sm font-semibold text-white">{text}</span>
      {amount !== undefined ? <span className="text-sm font-bold text-white">{formatQuickQuoteAmount(amount)}</span> : null}
    </label>
  );

  return (
    <div className="space-y-4 border-t border-white/10 p-4">
      {quote.status !== "cancelled" && !quote.expired && editable ? (
        <div className="space-y-2">
          <p className="text-sm text-white/75">{quote.expiresAt ? `Held until ${formatUkInstant(quote.expiresAt)}` : "No time limit"}</p>
          <button
            type="button"
            className={secondary}
            onClick={() => void navigator.clipboard.writeText(quote.whatsappReply).then(() => setCopied(true), () => setError("Couldn’t copy on this device."))}
          >
            {copied ? "Copied. Paste it in WhatsApp" : "Copy WhatsApp message"}
          </button>
        </div>
      ) : null}
      {editable ? (
        <>
          <div className="grid grid-cols-2 gap-3">
            {input("outboundDate", "Pickup date", "date")}
            {input("outboundTime", "Pickup time", "time")}
            {j.returnJourney ? input("returnDate", "Return date", "date") : null}
            {j.returnJourney ? input("returnTime", "Return time", "time") : null}
          </div>
          <label className="block text-sm text-white/80">
            How long it lasts
            <select className={`${field} mt-1`} value={validity} onChange={(e) => setValidity(e.target.value as typeof validity)}>
              {quote.expired ? null : <option value="same">Same as now</option>}
              <option value="2h">2 hours from now</option>
              <option value="24h">24 hours from now</option>
              <option value="7d">7 days from now</option>
              <option value="30d">30 days from now</option>
              <option value="none">No time limit</option>
            </select>
          </label>
          {fares ? (
            <div className="space-y-2">
              {option("recalculate", "Recalculated fare", fares.recalculatedAmount)}
              {option("keep", "Keep the quoted fare", fares.currentAmount)}
              {option("custom", "Set my own fare")}
              {fareMode === "custom" ? (
                <label className="block text-sm text-white/80">
                  Total the customer pays (£)
                  <input inputMode="decimal" className={`${field} mt-1`} value={custom} onChange={(e) => setCustom(e.target.value.replace(/[^\d.]/g, ""))} />
                </label>
              ) : null}
              <button
                type="button"
                disabled={busy || (fareMode === "custom" && !(Number(custom) > 0))}
                className={primary}
                onClick={() =>
                  void run(async () => {
                    const result = await ownerSentQuotes.save(ownerKey, {
                      ...change(),
                      fareMode,
                      ...(fareMode === "custom" ? { amount: Number(custom) } : {}),
                      ...(fareMode === "recalculate" ? { seenAmount: fares.recalculatedAmount } : {}),
                      ...(validity === "same" ? {} : { validityMode: validity }),
                    });
                    onSaved(result.quote);
                  })
                }
              >
                {busy ? "Saving…" : "Save and update the customer’s link"}
              </button>
              <p className="text-sm text-white/75">The customer isn’t messaged automatically. Copy the WhatsApp message afterwards.</p>
            </div>
          ) : (
            <button
              type="button"
              disabled={busy}
              className={primary}
              onClick={() =>
                void run(async () => {
                  setFares((await ownerSentQuotes.preview(ownerKey, change())).preview);
                  setFareMode("recalculate");
                })
              }
            >
              {busy ? "Checking…" : "Check the fare"}
            </button>
          )}
          {quote.status !== "cancelled" ? (
            confirmCancel ? (
              <div className="flex flex-col gap-2 sm:flex-row">
                <button type="button" disabled={busy} className="min-h-12 w-full rounded-xl px-4 text-sm font-bold sm:w-auto" style={{ background: "#B42318", color: "#FFFFFF" }} onClick={() => void run(async () => onSaved((await ownerSentQuotes.save(ownerKey, { id: quote.id, cancel: true })).quote))}>
                  Yes, cancel this quote
                </button>
                <button type="button" className={secondary} onClick={() => setConfirmCancel(false)}>Keep it</button>
              </div>
            ) : (
              <button type="button" className="min-h-11 text-sm font-semibold text-white underline underline-offset-4" onClick={() => setConfirmCancel(true)}>Cancel this quote</button>
            )
          ) : null}
        </>
      ) : (
        <p className="text-sm text-white/75">Paid{quote.paidAt ? ` ${formatUkInstant(quote.paidAt)}` : ""}. Change the booking itself instead.</p>
      )}
      {error ? <p role="alert" className="rounded-xl px-4 py-3 text-sm font-semibold" style={{ background: "#FEF3F2", color: "#7A271A" }}>{error}</p> : null}
      {quote.ownerAmendments.length ? (
        <details className="text-sm text-white/80">
          <summary className="min-h-11 cursor-pointer py-2.5 font-semibold">Changes ({quote.ownerAmendments.length})</summary>
          <ul className="space-y-2">
            {quote.ownerAmendments.map((a) => (
              <li key={a.at}>
                {formatUkInstant(a.at)}: {a.action === "cancelled" ? "cancelled" : `${when(a.before?.outboundDate, a.before?.outboundTime)}, ${formatQuickQuoteAmount(a.before?.quotedAmount ?? 0)} → ${when(a.after?.outboundDate, a.after?.outboundTime)}, ${formatQuickQuoteAmount(a.after?.quotedAmount ?? 0)}`}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}
