"use client";

/**
 * The "what happened" form, shared by the Owner Dashboard and the Driver Portal.
 * The server checks everything again; this only helps people get it right first time.
 */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import styles from "@/components/owner-mobile/OwnerMobile.module.css";
import { readLocation } from "@/lib/driver-jobs-api";
import { DriverAccountsError } from "@/lib/driver-accounts-api";
import { ukLocalInput, type IncidentFormBody } from "@/lib/unsuccessful-pickups-api";
import {
  CONTACT_METHODS,
  CONTACT_METHOD_LABELS,
  CONTACT_OUTCOMES,
  CONTACT_OUTCOME_LABELS,
  STATEMENT_MAX,
  UNSUCCESSFUL_PICKUP_REASONS,
  UNSUCCESSFUL_PICKUP_REASON_LABELS,
  type ContactMethod,
  type ContactOutcome,
  type UnsuccessfulPickupReason,
} from "../../shared/unsuccessful-pickup";

const NO_RESPONSE = "No response from the customer";
const field: CSSProperties = { width: "100%", minWidth: 0, minHeight: 48, border: "1px solid #C5D0DD", borderRadius: 12, padding: "0 12px", fontSize: 16, fontWeight: 500, color: "#071C38", background: "#fff", WebkitTextFillColor: "#071C38", WebkitAppearance: "none", appearance: "none" };
const area: CSSProperties = { ...field, padding: 12, lineHeight: 1.45, resize: "vertical" };

function Label({ text, hint, children }: { text: string; hint?: string; children: ReactNode }) {
  return (
    <label style={{ display: "grid", gap: 6, minWidth: 0 }}>
      <span style={{ fontSize: 14, fontWeight: 800, color: "#071C38" }}>{text}</span>
      {children}
      {hint ? <span style={{ fontSize: 13, fontWeight: 400, lineHeight: 1.4, color: "#5B6B80" }}>{hint}</span> : null}
    </label>
  );
}

