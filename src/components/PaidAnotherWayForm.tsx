"use client";

/**
 * Records money the owner has already paid a customer outside Stripe, after Stripe failed the refund.
 * It sends no money. Used on the ordinary booking card and on an unsuccessful pickup.
 * Colours are set here because the phone dashboard recolours the classic panel.
 */
import { useRef, useState, type CSSProperties } from "react";
import { recordPaidAnotherWay, type PaidAnotherWayResponse } from "@/lib/refund-api";
import { londonYmd } from "../../shared/personal-quote";
import { PAID_ANOTHER_WAY_LABELS, PAID_ANOTHER_WAY_METHODS, type PaidAnotherWayMethod } from "../../shared/paid-another-way";

const navy: CSSProperties = { color: "#071C38", WebkitTextFillColor: "#071C38" };
const input: CSSProperties = { ...navy, width: "100%", minHeight: 48, border: "1px solid #C5D0DD", borderRadius: 12, padding: "0 12px", fontSize: 16, fontWeight: 500, background: "#FFFFFF", colorScheme: "light" };
const label: CSSProperties = { ...navy, display: "grid", gap: 6, fontSize: 14, fontWeight: 700 };
const button = (primary: boolean, off = false): CSSProperties => ({ minHeight: 48, width: "100%", borderRadius: 12, fontSize: 15, fontWeight: 800, opacity: off ? 0.5 : 1, ...(primary ? { background: "#071C38", color: "#FFFFFF", WebkitTextFillColor: "#FFFFFF", border: 0 } : { ...navy, background: "#FFFFFF", border: "1px solid #C5D0DD" }) });
const pounds = (n: number) => `£${n.toFixed(2)}`;

export default function PaidAnotherWayForm({ ownerKey, paymentReference, failedRefundId, owedGbp, recordedBy = "", onRecorded }: {
  ownerKey: string;
  paymentReference: string;
  failedRefundId: string;
  owedGbp: number;
  recordedBy?: string;
  onRecorded: (result: PaidAnotherWayResponse) => void | Promise<void>;
}) {
  const today = londonYmd();
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState(owedGbp.toFixed(2));
  const [paidOn, setPaidOn] = useState(today);
  const [method, setMethod] = useState<PaidAnotherWayMethod>("bank_transfer");
  const [reference, setReference] = useState("");
  const [name, setName] = useState(recordedBy);
  const [confirmed, setConfirmed] = useState(false);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // One key per form, so a second tap or a retry after a lost reply can't record it twice.
  const formKey = useRef(`paw-${crypto.randomUUID()}`);
  const value = /^\d{1,5}(\.\d{1,2})?$/.test(amount.trim()) ? Number(amount) : Number.NaN;
  const ready = value > 0 && value <= owedGbp + 0.001 && Boolean(paidOn) && name.trim().length >= 2 && confirmed && Boolean(key.trim()) && (method !== "other" || reference.trim().length >= 3);

  if (!open) return <button type="button" style={{ ...button(false), marginTop: 8 }} onClick={() => setOpen(true)} data-paid-another-way-open>I paid this another way</button>;
  return (
    <div style={{ display: "grid", gap: 12, marginTop: 10, padding: 14, borderRadius: 14, background: "#FFFFFF", border: "1px solid #C5D0DD", ...navy }} data-paid-another-way>
      <p style={{ margin: 0, fontSize: 16, fontWeight: 800 }}>Record a refund you&apos;ve already paid</p>
      <p style={{ margin: 0, fontSize: 14, lineHeight: 1.5 }}>This keeps a record only. It doesn&apos;t send any money, and the customer isn&apos;t told. The failed refund stays on record.</p>
      <label style={label}>Amount paid (£)<input style={input} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} /></label>
      <p style={{ margin: "-6px 0 0", fontSize: 13, fontWeight: 500 }}>{value > owedGbp + 0.001 ? `The most you can record is ${pounds(owedGbp)}.` : `${pounds(owedGbp)} of the failed refund is left to record.`}</p>
      <label style={label}>Date paid<input style={input} type="date" max={today} value={paidOn} onChange={(e) => setPaidOn(e.target.value)} /></label>
      <label style={label}>How you paid
        <select style={input} value={method} onChange={(e) => setMethod(e.target.value as PaidAnotherWayMethod)}>
          {PAID_ANOTHER_WAY_METHODS.map((m) => <option key={m} value={m}>{PAID_ANOTHER_WAY_LABELS[m]}</option>)}
        </select>
      </label>
      <label style={label}>{method === "other" ? "Say how" : "Reference (optional)"}<input style={input} value={reference} maxLength={120} onChange={(e) => setReference(e.target.value)} placeholder="No account or card numbers" /></label>
      <label style={label}>Your name<input style={input} value={name} maxLength={80} onChange={(e) => setName(e.target.value)} /></label>
      <label style={{ ...navy, display: "flex", gap: 10, alignItems: "flex-start", fontSize: 14, fontWeight: 600, minHeight: 44 }}>
        <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} style={{ width: 22, height: 22, accentColor: "#17803A", flexShrink: 0 }} />
        {`I have already paid the customer ${value > 0 ? pounds(value) : "this amount"}`}
      </label>
      <label style={label}>Re-enter your owner key<input style={input} type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} /></label>
      {error ? <p role="alert" style={{ margin: 0, fontSize: 14, fontWeight: 700, color: "#A11B12", WebkitTextFillColor: "#A11B12" }}>{error}</p> : null}
      <button
        type="button" style={button(true, busy || !ready)} disabled={busy || !ready} data-paid-another-way-save
        onClick={async () => {
          setBusy(true);
          setError("");
          try {
            const r = await recordPaidAnotherWay(ownerKey, { paymentReference, failedRefundId, amount: value, paidOn, method, reference: reference.trim(), recordedBy: name.trim(), confirmed, confirmOwnerKey: key.trim(), idempotencyKey: formKey.current });
            if (!r.ok) setError(r.error || "It wasn’t recorded. Try again.");
            else { setKey(""); await onRecorded(r); }
          } catch {
            setError("Couldn’t reach the dashboard. Press the button again: it won’t be recorded twice.");
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? "Recording…" : "Record this payment"}
      </button>
      <button type="button" style={button(false)} disabled={busy} onClick={() => setOpen(false)}>Cancel</button>
    </div>
  );
}
