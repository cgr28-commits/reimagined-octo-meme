"use client";

/**
 * One booking's Google review requests: what was sent, when, how it was delivered, whether the
 * review link was tapped, and why the sequence stopped. Used on the booking screen and inside
 * More → Google reviews. A tap on the link is always shown as a click, never as a review.
 */
import { useCallback, useEffect, useState } from "react";
import styles from "./OwnerMobile.module.css";
import r from "./OwnerReviews.module.css";
import { CheckIcon, ClockIcon } from "./OwnerMobileIcons";
import { reviewApi, type ReviewBookingHistory, type ReviewSequenceView, type ReviewStageView } from "@/lib/review-sequence-api";
import { REVIEW_SKIP_LABELS, type ReviewChannel, type ReviewStageNo } from "../../../shared/review-sequence";

const CANCEL_REASONS_FALLBACK = ["Customer asked", "Sent by mistake", "Wrong contact details", "Complaint being handled", "Other"];

export function reviewDateTime(iso: string | null | undefined): string {
  const date = iso ? new Date(iso) : null;
  if (!date || Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Europe/London" });
}

function clock(iso: string | null | undefined): string {
  const date = iso ? new Date(iso) : null;
  if (!date || Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Europe/London" });
}

/** "Initial email", "WhatsApp reminder", "Final email"… */
export function reviewStageTitle(stage: ReviewStageNo, via: ReviewChannel): string {
  if (stage === 1) return via === "email" ? "Initial email" : "Initial WhatsApp";
  if (stage === 2) return via === "email" ? "Email reminder" : "WhatsApp reminder";
  return via === "email" ? "Final email" : "Final WhatsApp";
}

const FROM: Record<ReviewStageNo, string> = { 1: "the first message", 2: "the reminder", 3: "the final reminder" };

type Tone = "green" | "blue" | "grey" | "amber" | "red";
const toneClass: Record<Tone, string> = { green: styles.green, blue: styles.blue, grey: styles.grey, amber: styles.amber, red: styles.red };

function stageSummary(st: ReviewStageView): { title: string; chip: string; tone: Tone; lines: string[] } {
  const via = st.sentVia ?? st.channel;
  const title = reviewStageTitle(st.stage, via);
  const lines: string[] = [];
  if (st.status === "sent") {
    const sent = reviewDateTime(st.sentAt);
    const lateMs = st.sentAt ? Date.parse(st.sentAt) - Date.parse(st.plannedAt) : 0;
    let chip = "Sent";
    let tone: Tone = "green";
    if (st.delivery === "delivered") {
      chip = "Delivered";
      lines.push(`${sent} · delivered ${clock(st.deliveredAt)}`.trim());
    } else if (st.delivery === "read") {
      chip = "Read";
      lines.push(`${sent} · read ${clock(st.readAt)}`.trim());
    } else if (st.delivery === "bounced") {
      chip = "Bounced";
      tone = "red";
      lines.push(sent, "The address did not accept it. Email is not used for this customer again.");
    } else if (st.delivery === "complained") {
      chip = "Marked as spam";
      tone = "red";
      lines.push(sent, "The customer marked it as spam. They will not be sent review messages again.");
    } else if (st.delivery === "failed") {
      chip = "Not delivered";
      tone = "red";
      lines.push(sent, st.error || "WhatsApp could not deliver it.");
    } else {
      lines.push(sent);
    }
    if (st.fallbackReason) lines.push(`Sent by email instead of WhatsApp: ${REVIEW_SKIP_LABELS[st.fallbackReason].toLowerCase()}.`);
    if (lateMs > 30 * 60_000) lines.push(`Was due ${reviewDateTime(st.plannedAt)}, sent once the sending hours allowed.`);
    if (st.byOwner) lines.push("Sent by you.");
    return { title, chip, tone, lines };
  }
  if (st.status === "scheduled") {
    lines.push(reviewDateTime(st.dueAt));
    if (st.heldForSendingHours) lines.push(`Held for the sending hours: was due ${reviewDateTime(st.plannedAt)}.`);
    return { title, chip: "Scheduled", tone: "blue", lines };
  }
  if (st.status === "claimed") {
    return { title, chip: "Sending", tone: "amber", lines: ["Handed over for sending. Waiting for the outcome, so it is not sent twice."] };
  }
  if (st.status === "cancelled") {
    lines.push(`Was due ${reviewDateTime(st.dueAt)}`);
    if (st.skipReason) lines.push(`${REVIEW_SKIP_LABELS[st.skipReason]}.`);
    return { title, chip: "Cancelled", tone: "grey", lines };
  }
  if (st.status === "failed") {
    return { title, chip: "Failed", tone: "red", lines: [st.error || "It could not be sent."] };
  }
  if (st.status === "skipped") {
    return { title, chip: "Not sent", tone: "grey", lines: [st.skipReason ? `${REVIEW_SKIP_LABELS[st.skipReason]}.` : "It was not sent."] };
  }
  return { title, chip: "Off", tone: "grey", lines: [st.skipReason ? `${REVIEW_SKIP_LABELS[st.skipReason]}.` : "This message is switched off."] };
}

/** The timeline alone (no buttons), for a sequence already in hand. */
export function ReviewTimeline({ sequence }: { sequence: ReviewSequenceView }) {
  const click = sequence.click;
  const clickStep = click ? (
    <li key="click" className={r.step} data-review-click>
      <span className={`${r.mark} ${r.markGreen}`} aria-hidden="true">
        <CheckIcon size={16} />
      </span>
      <div>
        <div className={r.stepHead}>
          <span className={r.stepTitle}>Google review link</span>
          <span className={`${styles.chip} ${styles.green}`}>Clicked</span>
        </div>
        <p className={r.stepLine}>
          {reviewDateTime(click.at)} · from {FROM[click.stage]} ({click.via === "email" ? "email" : "WhatsApp"})
        </p>
        <p className={r.stepLine}>A click, not a confirmed review.</p>
      </div>
    </li>
  ) : null;
  return (
    <ol className={r.timeline} data-review-timeline>
      {sequence.stages.flatMap((st) => {
        const s = stageSummary(st);
        const done = st.status === "sent" && s.tone === "green";
        const step = (
          <li key={st.stage} className={r.step} data-review-stage={st.stage} data-review-stage-status={st.status}>
            <span className={`${r.mark} ${done ? r.markGreen : st.status === "scheduled" ? r.markBlue : s.tone === "red" ? r.markRed : ""}`} aria-hidden="true">
              {done ? <CheckIcon size={16} /> : st.status === "scheduled" || st.status === "claimed" ? <ClockIcon size={16} /> : <span style={{ fontSize: 16, fontWeight: 800, lineHeight: 1 }}>×</span>}
            </span>
            <div>
              <div className={r.stepHead}>
                <span className={r.stepTitle}>{s.title}</span>
                <span className={`${styles.chip} ${toneClass[s.tone]}`}>{s.chip}</span>
              </div>
              {s.lines.filter(Boolean).map((line) => (
                <p key={line} className={r.stepLine}>
                  {line}
                </p>
              ))}
            </div>
          </li>
        );
        // The tap is shown straight after the message it came from, so the list reads in order.
        return click && click.stage === st.stage ? [step, clickStep] : [step];
      })}
    </ol>
  );
}

function statusChip(sequence: ReviewSequenceView): { text: string; tone: Tone } {
  const pending = sequence.stages.filter((s) => s.status === "scheduled" || s.status === "claimed").length;
  if (sequence.status === "ended") return { text: "Ended", tone: "grey" };
  if (pending) return { text: `${pending} pending`, tone: "blue" };
  return { text: "Waiting for delivery news", tone: "blue" };
}

/**
 * The history with its two actions. `initial` shows a sequence already loaded (the Google reviews
 * screen); otherwise the booking is looked up. Renders nothing while the staged sequence has
 * never been used, so the booking screen is unchanged until then.
 */
export default function OwnerReviewHistory({
  ownerKey,
  paymentReference,
  initial,
  cancelReasons = CANCEL_REASONS_FALLBACK,
  bare = false,
  onToast,
  onChanged,
}: {
  ownerKey: string;
  paymentReference: string;
  initial?: ReviewSequenceView;
  cancelReasons?: string[];
  /** No card around it (when it sits inside a sheet). */
  bare?: boolean;
  onToast?: (text: string) => void;
  onChanged?: (sequence: ReviewSequenceView) => void;
}) {
  const [history, setHistory] = useState<ReviewBookingHistory | null>(initial ? { engine: "sequence", sequence: initial, noStart: null } : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [info, setInfo] = useState("");
  const [cancelling, setCancelling] = useState(false);
  const [marking, setMarking] = useState(false);
  const [reason, setReason] = useState("");

  useEffect(() => {
    if (initial) {
      setHistory({ engine: "sequence", sequence: initial, noStart: null });
      return;
    }
    let cancelled = false;
    setHistory(null);
    reviewApi
      .booking(ownerKey, { paymentReference })
      .then((value) => {
        if (!cancelled) setHistory(value);
      })
      .catch(() => {
        // The booking screen works without this card.
      });
    return () => {
      cancelled = true;
    };
  }, [ownerKey, paymentReference, initial]);

  const apply = useCallback(
    (sequence: ReviewSequenceView | null, toast: string) => {
      if (!sequence) return;
      setHistory((current) => ({ engine: current?.engine ?? "sequence", sequence, noStart: null }));
      onChanged?.(sequence);
      onToast?.(toast);
    },
    [onChanged, onToast],
  );

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    setInfo("");
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong. Nothing was changed.");
    } finally {
      setBusy(false);
    }
  }

  if (!history || (!history.sequence && !history.noStart)) return null;
  const { sequence, noStart } = history;
  // "Mark as reviewed" was pressed here by the owner, and has not been taken back since.
  const lastEvent = (text: string) => (sequence ? sequence.events.map((e) => e.text).lastIndexOf(text) : -1);
  const markedByOwner = lastEvent("Marked as reviewed by you") > lastEvent("\"Reviewed\" mark removed by you");

  const body = sequence ? (
    <>
      <div className={r.headRow}>
        <div className={r.headText}>
          <p className={r.eyebrow}>After the journey</p>
          <h2 className={r.cardTitle}>Review requests</h2>
        </div>
        {(() => {
          const chip = statusChip(sequence);
          return <span className={`${styles.chip} ${toneClass[chip.tone]}`}>{chip.text}</span>;
        })()}
      </div>
      <ReviewTimeline sequence={sequence} />
      {sequence.status === "ended" ? (
        <p className={`${r.note} ${r.noteGrey}`} data-review-ended>
          Sequence ended {reviewDateTime(sequence.endedAt)}.
          <br />
          Reason: {(sequence.endReasonLabel ?? "ended").toLowerCase()}
          {sequence.endNote ? ` (${sequence.endNote.toLowerCase()})` : ""}.
        </p>
      ) : null}
      {!sequence.noticeShown && sequence.status === "active" ? (
        <p className={r.small}>Reminders are off for this customer: they were not shown the review line on the booking form.</p>
      ) : null}
      {markedByOwner ? (
        <div className={`${r.note} ${r.noteGrey}`} data-review-marked>
          You marked this customer as having left a review, so they are not asked again. If that was a mistake, removing the mark lets them be asked after a later booking.
          <br />
          <button
            type="button"
            className={styles.linkButton}
            style={{ minHeight: 44, padding: 0 }}
            disabled={busy}
            onClick={() =>
              run(async () => {
                const out = await reviewApi.markReviewed(ownerKey, sequence.id, true);
                apply(out.sequence, "Mark removed");
                // Only the owner's own mark can be taken back. What the customer said themselves stays.
                if (out.stillReviewed) setInfo("Your mark is removed. This customer has also told us themselves that they left a review, so they are still not asked again.");
              })
            }
            data-review-unmark
          >
            Marked by mistake? Remove the mark
          </button>
        </div>
      ) : null}
      {error ? <p className={`${r.note} ${r.noteRed}`}>{error}</p> : null}
      {info ? (
        <p className={`${r.note} ${r.noteGrey}`} data-review-still-reviewed>
          {info}
        </p>
      ) : null}
      {marking ? (
        <div style={{ display: "grid", gap: 8 }} data-review-mark-confirm>
          <p className={r.label} style={{ marginBottom: 0 }}>
            Has this customer told you they left a review?
          </p>
          <p className={r.small}>They get no more review messages, for this booking or later ones. Messages still waiting are cancelled for good.</p>
          <div className={r.pair}>
            <button type="button" className={styles.secondaryButton} style={{ minHeight: 48 }} disabled={busy} onClick={() => setMarking(false)}>
              Not now
            </button>
            <button
              type="button"
              className={styles.primaryButton}
              style={{ minHeight: 48 }}
              disabled={busy}
              onClick={() =>
                run(async () => {
                  const out = await reviewApi.markReviewed(ownerKey, sequence.id);
                  setMarking(false);
                  apply(out.sequence, "Marked as reviewed");
                })
              }
              data-review-mark-yes
            >
              Yes, mark it
            </button>
          </div>
        </div>
      ) : cancelling ? (
        <div style={{ display: "grid", gap: 4 }} data-review-cancel-reasons>
          <p className={r.label} style={{ marginBottom: 0 }}>
            Why are you cancelling the remaining messages?
          </p>
          {cancelReasons.map((option) => (
            <label key={option} className={r.radio}>
              <input type="radio" name={`review-cancel-${sequence.id}`} checked={reason === option} onChange={() => setReason(option)} />
              {option}
            </label>
          ))}
          <div className={r.pair} style={{ marginTop: 6 }}>
            <button type="button" className={styles.secondaryButton} style={{ minHeight: 48 }} disabled={busy} onClick={() => setCancelling(false)}>
              Keep them
            </button>
            <button
              type="button"
              className={styles.dangerButton}
              style={{ minHeight: 48 }}
              disabled={busy || !reason}
              onClick={() =>
                run(async () => {
                  const out = await reviewApi.cancelBooking(ownerKey, sequence.id, reason);
                  setCancelling(false);
                  apply(out.sequence, "Messages cancelled");
                })
              }
            >
              Cancel remaining
            </button>
          </div>
        </div>
      ) : (
        <div className={r.pair}>
          <button
            type="button"
            className={styles.secondaryButton}
            style={{ minHeight: 48 }}
            disabled={busy || markedByOwner || (sequence.endReason === "already_reviewed" && lastEvent("\"Reviewed\" mark removed by you") < 0)}
            onClick={() => setMarking(true)}
            data-review-mark-reviewed
          >
            Mark as reviewed
          </button>
          <button
            type="button"
            className={styles.dangerButton}
            style={{ minHeight: 48 }}
            disabled={busy || sequence.status !== "active"}
            onClick={() => {
              setReason("");
              setCancelling(true);
            }}
            data-review-cancel-remaining
          >
            Cancel remaining
          </button>
        </div>
      )}
    </>
  ) : (
    <>
      <div className={r.headText}>
        <p className={r.eyebrow}>After the journey</p>
        <h2 className={r.cardTitle}>Review requests</h2>
      </div>
      <p className={`${r.note} ${r.noteGrey}`} data-review-not-started>
        No review request for this booking.
        <br />
        Reason: {noStart!.label.toLowerCase()}.
      </p>
    </>
  );

  if (bare) return <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>{body}</div>;
  return (
    <section aria-label="Review requests" className={`${styles.card} ${styles.cardPad}`} style={{ display: "flex", flexDirection: "column", gap: 14 }} data-owner-review-history>
      {body}
    </section>
  );
}
