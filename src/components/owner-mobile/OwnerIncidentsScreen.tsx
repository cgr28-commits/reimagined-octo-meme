"use client";

/**
 * Unsuccessful pickups in the Owner Dashboard: the list, recording one, and one incident
 * (review → evidence report → refund decision → optional refund → optional customer message).
 * Each of those is its own step; none triggers the next.
 *
 * Cards are <div>s: the site-wide mobile styles add large padding to every <section> inside <main>.
 */
import { useCallback, useEffect, useState, type CSSProperties, type ReactNode } from "react";
import PaidAnotherWayForm from "@/components/PaidAnotherWayForm";
import UnsuccessfulPickupForm from "@/components/UnsuccessfulPickupForm";
import { PAID_ANOTHER_WAY_LABELS, type PaidAnotherWayMethod } from "../../../shared/paid-another-way";
import { ownerIncidents, type IncidentDetail, type IncidentPrefill, type IncidentSummary } from "@/lib/unsuccessful-pickups-api";
import { REFUND_DECISION_LABELS, REFUND_DECISIONS, type PickupLeg, type RefundDecision } from "../../../shared/unsuccessful-pickup";
import { REPORT_BASIS_LABELS, type ReportBasis } from "../../../shared/unsuccessful-pickup-report";
import { formatUkInstant } from "../../../shared/uk-time";
import styles from "./OwnerMobile.module.css";
import { BackIcon, ChevronIcon } from "./OwnerMobileIcons";

const input: CSSProperties = { width: "100%", minHeight: 48, border: "1px solid #C5D0DD", borderRadius: 12, padding: "0 12px", fontSize: 16, fontWeight: 500, color: "#071C38", WebkitTextFillColor: "#071C38", background: "#fff" };
const small: CSSProperties = { margin: 0, fontSize: 13, lineHeight: 1.45, color: "#5B6B80" };
const bodyText: CSSProperties = { margin: 0, fontSize: 14, lineHeight: 1.5, color: "#33445C" };
const when = (iso: string | null | undefined) => (iso ? formatUkInstant(iso, { withZoneLabel: false, includeYear: false }) : "");
const pounds = (n: number) => `£${n.toFixed(2)}`;
const message = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong.");

function stateChip(i: IncidentSummary): { label: string; tone: string } {
  if (i.state === "awaiting_review") return { label: "Needs review", tone: styles.red };
  if (i.state === "dismissed") return { label: "Dismissed", tone: styles.grey };
  if (i.state === "corrected") return i.needsFinishing ? { label: "Not finished", tone: styles.red } : { label: "Corrected", tone: styles.grey };
  if (i.needsFinishing) return { label: "Not finished", tone: styles.red };
  if (i.refundState === "failed") return { label: "Refund failed", tone: styles.red };
  if (i.refundState === "pending") return { label: "Refund pending", tone: styles.amber };
  if (i.refundState === "unconfirmed") return { label: "Refund not confirmed", tone: styles.amber };
  if (i.refundState === "paid_another_way") return { label: "Refunded another way", tone: styles.green };
  if (i.refundState === "successful") return { label: i.decision === "partial" ? "Part refund successful" : "Refund successful", tone: styles.green };
  if (i.decision === "pending") return { label: "Decision pending", tone: styles.amber };
  if (i.decision === "no_refund") return { label: "No refund", tone: styles.grey };
  return { label: "Refund to send", tone: styles.amber };
}

function Header({ title, onBack, children }: { title: string; onBack: () => void; children?: ReactNode }) {
  return (
    // Not sticky: on a phone this taller header would cover a third of the form.
    <div data-owner-mobile-header className={styles.pageHeader} style={{ position: "static" }}>
      <div className={styles.backRow}>
        <button type="button" className={styles.backButton} onClick={onBack}>
          <BackIcon size={24} />
          Back
        </button>
      </div>
      <h1 className={styles.pageTitle} style={{ textWrap: "balance" }}>{title}</h1>
      {children}
    </div>
  );
}

export default function OwnerIncidentsScreen({
  ownerKey,
  ownerName,
  start,
  onBack,
  onChanged,
  onToast,
}: {
  ownerKey: string;
  ownerName: string;
  start: { kind: "list" } | { kind: "detail"; id: string } | { kind: "record"; paymentReference: string; leg: PickupLeg; customerName: string };
  onBack: () => void;
  onChanged: () => void;
  onToast: (text: string) => void;
}) {
  const [screen, setScreen] = useState<typeof start>(start);
  useEffect(() => { window.scrollTo({ top: 0 }); }, [screen]);
  if (screen.kind === "record") {
    return (
      <RecordScreen
        ownerKey={ownerKey} ownerName={ownerName} subject={screen} onBack={onBack}
        onSaved={(id) => { onChanged(); onToast("Pickup closed"); setScreen({ kind: "detail", id }); }}
        onOpenExisting={(id) => setScreen({ kind: "detail", id })}
      />
    );
  }
  if (screen.kind === "detail") {
    return <DetailScreen key={screen.id} ownerKey={ownerKey} id={screen.id} onBack={() => (start.kind === "list" ? setScreen({ kind: "list" }) : onBack())} onChanged={onChanged} onToast={onToast} onRecordAgain={(i) => setScreen({ kind: "record", paymentReference: i.paymentReference, leg: i.leg, customerName: i.customerName })} />;
  }
  return <ListScreen ownerKey={ownerKey} onBack={onBack} onOpen={(id) => setScreen({ kind: "detail", id })} />;
}