function newKey(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

export default function UnsuccessfulPickupForm({
  mode,
  systemArrivalAt,
  initialDriverName = "",
  onSubmit,
  onCancel,
}: {
  mode: "owner" | "driver";
  systemArrivalAt: string;
  initialDriverName?: string;
  onSubmit: (body: IncidentFormBody) => Promise<void>;
  onCancel: () => void;
}) {
  const [reason, setReason] = useState<UnsuccessfulPickupReason | "">("");
  const [arrivedAt, setArrivedAt] = useState(systemArrivalAt ? ukLocalInput(systemArrivalAt) : "");
  const [incidentAt, setIncidentAt] = useState(() => ukLocalInput(new Date()));
  const [attempts, setAttempts] = useState<Array<{ method: ContactMethod; at: string; outcome: ContactOutcome }>>([]);
  const [noAttempts, setNoAttempts] = useState(false);
  const [noResponse, setNoResponse] = useState(false);
  const [response, setResponse] = useState("");
  const [statement, setStatement] = useState("");
  const [privateNotes, setPrivateNotes] = useState("");
  const [driverName, setDriverName] = useState(initialDriverName);
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // One key for the life of the form: a retry after a lost signal can't create a second incident.
  const [idempotencyKey] = useState(newKey);
  // The form is long: moving between it and the check step always starts at its top.
  const top = useRef<HTMLDivElement>(null);
  const moved = useRef(false);
  useEffect(() => {
    if (moved.current) top.current?.scrollIntoView({ block: "start" });
    moved.current = true;
  }, [review]);

  const waited = arrivedAt && incidentAt ? Math.round((Date.parse(incidentAt) - Date.parse(arrivedAt)) / 60000) : null;
  const customerResponse = noResponse ? NO_RESPONSE : response.trim();
  const missing = !reason
    ? "Choose what happened"
    : !arrivedAt
      ? "Add the arrival time"
      : !incidentAt || (waited ?? -1) < 0
        ? "Check the two times"
        : mode === "owner" && driverName.trim().length < 2
          ? "Add the driver's name"
          : !attempts.length && !noAttempts
            ? "Add contact attempts"
            : customerResponse.length < 3
              ? "Add the customer's response"
              : statement.trim().length < 20
                ? "Explain what happened"
                : "";

  const submit = async () => {
    if (!reason) return;
    setBusy(true);
    setError("");
    try {
      // Only useful at the scene, so only the driver's phone is asked. Sending works without it.
      const location = mode === "driver" ? await readLocation() : null;
      await onSubmit({
        reason, arrivedAt, incidentAt, contactAttempts: attempts, noContactAttempts: noAttempts && !attempts.length, customerResponse, statement: statement.trim(), idempotencyKey, location,
        ...(mode === "owner" ? { privateNotes: privateNotes.trim(), driverName: driverName.trim() } : {}),
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong.");
      if (e instanceof DriverAccountsError && e.status === 400) setReview(false);
    } finally {
      setBusy(false);
    }
  };

  if (review && reason) {
    return (
      <div ref={top} className={`${styles.card} ${styles.cardPad}`} style={{ display: "grid", gap: 14, scrollMarginTop: 12 }} data-up-review>
        <h2 className={styles.sectionTitle}>{mode === "owner" ? "Close this pickup?" : "Send this to the office?"}</h2>
        <div style={{ display: "grid", gap: 8 }}>
          {[
            ["Reason", UNSUCCESSFUL_PICKUP_REASON_LABELS[reason]],
            ["Waited", `${waited} min`],
            ["Contact attempts", attempts.length ? String(attempts.length) : "None"],
            ["Customer's response", customerResponse],
          ].map(([k, v]) => (
            <div key={k} className={styles.kv}>
              <span>{k}</span>
              <span style={{ overflowWrap: "anywhere" }}>{v}</span>
            </div>
          ))}
        </div>
        <p style={{ margin: 0, fontSize: 14, lineHeight: 1.5, color: "#33445C", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{statement.trim()}</p>
        <div className={`${styles.notice} ${styles.blue}`}>
          {mode === "owner"
            ? "The job leaves your upcoming list and the diary entry is marked. The payment isn't touched and the customer isn't told. This report can't be edited afterwards, but you can add notes."
            : "The office reviews it before anything changes on the booking. You can't edit it once it's sent. Your phone's location is saved with it if your phone allows."}
        </div>
        {error ? <div role="alert" className={`${styles.notice} ${styles.red}`}>{error}</div> : null}
        <button type="button" className={styles.primaryButton} disabled={busy} onClick={submit} data-up-submit>
          {busy ? "Saving…" : mode === "owner" ? "Close as unsuccessful pickup" : "Send to the office"}
        </button>
        <button type="button" className={styles.secondaryButton} disabled={busy} onClick={() => setReview(false)}>
          Back to edit
        </button>
      </div>
    );
  }

  return (
    <div ref={top} style={{ display: "grid", gap: 12, scrollMarginTop: 12 }} data-up-form={mode}>
      <div className={`${styles.card} ${styles.cardPad}`} style={{ display: "grid", gap: 8 }}>
        <h2 className={styles.sectionTitle} style={{ marginBottom: 4 }}>What happened?</h2>
        {UNSUCCESSFUL_PICKUP_REASONS.map((r) => (
          <label
            key={r}
            style={{ display: "flex", alignItems: "center", gap: 12, minHeight: 50, padding: "8px 14px", borderRadius: 12, cursor: "pointer", fontSize: 15, fontWeight: 700, color: "#071C38", border: reason === r ? "2px solid #2FBF4A" : "1px solid #DCE3EC", background: reason === r ? "#F3FBF4" : "#fff" }}
          >
            <input type="radio" name="up-reason" checked={reason === r} onChange={() => setReason(r)} style={{ width: 20, height: 20, accentColor: "#17803A", flexShrink: 0 }} />
            {UNSUCCESSFUL_PICKUP_REASON_LABELS[r]}
          </label>
        ))}
      </div>

      <div className={`${styles.card} ${styles.cardPad}`} style={{ display: "grid", gap: 14 }}>
        <h2 className={styles.sectionTitle}>Times</h2>
        <Label text="Driver arrived" hint={systemArrivalAt ? `Arrived was tapped at ${ukLocalInput(systemArrivalAt).slice(11)}. That record is kept as well.` : "Arrived wasn't tapped for this job, so enter the time yourself."}>
          <input type="datetime-local" style={field} value={arrivedAt} onChange={(e) => setArrivedAt(e.target.value)} />
        </Label>
        <Label text="Pickup given up">
          <input type="datetime-local" style={field} value={incidentAt} onChange={(e) => setIncidentAt(e.target.value)} />
        </Label>
        {waited != null && waited >= 0 ? <p style={{ margin: 0, fontSize: 15, fontWeight: 800, color: "#17663A" }}>Waited {waited} min</p> : waited != null ? <p style={{ margin: 0, fontSize: 14, fontWeight: 700, color: "#B42318" }}>This is before the arrival time.</p> : null}
        {mode === "owner" ? (
          <Label text="Driver">
            <input style={field} value={driverName} onChange={(e) => setDriverName(e.target.value)} placeholder="Who attended" maxLength={80} autoComplete="off" />
          </Label>
        ) : null}
      </div>

      <div className={`${styles.card} ${styles.cardPad}`} style={{ display: "grid", gap: 12 }}>
        <h2 className={styles.sectionTitle}>Attempts to contact the customer</h2>
        {attempts.map((a, i) => {
          const set = (patch: Partial<typeof a>) => setAttempts((list) => list.map((x, n) => (n === i ? { ...x, ...patch } : x)));
          return (
            <div key={i} style={{ display: "grid", gap: 8, padding: 12, borderRadius: 14, background: "#F4F7FA" }} data-up-attempt>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <span style={{ fontSize: 13, fontWeight: 800, color: "#445468" }}>Attempt {i + 1}</span>
                <button type="button" className={styles.linkButton} style={{ color: "#B42318", minHeight: 44, padding: "0 8px" }} onClick={() => setAttempts((list) => list.filter((_, n) => n !== i))}>
                  Remove
                </button>
              </div>
              <select aria-label="How" style={field} value={a.method} onChange={(e) => set({ method: e.target.value as ContactMethod })}>
                {CONTACT_METHODS.map((m) => <option key={m} value={m}>{CONTACT_METHOD_LABELS[m]}</option>)}
              </select>
              <input aria-label="When" type="datetime-local" style={field} value={a.at} onChange={(e) => set({ at: e.target.value })} />
              <select aria-label="Result" style={field} value={a.outcome} onChange={(e) => set({ outcome: e.target.value as ContactOutcome })}>
                {CONTACT_OUTCOMES.map((o) => <option key={o} value={o}>{CONTACT_OUTCOME_LABELS[o]}</option>)}
              </select>
            </div>
          );
        })}
        <button type="button" className={styles.secondaryButton} disabled={attempts.length >= 20} onClick={() => { setNoAttempts(false); setAttempts((list) => [...list, { method: "call", at: list.at(-1)?.at || incidentAt || ukLocalInput(new Date()), outcome: "no_answer" }]); }} data-up-add-attempt>
          {attempts.length ? "Add another attempt" : "Add an attempt"}
        </button>
        {!attempts.length ? (
          <label style={{ display: "flex", gap: 10, alignItems: "center", minHeight: 44, fontSize: 14, color: "#33445C" }}>
            <input type="checkbox" checked={noAttempts} onChange={(e) => setNoAttempts(e.target.checked)} style={{ width: 20, height: 20, accentColor: "#17803A" }} />
            No attempts were made
          </label>
        ) : null}
      </div>

      <div className={`${styles.card} ${styles.cardPad}`} style={{ display: "grid", gap: 14 }}>
        <Label text="Customer's response">
          <textarea style={{ ...area, ...(noResponse ? { opacity: 0.5 } : {}) }} rows={2} value={noResponse ? NO_RESPONSE : response} disabled={noResponse} onChange={(e) => setResponse(e.target.value)} placeholder="What they said or did, in their words if you can" maxLength={1000} />
        </Label>
        <label style={{ display: "flex", gap: 10, alignItems: "center", minHeight: 44, marginTop: -6, fontSize: 14, color: "#33445C" }}>
          <input type="checkbox" checked={noResponse} onChange={(e) => setNoResponse(e.target.checked)} style={{ width: 20, height: 20, accentColor: "#17803A" }} />
          No response
        </label>
        <Label text="What happened, step by step" hint="Goes into the evidence report, which a card issuer may see. Keep to what you saw and heard.">
          <textarea style={area} rows={6} value={statement} onChange={(e) => setStatement(e.target.value)} maxLength={STATEMENT_MAX} placeholder="Where you waited, who you spoke to and what was said" />
        </Label>
        {mode === "owner" ? (
          <Label text="Private notes (optional)" hint="Only you see these. They're never in the report or any email.">
            <textarea style={area} rows={2} value={privateNotes} onChange={(e) => setPrivateNotes(e.target.value)} maxLength={2000} />
          </Label>
        ) : null}
      </div>

      {error ? <div role="alert" className={`${styles.notice} ${styles.red}`}>{error}</div> : null}
      <button type="button" className={styles.primaryButton} disabled={Boolean(missing)} onClick={() => { setError(""); setReview(true); }} data-up-continue>
        {missing || "Check and continue"}
      </button>
      <button type="button" className={styles.secondaryButton} onClick={onCancel}>
        Go back without saving
      </button>
    </div>
  );
}