function ListScreen({ ownerKey, onBack, onOpen }: { ownerKey: string; onBack: () => void; onOpen: (id: string) => void }) {
  const [items, setItems] = useState<IncidentSummary[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    ownerIncidents.list(ownerKey).then((r) => setItems(r.incidents)).catch((e) => setError(message(e)));
  }, [ownerKey]);
  return (
    <>
      <Header title="Unsuccessful pickups" onBack={onBack} />
      <main className={styles.main} style={{ gap: 12 }}>
        {error ? <div role="alert" className={`${styles.notice} ${styles.red}`}>{error}</div> : null}
        {!items && !error ? <p className={styles.empty}>Loading…</p> : null}
        {items && !items.length ? <p className={styles.empty}>None recorded. To record one, open the booking and choose Record unsuccessful pickup.</p> : null}
        {items?.length ? (
          <div className={styles.card} style={{ overflow: "hidden" }}>
            {items.map((i) => {
              const chip = stateChip(i);
              return (
                <button key={i.id} type="button" className={styles.row} onClick={() => onOpen(i.id)} data-incident={i.reference}>
                  <span className={styles.rowBody}>
                    <span className={styles.rowTitle}>{i.customerName}</span>
                    <span className={styles.rowDetail} style={{ whiteSpace: "normal" }}>{i.reasonLabel}</span>
                    <span className={styles.rowDetail} style={{ whiteSpace: "normal" }}>{when(i.scheduledPickupAt)} · {i.bookingReference}</span>
                  </span>
                  <span className={`${styles.chip} ${chip.tone}`}>{chip.label}</span>
                  <ChevronIcon size={18} />
                </button>
              );
            })}
          </div>
        ) : null}
      </main>
    </>
  );
}

function RecordScreen({ ownerKey, ownerName, subject, onBack, onSaved, onOpenExisting }: { ownerKey: string; ownerName: string; subject: { paymentReference: string; leg: PickupLeg; customerName: string }; onBack: () => void; onSaved: (id: string) => void; onOpenExisting: (id: string) => void }) {
  const [prefill, setPrefill] = useState<IncidentPrefill | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    ownerIncidents.prefill(ownerKey, subject.paymentReference, subject.leg).then(setPrefill).catch((e) => setError(message(e)));
  }, [ownerKey, subject.paymentReference, subject.leg]);
  return (
    <>
      <Header title="Unsuccessful pickup" onBack={onBack}>
        <p className={styles.pageSub} style={{ margin: 0, fontSize: 14, color: "#445468" }}>
          {subject.customerName || "Customer"}
          {prefill ? ` · pickup ${when(prefill.scheduledPickupAt)}` : ""}
        </p>
      </Header>
      <main className={styles.main} style={{ gap: 12 }}>
        {error ? <div role="alert" className={`${styles.notice} ${styles.red}`}>{error}</div> : null}
        {!prefill && !error ? <p className={styles.empty}>Loading…</p> : null}
        {prefill?.blocked ? <div className={`${styles.notice} ${styles.amber}`}>{prefill.blocked}</div> : null}
        {prefill?.existing ? (
          <>
            <div className={`${styles.notice} ${styles.amber}`}>
              {prefill.existing.state === "awaiting_review" ? "Your driver has already reported this pickup. Review their report instead." : "This pickup is already recorded."}
            </div>
            <button type="button" className={styles.primaryButton} onClick={() => onOpenExisting(prefill.existing!.id)}>Open {prefill.existing.reference}</button>
          </>
        ) : prefill && !prefill.blocked ? (
          <UnsuccessfulPickupForm
            mode="owner" systemArrivalAt={prefill.systemArrivalAt} initialDriverName={prefill.driverName || ownerName} onCancel={onBack}
            onSubmit={async (body) => onSaved((await ownerIncidents.record(ownerKey, subject.paymentReference, subject.leg, { ...body, reporterName: ownerName })).incident.id)}
          />
        ) : null}
      </main>
    </>
  );
}

const BASIS_TONE: Record<ReportBasis, string> = { verified: styles.green, reported: styles.amber, decision: styles.blue, limits: styles.grey };

const HISTORY_LABELS: Record<string, string> = {
  reported: "Reported by the driver", recorded_and_closed: "Recorded and closed", confirmed: "Confirmed by you", corrected: "Corrected: closed by mistake", dismissed: "Report dismissed", closing_steps: "Job, booking and diary updated",
  refund_decision: "Refund decision", refund_requested: "Refund requested", refund_sent: "Refund sent to Stripe", refund_confirmed: "Refund successful", refund_failed: "Refund not sent", refund_paid_another_way: "Paid another way, recorded by you", refund_failed_later: "Refund failed: not received by the customer", refund_already_covered: "Already refunded, nothing sent",
  report_downloaded: "Evidence report downloaded", private_note: "Private note", customer_message_approved: "Customer message approved", customer_message_sent: "Customer message sent", customer_message_queued: "Customer message queued", customer_message_failed: "Customer message failed",
};
function historyDetail(kind: string, d: Record<string, unknown>): string {
  if (kind === "refund_decision") return [REFUND_DECISION_LABELS[d.decision as RefundDecision], typeof d.amount === "number" ? pounds(d.amount) : "", d.note].filter(Boolean).join(" · ");
  if (kind === "corrected") return String(d.reason ?? "");
  if (kind === "refund_paid_another_way") return [typeof d.amount === "number" ? pounds(d.amount) : "", PAID_ANOTHER_WAY_LABELS[d.method as PaidAnotherWayMethod] ?? "", `paid ${String(d.paidOn ?? "").split("-").reverse().join("-")}`, d.reference, `recorded by ${String(d.recordedBy ?? "")}`].filter(Boolean).join(" · ");
  if (kind === "refund_failed_later") return [typeof d.amount === "number" ? pounds(d.amount) : "", d.error].filter(Boolean).join(" · ");
  if (typeof d.amount === "number") return kind === "refund_already_covered" ? `${pounds(d.amount)}, found in Stripe` : pounds(d.amount);
  return String(d.note ?? d.error ?? d.detail ?? "");
}

function DetailScreen({ ownerKey, id, onBack, onChanged, onToast, onRecordAgain }: { ownerKey: string; id: string; onBack: () => void; onChanged: () => void; onRecordAgain: (incident: IncidentDetail) => void; onToast: (t: string) => void }) {
  const [incident, setIncident] = useState<IncidentDetail | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const load = useCallback(async () => {
    try {
      setIncident((await ownerIncidents.detail(ownerKey, id)).incident);
    } catch (e) {
      setError(message(e));
    }
  }, [ownerKey, id]);
  useEffect(() => { void load(); }, [load]);

  // Stripe can take seconds or days. Ask every 10 seconds for 2 minutes, then once a minute, while the screen is open.
  const waiting = incident?.refundState === "pending" || incident?.refundState === "unconfirmed";
  useEffect(() => {
    if (!waiting) return;
    let asked = 0;
    const timer = setInterval(() => {
      if (++asked > 12 && asked % 6 !== 0) return;
      void ownerIncidents.detail(ownerKey, id).then((r) => setIncident((now) => (now && now.refundState === r.incident.refundState ? now : r.incident))).catch(() => undefined);
    }, 10_000);
    return () => clearInterval(timer);
  }, [waiting, ownerKey, id]);

  /** Runs one action. On failure the incident is reloaded, so the screen never shows a stale state. */
  const run = async (name: string, action: () => Promise<{ incident: IncidentDetail }>, done: string | ((i: IncidentDetail) => string)): Promise<boolean> => {
    setBusy(name);
    setError("");
    try {
      const { incident: after } = await action();
      setIncident(after);
      onToast(typeof done === "string" ? done : done(after));
      onChanged();
      return true;
    } catch (e) {
      const text = message(e);
      await load();
      setError(text);
      return false;
    } finally {
      setBusy("");
    }
  };

  if (!incident) {
    return (
      <>
        <Header title="Unsuccessful pickup" onBack={onBack} />
        <main className={styles.main}>{error ? <div role="alert" className={`${styles.notice} ${styles.red}`}>{error}</div> : <p className={styles.empty}>Loading…</p>}</main>
      </>
    );
  }
  const chip = stateChip(incident);
  const failedSteps = Object.entries(incident.closing).filter(([, s]) => s && !s.ok);
  return (
    <>
      <Header title={incident.reasonLabel} onBack={onBack}>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <span className={`${styles.chip} ${chip.tone}`}>{chip.label}</span>
          <span style={{ fontSize: 13, fontWeight: 700, color: "#445468" }}>{incident.reference} · {incident.bookingReference}</span>
        </div>
        <p style={{ ...bodyText, fontWeight: 700 }}>{incident.customerName} · {when(incident.scheduledPickupAt)}</p>
      </Header>
      <main className={styles.main} style={{ gap: 12 }} data-incident-detail={incident.state}>
        {error ? <div role="alert" className={`${styles.notice} ${styles.red}`}>{error}</div> : null}
        {incident.state === "awaiting_review" ? <ReviewCard incident={incident} busy={busy} run={run} ownerKey={ownerKey} /> : null}
        {incident.state === "closed" && incident.needsFinishing ? (
          <div className={`${styles.card} ${styles.cardPad}`} style={{ display: "grid", gap: 10, border: "2px solid #D92D20" }}>
            <h2 className={styles.sectionTitle}>One step didn&apos;t finish</h2>
            <p style={bodyText}>The incident is saved. {failedSteps.map(([, s]) => s?.note).filter(Boolean).join(" ")}</p>
            <button type="button" className={styles.primaryButton} disabled={Boolean(busy)} onClick={() => run("finish", () => ownerIncidents.close(ownerKey, id, ""), "Finished")}>{busy === "finish" ? "Trying…" : "Try again"}</button>
          </div>
        ) : null}
        {incident.state === "corrected" ? <CorrectedCard incident={incident} busy={busy} run={run} ownerKey={ownerKey} onRecordAgain={onRecordAgain} /> : null}
        {incident.state !== "corrected" && incident.warnings.length ? (
          <div className={`${styles.notice} ${styles.amber}`} style={{ display: "grid", gap: 6 }}>
            <b>Worth checking. Only you see this.</b>
            {incident.warnings.map((w) => <span key={w} style={{ fontWeight: 500 }}>{w}</span>)}
          </div>
        ) : null}
        {incident.state === "closed" ? <MoneyCard incident={incident} busy={busy} run={run} ownerKey={ownerKey} /> : null}
        {incident.state === "closed" ? <NoticeCard incident={incident} busy={busy} run={run} ownerKey={ownerKey} /> : null}
        <ReportCard incident={incident} ownerKey={ownerKey} onError={setError} onDownloaded={load} />
        <NotesCard incident={incident} busy={busy} run={run} ownerKey={ownerKey} />
        {incident.state === "closed" ? <CorrectCard incident={incident} busy={busy} run={run} ownerKey={ownerKey} /> : null}
      </main>
    </>
  );
}

type Run = (name: string, action: () => Promise<{ incident: IncidentDetail }>, done: string | ((i: IncidentDetail) => string)) => Promise<boolean>;
type CardProps = { incident: IncidentDetail; busy: string; run: Run; ownerKey: string };

function ReviewCard({ incident, busy, run, ownerKey }: CardProps) {
  const [mode, setMode] = useState<"" | "confirm" | "dismiss">("");
  const [note, setNote] = useState("");
  const reported = incident.report.sections.find((s) => s.basis === "reported");
  return (
    <div className={`${styles.card} ${styles.cardPad}`} style={{ display: "grid", gap: 12, border: "2px solid #F79009" }} data-incident-review>
      <h2 className={styles.sectionTitle}>{incident.reporterName} reported this</h2>
      <p style={bodyText}>Nothing has changed on the booking yet. Read the account, then confirm or dismiss it.</p>
      <div style={{ display: "grid", gap: 10 }}>
        {reported?.rows.filter((r) => ["Waited", "Attempts to contact the customer", "Customer's response", "What happened"].includes(r.label)).map((r) => (
          <div key={r.label} style={{ display: "grid", gap: 2 }}>
            <span style={{ fontSize: 13, fontWeight: 800, color: "#071C38" }}>{r.label}</span>
            <span style={{ ...bodyText, whiteSpace: "pre-line", overflowWrap: "anywhere" }}>{r.value}</span>
          </div>
        ))}
      </div>
      {mode === "confirm" ? (
        <>
          <div className={`${styles.notice} ${styles.blue}`}>The job leaves your upcoming list and the diary entry is marked. The payment isn&apos;t touched and the customer isn&apos;t told.</div>
          <button type="button" className={styles.primaryButton} disabled={Boolean(busy)} onClick={() => run("close", () => ownerIncidents.close(ownerKey, incident.id, ""), "Pickup closed")} data-incident-confirm>{busy === "close" ? "Closing…" : "Yes, close this pickup"}</button>
          <button type="button" className={styles.secondaryButton} disabled={Boolean(busy)} onClick={() => setMode("")}>Back</button>
        </>
      ) : mode === "dismiss" ? (
        <>
          <label style={{ display: "grid", gap: 6, fontSize: 14, fontWeight: 800 }}>
            Why are you dismissing it?
            <textarea style={{ ...input, padding: 12 }} rows={3} value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} />
          </label>
          <p style={small}>The report is kept, the booking stays as it is, and the driver can carry on with the job.</p>
          <button type="button" className={styles.dangerButton} style={{ minHeight: 50 }} disabled={Boolean(busy) || note.trim().length < 5} onClick={() => run("dismiss", () => ownerIncidents.dismiss(ownerKey, incident.id, note.trim()), "Report dismissed")}>Dismiss this report</button>
          <button type="button" className={styles.secondaryButton} disabled={Boolean(busy)} onClick={() => setMode("")}>Back</button>
        </>
      ) : (
        <>
          <button type="button" className={styles.primaryButton} onClick={() => setMode("confirm")} data-incident-start-confirm>Confirm unsuccessful pickup</button>
          <button type="button" className={styles.secondaryButton} onClick={() => setMode("dismiss")}>Dismiss this report</button>
        </>
      )}
    </div>
  );
}

/** Closed by mistake: a reason and the owner key put the journey back. Nothing is deleted. */
function CorrectCard({ incident, busy, run, ownerKey }: CardProps) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [key, setKey] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const refunded = incident.money?.incidentRefunded ?? 0;
  const told = Boolean(incident.notice.last && incident.notice.last.status !== "failed");
  const needsTick = refunded > 0 || told;
  const ready = reason.trim().length >= 10 && key.trim() && (!needsTick || acknowledged);
  return (
    <div className={`${styles.card} ${styles.cardPad}`} style={{ display: "grid", gap: 12 }} data-incident-correct>
      <h2 className={styles.sectionTitle}>Closed by mistake?</h2>
      {!open ? (
        <button type="button" className={styles.secondaryButton} onClick={() => setOpen(true)} data-incident-open-correct>Correct this incident</button>
      ) : (
        <>
          <p style={bodyText}>The journey, the driver&apos;s job and the diary entry go back to how they were. This report and its history are kept, marked as corrected.</p>
          <p style={bodyText}>If the pickup did fail but a detail is wrong, correct this one, then record it again.</p>
          <label style={{ display: "grid", gap: 6, fontSize: 14, fontWeight: 800 }}>
            What was wrong?
            <textarea style={{ ...input, padding: 12 }} rows={3} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} />
          </label>
          {needsTick ? (
            <label style={{ display: "flex", gap: 10, alignItems: "flex-start", fontSize: 14, minHeight: 44 }}>
              <input type="checkbox" checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)} style={{ width: 20, height: 20, accentColor: "#B42318", flexShrink: 0 }} />
              <span>I know this can&apos;t undo {[refunded > 0 ? `the ${pounds(refunded)} ${incident.refundState === "pending" || incident.refundState === "unconfirmed" ? "refund already with Stripe" : "already refunded"}` : "", told ? "the message already sent to the customer" : ""].filter(Boolean).join(" or ")}</span>
            </label>
          ) : null}
          <label style={{ display: "grid", gap: 6, fontSize: 14, fontWeight: 800 }}>
            Re-enter your owner key
            <input type="password" autoComplete="off" style={input} value={key} onChange={(e) => setKey(e.target.value)} />
          </label>
          <button type="button" className={styles.dangerButton} style={{ minHeight: 52, opacity: ready && !busy ? 1 : 0.5 }} disabled={Boolean(busy) || !ready} data-incident-send-correct
            onClick={async () => { await run("correct", () => ownerIncidents.correct(ownerKey, incident.id, reason.trim(), key, acknowledged), "Incident corrected"); setKey(""); }}>
            {busy === "correct" ? "Correcting…" : "Correct and put the job back"}
          </button>
          <button type="button" className={styles.secondaryButton} disabled={Boolean(busy)} onClick={() => setOpen(false)}>Cancel</button>
        </>
      )}
    </div>
  );
}

function CorrectedCard({ incident, busy, run, ownerKey, onRecordAgain }: CardProps & { onRecordAgain: (incident: IncidentDetail) => void }) {
  const steps = Object.values(incident.closing);
  const failed = steps.filter((s) => s && !s.ok);
  const notes = steps.filter((s) => s?.ok && s.note).map((s) => s!.note!);
  return (
    <div className={`${styles.card} ${styles.cardPad}`} style={{ display: "grid", gap: 10, border: failed.length ? "2px solid #D92D20" : undefined }} data-incident-corrected>
      <h2 className={styles.sectionTitle}>{failed.length ? "Corrected, but one step didn\u2019t finish" : "Corrected. The job is active again."}</h2>
      <p style={bodyText}>You corrected this {when(incident.correction?.at)}. Reason: {incident.correction?.reason}</p>
      {failed.length ? <p style={bodyText}>{failed.map((s) => s?.note).filter(Boolean).join(" ")}</p> : null}
      {notes.length ? <p style={small}>{notes.join(". ")}</p> : null}
      {incident.correction && incident.correction.refunded_pence > 0 ? <p style={small}>{pounds(incident.correction.refunded_pence / 100)} had already been refunded and stays refunded.</p> : null}
      {failed.length ? <button type="button" className={styles.primaryButton} disabled={Boolean(busy)} onClick={() => run("finish", () => ownerIncidents.correct(ownerKey, incident.id, "", "", false), "Finished")}>{busy === "finish" ? "Trying…" : "Try again"}</button> : null}
      <button type="button" className={styles.secondaryButton} disabled={Boolean(busy)} onClick={() => onRecordAgain(incident)} data-incident-record-again>Record this pickup again</button>
    </div>
  );
}

function MoneyCard({ incident, busy, run, ownerKey }: CardProps) {
  const [editing, setEditing] = useState(incident.decision === "pending");
  const [decision, setDecision] = useState<RefundDecision>(incident.decision);
  const [amount, setAmount] = useState(incident.decision === "partial" && incident.decisionAmount ? incident.decisionAmount.toFixed(2) : "");
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [key, setKey] = useState("");
  const money = incident.money;
  if (!money) return <div className={`${styles.notice} ${styles.amber}`}>The live booking record has expired, so refunds can only be made in Stripe.</div>;
  const typed = /^\d{1,5}(\.\d{1,2})?$/.test(amount.trim()) ? Number(amount) : Number.NaN;
  const amountOk = decision !== "partial" || (typed > 0 && typed <= money.refundableHere + 0.001);
  const toSend = (incident.decision === "partial" || incident.decision === "full") && (incident.refundState === "none" || incident.refundState === "failed") && !incident.refundNeedsAnotherWay;
  const failure = incident.refundState === "failed" ? incident.refunds.filter((r) => r.status === "failed").at(-1) : undefined;
  const inFlight = incident.refundState === "pending" || incident.refundState === "unconfirmed";
  return (
    <div className={`${styles.card} ${styles.cardPad}`} style={{ display: "grid", gap: 12 }} data-incident-money>
      <h2 className={styles.sectionTitle}>Refund decision</h2>
      <div style={{ display: "grid", gap: 6 }}>
        <div className={styles.kv}><span>Paid</span><span>{pounds(money.paid)}</span></div>
        <div className={styles.kv}><span>Refunded</span><span data-refunded-total>{pounds(Math.max(0, money.refunded - money.pending - money.paidAnotherWay))}</span></div>
        {money.paidAnotherWay > 0 ? <div className={styles.kv}><span>Paid another way</span><span data-paid-another-way-total>{pounds(money.paidAnotherWay)}</span></div> : null}
        {money.pending > 0 ? <div className={styles.kv}><span>Refund pending</span><span data-refund-pending-total>{pounds(money.pending)}</span></div> : null}
        <div className={styles.kv}><span>Decision</span><span>{REFUND_DECISION_LABELS[incident.decision]}{incident.decision === "partial" && incident.decisionAmount ? ` · ${pounds(incident.decisionAmount)}` : ""}</span></div>
      </div>
      {inFlight ? (
        <div className={`${styles.notice} ${styles.amber}`} style={{ display: "grid", gap: 4 }} data-refund-status={incident.refundState}>
          <b>{incident.refundState === "pending" ? "Refund pending" : "Refund sent, not confirmed"}</b>
          <span style={{ fontWeight: 500 }}>{incident.refundState === "pending" ? "Stripe has accepted it but hasn\u2019t finished. The customer doesn\u2019t have the money yet. This updates by itself." : "Stripe hasn\u2019t told us how it went yet. Don\u2019t send it again."}</span>
        </div>
      ) : null}
      {incident.refundState === "successful" ? <div className={`${styles.notice} ${styles.green}`} data-refund-status="successful"><b>Refund successful.</b> <span style={{ fontWeight: 500 }}>Confirmed by Stripe. It can take the bank a few days to show it.</span></div> : null}
      {incident.refundState === "failed" ? (
        <div className={`${styles.notice} ${styles.red}`} style={{ display: "grid", gap: 4 }} data-refund-status="failed">
          <b>Refund failed</b>
          <span style={{ fontWeight: 500 }}>{failure ? `${pounds(failure.amount)} didn\u2019t reach the customer${failure.reason ? ` (${failure.reason})` : ""}. It is back in your Stripe balance. ${incident.refundNeedsAnotherWay ? "Stripe won\u2019t refund this card again, so pay the customer another way, for example by bank transfer. Then record it below." : "You can try again, but Stripe may refuse the same card."}` : "Nothing was confirmed as sent. You can try again."}</span>
        </div>
      ) : null}
      {incident.refundState === "paid_another_way" ? <div className={`${styles.notice} ${styles.green}`} data-refund-status="paid_another_way"><b>Refunded another way.</b> <span style={{ fontWeight: 500 }}>You recorded this payment. The failed Stripe refund is kept in the history.</span></div> : null}
      {incident.refundState === "failed" ? incident.failedRefundsOwed.map((f) => (
        <PaidAnotherWayForm key={`${f.refundId}-${f.owedGbp}`} ownerKey={ownerKey} paymentReference={incident.paymentReference} failedRefundId={f.refundId} owedGbp={f.owedGbp} onRecorded={async () => { await run("paid", () => ownerIncidents.detail(ownerKey, incident.id), "Payment recorded"); }} />
      )) : null}
      {money.separatePayments > 0 ? <div className={`${styles.notice} ${styles.amber}`}>{pounds(money.separatePayments)} was paid in a separate card payment. It isn&apos;t included here: refund it in Stripe if you decide to.</div> : null}
      {incident.otherJourneyOpen ? <div className={`${styles.notice} ${styles.amber}`}>This payment also covers the other journey, which is still booked. A full refund returns both.</div> : null}

      {editing ? (
        <fieldset style={{ border: 0, padding: 0, margin: 0, display: "grid", gap: 8, minWidth: 0 }} disabled={Boolean(busy)}>
          <legend style={{ ...small, padding: 0, marginBottom: 8 }}>Saving a decision doesn&apos;t move any money.</legend>
          {REFUND_DECISIONS.filter((d) => (money.incidentRefunded > 0 ? d === "partial" || d === "full" : true)).map((d) => (
            <label key={d} style={{ display: "flex", alignItems: "center", gap: 12, minHeight: 48, padding: "6px 14px", borderRadius: 12, fontSize: 15, fontWeight: 700, border: decision === d ? "2px solid #2FBF4A" : "1px solid #DCE3EC", background: decision === d ? "#F3FBF4" : "#fff" }}>
              <input type="radio" name="up-decision" checked={decision === d} onChange={() => setDecision(d)} style={{ width: 20, height: 20, accentColor: "#17803A" }} />
              {REFUND_DECISION_LABELS[d]}
            </label>
          ))}
          {decision === "partial" ? (
            <label style={{ display: "grid", gap: 6, fontSize: 14, fontWeight: 800 }}>
              Amount to refund (£)
              <input style={input} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder={`Up to ${money.refundableHere.toFixed(2)}`} />
            </label>
          ) : null}
          <label style={{ display: "grid", gap: 6, fontSize: 14, fontWeight: 800 }}>
            Private reason (optional)
            <input style={input} value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} />
          </label>
          <button type="button" className={styles.primaryButton} disabled={Boolean(busy) || !amountOk} data-incident-save-decision
            onClick={async () => { if (await run("decision", () => ownerIncidents.decide(ownerKey, incident.id, decision, decision === "partial" ? typed : null, note.trim()), "Decision saved. No money moved")) { setEditing(false); setNote(""); setSending(false); setConfirmed(false); } }}>
            {busy === "decision" ? "Saving…" : "Save decision"}
          </button>
        </fieldset>
      ) : null}

      {!editing && toSend ? (
        sending ? (
          <div style={{ display: "grid", gap: 10, padding: 14, borderRadius: 14, border: "2px solid #D92D20" }} data-incident-refund>
            <p style={{ margin: 0, fontSize: 16, fontWeight: 800 }}>Send {pounds(incident.decisionAmount ?? 0)} back to the customer?</p>
            <p style={bodyText}>This moves real money and can&apos;t be undone. The booking stays an unsuccessful pickup, and the customer isn&apos;t emailed.</p>
            <label style={{ display: "flex", gap: 10, alignItems: "flex-start", fontSize: 14, minHeight: 44 }}>
              <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} style={{ width: 20, height: 20, accentColor: "#B42318", flexShrink: 0 }} />
              I want to send this refund
            </label>
            <label style={{ display: "grid", gap: 6, fontSize: 14, fontWeight: 800 }}>
              Re-enter your owner key
              <input type="password" autoComplete="off" style={input} value={key} onChange={(e) => setKey(e.target.value)} />
            </label>
            <button type="button" className={styles.dangerButton} style={{ minHeight: 52, background: "#B42318", color: "#fff", WebkitTextFillColor: "#fff", opacity: !confirmed || !key.trim() || busy ? 0.5 : 1 }} disabled={Boolean(busy) || !confirmed || !key.trim()} data-incident-send-refund
              onClick={async () => { const ok = await run("refund", () => ownerIncidents.refund(ownerKey, incident.id, incident.decisionSeq, key), (i) => (i.refundState === "successful" ? "Refund successful" : i.refundState === "pending" ? "Refund pending" : "Refund sent, not confirmed yet")); setKey(""); setConfirmed(false); if (ok) setSending(false); }}>
              {busy === "refund" ? "Sending refund…" : `Refund ${pounds(incident.decisionAmount ?? 0)}`}
            </button>
            <button type="button" className={styles.secondaryButton} disabled={Boolean(busy)} onClick={() => setSending(false)}>Not now</button>
          </div>
        ) : (
          <button type="button" className={styles.primaryButton} disabled={Boolean(busy)} onClick={() => setSending(true)} data-incident-open-refund>{incident.refundState === "failed" ? "Try the refund again" : "Continue to refund"}</button>
        )
      ) : null}
      {inFlight ? <button type="button" className={styles.secondaryButton} disabled={Boolean(busy)} data-refund-check onClick={() => run("status", () => ownerIncidents.refundStatus(ownerKey, incident.id), (i) => (i.refundState === "successful" ? "Refund successful" : i.refundState === "failed" ? "Refund failed" : "Still pending"))}>{busy === "status" ? "Checking…" : "Check with Stripe now"}</button> : null}
      {!editing && (!sending || !toSend) && !inFlight ? <button type="button" className={styles.secondaryButton} onClick={() => { setDecision(incident.decision); setEditing(true); }}>Change decision</button> : null}
      {editing && incident.decision !== "pending" ? <button type="button" className={styles.secondaryButton} onClick={() => setEditing(false)}>Keep the current decision</button> : null}
    </div>
  );
}

function NoticeCard({ incident, busy, run, ownerKey }: CardProps) {
  const [open, setOpen] = useState(false);
  const [withPayment, setWithPayment] = useState(false);
  const [preview, setPreview] = useState(incident.notice.preview);
  const [approved, setApproved] = useState(false);
  const last = incident.notice.last;
  const done = last && last.status !== "failed";
  useEffect(() => {
    let live = true;
    setApproved(false);
    if (!withPayment) setPreview(incident.notice.preview);
    else void ownerIncidents.detail(ownerKey, incident.id, true).then((r) => live && setPreview(r.incident.notice.preview)).catch(() => live && setWithPayment(false));
    return () => { live = false; };
  }, [withPayment, incident, ownerKey]);
  return (
    <div className={`${styles.card} ${styles.cardPad}`} style={{ display: "grid", gap: 12 }} data-incident-notice>
      <h2 className={styles.sectionTitle}>Message to the customer</h2>
      {last ? <div className={`${styles.notice} ${last.status === "failed" ? styles.red : last.status === "sent" ? styles.green : styles.blue}`}>{last.status === "sent" ? `Sent to ${last.to}, ${when(last.at)}` : last.status === "failed" ? "The last message didn't go. You can try again." : "Queued: the Email Centre will send it once."}</div> : <p style={bodyText}>Optional. Nothing has been sent.</p>}
      {!done && preview && !open ? <button type="button" className={styles.secondaryButton} onClick={() => setOpen(true)} data-incident-open-notice>Read the message</button> : null}
      {!done && preview && open ? (
        <>
          <div style={{ padding: 14, borderRadius: 14, background: "#F4F7FA", display: "grid", gap: 8 }}>
            <span style={small}>To {preview.to}</span>
            <span style={{ fontSize: 15, fontWeight: 800 }}>{preview.subject}</span>
            <span style={{ ...bodyText, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{preview.text}</span>
          </div>
          <label style={{ display: "flex", gap: 10, alignItems: "center", minHeight: 44, fontSize: 14 }}>
            <input type="checkbox" checked={withPayment} onChange={(e) => setWithPayment(e.target.checked)} style={{ width: 20, height: 20, accentColor: "#17803A" }} />
            Say where the payment stands
          </label>
          {withPayment && !preview.paymentLineAvailable ? <p style={small}>A refund is decided but hasn&apos;t been sent, so the message leaves it out.</p> : null}
          <p style={small}>Leaves out the reason, your notes, the driver&apos;s account and the addresses.</p>
          {incident.notice.sendingOn ? (
            <>
              <label style={{ display: "flex", gap: 10, alignItems: "center", minHeight: 44, fontSize: 14, fontWeight: 700 }}>
                <input type="checkbox" checked={approved} onChange={(e) => setApproved(e.target.checked)} style={{ width: 20, height: 20, accentColor: "#17803A" }} />
                I&apos;ve read it and approve this wording
              </label>
              <button type="button" className={styles.emeraldButton} disabled={Boolean(busy) || !approved} onClick={() => run("notice", () => ownerIncidents.notify(ownerKey, incident.id, preview.hash, withPayment), "Message handed over")} data-incident-send-notice>{busy === "notice" ? "Sending…" : "Send to the customer"}</button>
            </>
          ) : <div className={`${styles.notice} ${styles.grey}`}>Sending is switched off until you approve this email for go-live.</div>}
        </>
      ) : null}
    </div>
  );
}

function ReportCard({ incident, ownerKey, onError, onDownloaded }: { incident: IncidentDetail; ownerKey: string; onError: (t: string) => void; onDownloaded: () => void }) {
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const prepare = async () => {
    setBusy(true);
    onError("");
    try {
      setFile(await ownerIncidents.report(ownerKey, incident.id, incident.reference));
      onDownloaded();
    } catch (e) {
      onError(message(e));
    } finally {
      setBusy(false);
    }
  };
  // A second tap saves it: iPhones only open the share sheet straight from a tap, not after a download.
  const save = async () => {
    if (!file) return;
    if (navigator.canShare?.({ files: [file] }) && /iPhone|iPad|Android/i.test(navigator.userAgent)) {
      await navigator.share({ files: [file], title: file.name }).catch(() => undefined);
      return;
    }
    const url = URL.createObjectURL(file);
    const a = document.createElement("a");
    a.href = url;
    a.download = file.name;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };
  return (
    <div className={`${styles.card} ${styles.cardPad}`} style={{ display: "grid", gap: 12 }} data-incident-report>
      <h2 className={styles.sectionTitle}>Evidence report</h2>
      <p style={bodyText}>A PDF to support a payment dispute. It keeps system records apart from what was reported.</p>
      {!incident.evidenceIntact ? <div className={`${styles.notice} ${styles.red}`}>The stored evidence doesn&apos;t match its fingerprint. Don&apos;t rely on this report.</div> : null}
      {file ? <button type="button" className={styles.emeraldButton} onClick={save} data-incident-save-report>Save or share the PDF</button> : <button type="button" className={styles.primaryButton} disabled={busy} onClick={prepare} data-incident-download>{busy ? "Preparing…" : "Prepare PDF report"}</button>}
      <button type="button" className={styles.secondaryButton} aria-expanded={open} onClick={() => setOpen((v) => !v)} data-incident-read-report>{open ? "Hide what's in it" : "Read what's in it"}</button>
      {open ? incident.report.sections.map((s) => (
        <div key={s.title} style={{ display: "grid", gap: 8, borderTop: "1px solid #E3E8EF", paddingTop: 12 }}>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <span style={{ fontSize: 15, fontWeight: 800 }}>{s.title}</span>
            <span className={`${styles.chip} ${BASIS_TONE[s.basis]}`} style={{ fontSize: 11 }}>{REPORT_BASIS_LABELS[s.basis]}</span>
          </div>
          {s.intro ? <p style={small}>{s.intro}</p> : null}
          {s.rows.map((r, n) => (
            <div key={n} style={{ display: "grid", gap: 1 }}>
              <span style={{ fontSize: 13, fontWeight: 800, color: "#071C38" }}>{r.label}</span>
              <span style={{ ...bodyText, whiteSpace: "pre-line", overflowWrap: "anywhere" }}>{r.value}</span>
              {r.source ? <span style={{ ...small, fontSize: 12 }}>{r.source}</span> : null}
            </div>
          ))}
        </div>
      )) : null}
    </div>
  );
}

function NotesCard({ incident, busy, run, ownerKey }: CardProps) {
  const [note, setNote] = useState("");
  return (
    <div className={`${styles.card} ${styles.cardPad}`} style={{ display: "grid", gap: 12 }}>
      <h2 className={styles.sectionTitle}>Private notes and history</h2>
      <p style={small}>Only you see this. It isn&apos;t in the report or any email.</p>
      {incident.privateNotes ? <p style={{ ...bodyText, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{incident.privateNotes}</p> : null}
      <div style={{ display: "grid", gap: 8 }}>
        {incident.history.filter((h) => h.kind !== "closing_steps" && h.kind !== "reopening_steps").map((h, n) => (
          <div key={n} style={{ display: "grid", gap: 1, borderLeft: "3px solid #DCE3EC", paddingLeft: 10 }}>
            <span style={{ fontSize: 14, fontWeight: 700 }}>{HISTORY_LABELS[h.kind] ?? h.kind}</span>
            {historyDetail(h.kind, h.detail) ? <span style={{ ...bodyText, fontSize: 13, overflowWrap: "anywhere" }}>{historyDetail(h.kind, h.detail)}</span> : null}
            <span style={{ ...small, fontSize: 12 }}>{when(h.at)}</span>
          </div>
        ))}
      </div>
      <textarea aria-label="Add a private note" style={{ ...input, padding: 12 }} rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Add a private note" maxLength={2000} />
      <button type="button" className={styles.secondaryButton} disabled={Boolean(busy) || note.trim().length < 3} onClick={async () => { if (await run("note", () => ownerIncidents.note(ownerKey, incident.id, note.trim()), "Note added")) setNote(""); }}>Add note</button>
    </div>
  );
}

/** Home banner: driver reports waiting for a decision. Hidden when there are none. */
export function IncidentsBanner({ count, onOpen }: { count: number; onOpen: () => void }) {
  if (!count) return null;
  return (
    <button type="button" onClick={onOpen} data-incidents-banner style={{ width: "100%", textAlign: "left", display: "grid", gap: 4, padding: "14px 16px", minHeight: 64, marginBottom: 12, borderRadius: 18, border: "2px solid #D92D20", background: "#FEF3F2", color: "#071C38", cursor: "pointer" }}>
      <span style={{ fontSize: 12, fontWeight: 800, letterSpacing: 0.6, textTransform: "uppercase", color: "#B42318" }}>Unsuccessful pickup</span>
      <span style={{ fontSize: 16, fontWeight: 800 }}>{count === 1 ? "A driver's report needs your review" : `${count} driver reports need your review`}</span>
      <span style={{ fontSize: 14, color: "#33445C" }}>The booking is unchanged until you do.</span>
    </button>
  );
}
