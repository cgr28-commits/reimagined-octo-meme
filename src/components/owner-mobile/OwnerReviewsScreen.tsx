"use client";

/**
 * More → Google reviews (owner brief, 19 Dec 2026).
 *
 * Settings, message wording and results for the review requests sent after completed journeys.
 * Every control here is saved and enforced on the server. Nothing is sent from this screen
 * except the two test buttons, which go to the business mailbox and the owner's own mobile.
 * A tap on a review link is shown as a click throughout, never as a review.
 *
 * Two kinds of control:
 *  - review automation (the master switch) and the buttons that act at once (emergency stop, cancel
 *    pending, switching the sequence on or off) save the moment they are confirmed;
 *  - everything else is an edit that waits for Save. While edits are waiting, a bar stays at the
 *    bottom of the screen with Save and Discard, and leaving the screen asks first. The buttons
 *    that act at once never throw unsaved edits away.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import styles from "./OwnerMobile.module.css";
import r from "./OwnerReviews.module.css";
import { BackIcon, ChevronIcon } from "./OwnerMobileIcons";
import OwnerReviewHistory, { reviewDateTime, reviewStageTitle } from "./OwnerReviewHistory";
import {
  ReviewApiError,
  rebaseReviewEdits,
  reviewApi,
  type ReviewOverview,
  type ReviewPendingItem,
  type ReviewReportResponse,
  type ReviewSequenceView,
  type ReviewSuppression,
} from "@/lib/review-sequence-api";
import {
  REVIEW_NOTICE_OPT_OUT_LABEL,
  REVIEW_NOTICE_TEXT,
  REVIEW_STAGE_NUMBERS,
  reviewEmailWordingProblems,
  reviewInitialWhatsAppProblem,
  type ReviewChannel,
  type ReviewEmailWording,
  type ReviewSequenceSettings,
  type ReviewStageNo,
} from "../../../shared/review-sequence";
import { REVIEW_TEST_TOKEN, buildReviewSequenceEmail } from "../../../shared/review-sequence-emails";

type Tab = "settings" | "messages" | "results";
type Draft = { reviewUrl: string; settings: ReviewSequenceSettings };
type Period = { kind: "days"; days: 7 | 30 | 90 } | { kind: "custom"; from: string; to: string };
type ConfirmSpec = { title: string; body: ReactNode; action: string; danger?: boolean; run: () => Promise<void> };

const TEMPLATE_LABELS: Record<string, string> = {
  approved: "approved by Meta",
  pending: "waiting for Meta’s decision",
  submitted: "waiting for Meta’s decision",
  created: "waiting for Meta’s decision",
  in_appeal: "under appeal with Meta",
  rejected: "rejected by Meta",
  paused: "paused by Meta",
  disabled: "disabled by Meta",
  not_submitted: "not yet submitted to Meta",
  whatsapp_not_configured: "business WhatsApp is not connected",
  unknown: "status could not be read",
};
/** Statuses that mean Meta has it and has not decided yet. */
const TEMPLATE_WAITING = new Set(["pending", "submitted", "created", "in_appeal"]);

const STAGE_HINTS: Record<ReviewStageNo, string> = {
  1: "One per booking, after the final journey",
  2: "Only if they have not clicked or opted out",
  3: "The last message. Says so in the wording",
};

/** A deep copy. structuredClone where the browser has it (it keeps a blank number as it is), JSON otherwise. */
const copyOf = <T,>(value: T): T => (typeof structuredClone === "function" ? structuredClone(value) : (JSON.parse(JSON.stringify(value)) as T));
const draftOf = (o: ReviewOverview): Draft => ({ reviewUrl: o.reviewUrl, settings: copyOf(o.settings) });
/** Reminder delays are typed in days. Half days are as fine as the server's whole hours need. */
const delayProblem = (n: ReviewStageNo, hours: number): string | null => {
  if (!Number.isFinite(hours)) return "Enter a number.";
  if (n === 1) return Math.abs(hours * 2 - Math.round(hours * 2)) > 1e-9 ? "Use whole or half hours, for example 2 or 2.5." : null;
  return Math.abs(hours / 12 - Math.round(hours / 12)) > 1e-9 ? "Use whole or half days, for example 3 or 3.5." : null;
};
const tidy = (n: number) => Math.round(n * 1000) / 1000;
const pounds = (n: number, digits = 2) => `£${n.toFixed(digits)}`;
const numberOrNaN = (text: string) => (text.trim() === "" ? Number.NaN : Number(text));
const shown = (n: number) => (Number.isFinite(n) ? String(n) : "");

function Toggle({ checked, label, disabled, onChange }: { checked: boolean; label: string; disabled?: boolean; onChange: (next: boolean) => void }) {
  return <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled} className={r.switch} onClick={() => onChange(!checked)} />;
}

function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <div className={styles.overlay} role="dialog" aria-modal="true" aria-label={title} onClick={onClose}>
      <div className={styles.sheet} onClick={(event) => event.stopPropagation()}>
        <span className={styles.grabber} aria-hidden="true" />
        <h2 className={r.sheetTitle}>{title}</h2>
        {children}
        <button type="button" className={styles.secondaryButton} style={{ minHeight: 48 }} onClick={onClose}>
          Close
        </button>
      </div>
    </div>
  );
}

export default function OwnerReviewsScreen({ ownerKey, onBack, onToast }: { ownerKey: string; onBack: () => void; onToast: (text: string) => void }) {
  const [overview, setOverview] = useState<ReviewOverview | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [tab, setTab] = useState<Tab>("settings");
  const [messageStage, setMessageStage] = useState<ReviewStageNo>(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [confirm, setConfirm] = useState<ConfirmSpec | null>(null);
  const [pending, setPending] = useState<ReviewPendingItem[] | null>(null);
  const [suppressed, setSuppressed] = useState<ReviewSuppression[] | null>(null);
  const [suppressValue, setSuppressValue] = useState("");
  const [suppressNote, setSuppressNote] = useState("");
  const [optOutValue, setOptOutValue] = useState("");
  const [history, setHistory] = useState<ReviewSequenceView | null>(null);
  const [period, setPeriod] = useState<Period>({ kind: "days", days: 30 });
  const [report, setReport] = useState<ReviewReportResponse | null>(null);
  const [recent, setRecent] = useState<ReviewSequenceView[] | null>(null);
  const [reportError, setReportError] = useState("");

  /** The server's settings replace what is on the screen, edits included. */
  const accept = useCallback((next: ReviewOverview) => {
    setOverview(next);
    setDraft(draftOf(next));
  }, []);

  /**
   * After a button that acts at once (the master switch, emergency stop, cancel pending, the
   * sequence switch, sending the template to Meta): the screen takes the server's new state, and
   * any edits still waiting for Save are kept.
   */
  const latest = useRef<{ overview: ReviewOverview | null; draft: Draft | null }>({ overview: null, draft: null });
  latest.current = { overview, draft };
  const sheetOpen = useRef(false);
  sheetOpen.current = Boolean(pending || suppressed || history);
  const acceptKeepingEdits = useCallback((next: ReviewOverview) => {
    const { overview: before, draft: current } = latest.current;
    setOverview(next);
    // Only the fields edited here are kept. Everything else, and everything the server stamps
    // itself, is taken as it is now, so a later Save cannot put back something changed elsewhere.
    setDraft(before && current ? rebaseReviewEdits(draftOf(before), current, draftOf(next)) : draftOf(next));
  }, []);

  const load = useCallback(async () => {
    setLoadError("");
    try {
      accept(await reviewApi.overview(ownerKey));
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "Could not load the Google review settings.");
    }
  }, [ownerKey, accept]);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (e) {
      const message = e instanceof Error ? e.message : "Something went wrong. Nothing was changed.";
      // A save refused because the settings changed somewhere else carries them as they are now.
      if (e instanceof ReviewApiError && e.payload.stale === true && e.payload.settings) accept(e.payload as unknown as ReviewOverview);
      // The reason stays at the top of the screen (or of the open sheet). A short toast says something
      // went wrong wherever the screen is scrolled to, and the screen goes to the top to show why.
      setError(message);
      onToast("That didn’t go through");
      if (!sheetOpen.current) window.scrollTo({ top: 0 });
    } finally {
      setBusy(false);
    }
  }

  /** Open a confirm sheet. Any toast still on screen is cleared first, so it cannot sit over the buttons. */
  const ask = (spec: ConfirmSpec) => {
    onToast("");
    setConfirm(spec);
  };

  const dirty = useMemo(() => Boolean(overview && draft && JSON.stringify(draft) !== JSON.stringify(draftOf(overview))), [overview, draft]);

  const wordingProblems = useMemo(() => {
    const out = {} as Record<ReviewStageNo, ReturnType<typeof reviewEmailWordingProblems>>;
    for (const n of REVIEW_STAGE_NUMBERS) out[n] = draft ? reviewEmailWordingProblems(draft.settings.wording.email[n]) : {};
    return out;
  }, [draft]);
  const anyWordingProblem = REVIEW_STAGE_NUMBERS.some((n) => Object.keys(wordingProblems[n]).length > 0);
  const anyDelayProblem = Boolean(draft) && REVIEW_STAGE_NUMBERS.some((n) => delayProblem(n, draft!.settings.stages[n].delayHours) !== null);

  // Closing or reloading the tab with edits waiting asks first, as leaving the screen does.
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  /* ---------------- Results data ---------------- */
  const periodKey = period.kind === "days" ? `d${period.days}` : `${period.from}_${period.to}`;
  useEffect(() => {
    if (tab !== "results" || !overview?.available) return;
    // The figures on screen always belong to the period on screen: a new period clears them first.
    setReport(null);
    setReportError("");
    if (period.kind === "custom" && (!period.from || !period.to)) return;
    let cancelled = false;
    reviewApi
      .report(ownerKey, period.kind === "days" ? { days: period.days } : { from: period.from, to: period.to })
      .then((value) => {
        if (!cancelled) setReport(value);
      })
      .catch((e) => {
        if (!cancelled) setReportError(e instanceof Error ? e.message : "Could not load the figures.");
      });
    reviewApi
      .recent(ownerKey)
      .then((value) => {
        if (!cancelled) setRecent(value.items);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
    // periodKey stands for the whole period value.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, ownerKey, periodKey, overview?.available]);

  if (!overview || !draft) {
    return (
      <>
        <Header onBack={onBack} tab={tab} onTab={setTab} />
        <main className={styles.main}>
          {loadError ? (
            <>
              <div className={`${r.note} ${r.noteRed}`}>{loadError}</div>
              <button type="button" className={styles.secondaryButton} onClick={() => void load()}>
                Try again
              </button>
            </>
          ) : (
            <p className={styles.empty}>Loading…</p>
          )}
        </main>
      </>
    );
  }

  const s = draft.settings;
  const live = overview.emailCentre.live;
  const sequenceOn = overview.settings.engine === "sequence";
  const remindersOn = ([2, 3] as const).filter((n) => overview.settings.stages[n].enabled).length;
  // Reminders only go to customers who were shown the review line when they booked. Until that
  // line is on the website and switched on, a reminder that is "on" still reaches no one.
  const noticeOnWebsite = overview.bookingNoticeOnWebsite;
  const noticeActive = noticeOnWebsite && overview.settings.bookingNotice.enabled;
  const remindersBlocked = noticeOnWebsite ? "the review line on the booking form is switched off (see Booking form below)" : "the review line is not on the website’s booking forms yet";
  const templateApproved = overview.whatsapp.status === "approved";
  const templateLabel = TEMPLATE_LABELS[overview.whatsapp.status] ?? overview.whatsapp.status;
  const templateWaiting = TEMPLATE_WAITING.has(overview.whatsapp.status);
  const templateNotSent = overview.whatsapp.status === "not_submitted";
  // The initial request can only go by WhatsApp to customers who were shown the review line when
  // they booked. With that line not live and the email fallback off, nobody would get anything.
  const initialProblem = reviewInitialWhatsAppProblem(s, noticeOnWebsite && s.bookingNotice.enabled);
  const firstSaved = overview.settings.stages[1];
  const firstByWhatsApp = firstSaved.channel === "whatsapp" && noticeActive && templateApproved;
  const firstRequestText =
    firstSaved.channel === "email"
      ? "one email first"
      : firstByWhatsApp
        ? `one WhatsApp message first for customers who were shown the review line when they booked${overview.settings.whatsappEmailFallback ? ", an email for everyone else" : ", nothing for everyone else"}`
        : overview.settings.whatsappEmailFallback
          ? "one email first (it is set to WhatsApp, which cannot be used for it yet)"
          : "nothing at all for now (the initial request is set to WhatsApp, which cannot be used yet, and the email fallback is off)";

  const patch = (change: (settings: ReviewSequenceSettings) => void) =>
    setDraft((current) => {
      if (!current) return current;
      const next = copyOf(current);
      change(next.settings);
      return next;
    });

  const saveNow = () =>
    run(async () => {
      const saved = await reviewApi.save(ownerKey, { version: overview.version, settings: draft.settings, reviewUrl: draft.reviewUrl });
      accept(saved);
      const cancelled = Object.values(saved.cancelled ?? {}).reduce((total, n) => total + n, 0);
      onToast(cancelled ? `Saved. ${cancelled} cancelled` : "Saved");
    });

  function save() {
    const stagesOff = REVIEW_STAGE_NUMBERS.filter((n) => overview!.settings.stages[n].enabled && !draft!.settings.stages[n].enabled);
    if (sequenceOn && overview!.pending > 0 && stagesOff.length) {
      ask({
        title: "Switch this message off?",
        body: <>Messages of this kind that are still waiting are cancelled for good. Switching it back on later only applies to journeys completed after that.</>,
        action: "Save and cancel them",
        danger: true,
        run: saveNow,
      });
      return;
    }
    void saveNow();
  }

  const discard = () => {
    setDraft(draftOf(overview));
    setError("");
  };

  /** Review automation saves the moment it is switched (off asks first: it cancels what is waiting). */
  const setMaster = (enabled: boolean) => {
    const apply = () =>
      run(async () => {
        const out = await reviewApi.setMaster(ownerKey, enabled);
        acceptKeepingEdits(out);
        onToast(enabled ? "Automation on" : out.cancelled ? `Off. ${out.cancelled} cancelled` : "Automation off");
      });
    if (enabled) return void apply();
    ask({
      title: "Switch review automation off?",
      body: (
        <>
          No review requests are sent after completed journeys until you switch it back on, including today’s single request. Requests still waiting are cancelled for good: journeys
          completed before you switch it back on are never asked.
          {overview.pending ? ` That includes the ${overview.pending} review message${overview.pending === 1 ? "" : "s"} waiting now.` : ""}
        </>
      ),
      action: "Switch it off",
      danger: true,
      run: apply,
    });
  };

  const leave = () => {
    if (!dirty) return onBack();
    ask({
      title: "Leave without saving?",
      body: <>You have changes on this screen that are not saved. Leaving now throws them away.</>,
      action: "Leave without saving",
      danger: true,
      run: async () => onBack(),
    });
  };

  /* ---------------- Settings tab ---------------- */
  const stageCard = (n: ReviewStageNo) => {
    const stage = s.stages[n];
    const needsApproval = n > 1 && !live[n];
    const inDays = n > 1;
    const setDelay = (text: string) =>
      patch((next) => {
        const value = numberOrNaN(text);
        // Kept as typed (2.2 days stays 2.2 on screen, with a note). Rounded only to hide binary fractions.
        next.stages[n].delayHours = inDays ? tidy(value * 24) : value;
      });
    const delayNote = delayProblem(n, stage.delayHours);
    // A reminder that is on (or being switched on) but cannot reach anyone yet.
    const blocked = n > 1 && stage.enabled && !noticeActive;
    // The initial request set to WhatsApp while nobody can have been shown the review line.
    const firstNotByWhatsApp = n === 1 && stage.enabled && stage.channel === "whatsapp" && !noticeActive;
    return (
      <section key={n} className={styles.card} style={{ overflow: "hidden" }} data-review-stage-card={n}>
        <div className={r.block}>
          <div className={r.headRow}>
            <span className={`${r.badge} ${stage.enabled ? "" : r.badgeOff}`} aria-hidden="true">
              {n}
            </span>
            <div className={r.headText}>
              <h3 className={r.cardTitle} style={{ margin: 0 }}>
                {overview.stageLabels[n]}
              </h3>
              <p className={r.text}>{STAGE_HINTS[n]}</p>
            </div>
            <Toggle
              checked={stage.enabled}
              label={overview.stageLabels[n]}
              disabled={busy || (needsApproval && !stage.enabled)}
              onChange={(enabled) => patch((next) => void (next.stages[n].enabled = enabled))}
            />
          </div>
          {needsApproval ? (
            <span className={`${styles.chip} ${styles.amber}`} style={{ alignSelf: "flex-start" }} data-review-needs-approval={n}>
              Off until you approve go-live
            </span>
          ) : n > 1 && !stage.enabled ? (
            <span className={`${styles.chip} ${styles.grey}`} style={{ alignSelf: "flex-start" }}>
              Off
            </span>
          ) : blocked ? (
            <span className={`${styles.chip} ${styles.amber}`} style={{ alignSelf: "flex-start" }} data-review-reminder-blocked={n}>
              On, but cannot send yet
            </span>
          ) : null}
          {blocked ? (
            <div className={`${r.note} ${r.noteAmber}`}>
              This reminder reaches no one for now: reminders only go to customers who were shown the review line when they booked, and {remindersBlocked}.
            </div>
          ) : null}
          {firstNotByWhatsApp ? (
            <div className={`${r.note} ${initialProblem ? r.noteRed : r.noteAmber}`} role={initialProblem ? "alert" : undefined} data-review-initial-whatsapp>
              The initial request cannot go by WhatsApp yet: WhatsApp is only used for customers who were shown the review line when they booked, and {remindersBlocked}.{" "}
              {initialProblem
                ? "With “Email if WhatsApp can’t be used” off, nobody would get it, so this cannot be saved. Choose Email, or switch that on."
                : "Every customer gets it by email instead."}
            </div>
          ) : n === 1 && stage.enabled && stage.channel === "whatsapp" ? (
            <p className={r.small} data-review-initial-whatsapp-note>
              Only customers who were shown the review line when they booked get this by WhatsApp. Everyone else gets {s.whatsappEmailFallback ? "the email instead" : "nothing, because the email fallback is off"}.
            </p>
          ) : null}
          <div>
            <span className={r.label} id={`review-channel-${n}`}>
              Channel
            </span>
            <div className={r.choices} role="group" aria-labelledby={`review-channel-${n}`}>
              {(["email", "whatsapp"] as ReviewChannel[]).map((channel) => (
                <button
                  key={channel}
                  type="button"
                  className={r.choice}
                  aria-pressed={stage.channel === channel}
                  disabled={busy}
                  onClick={() => patch((next) => void (next.stages[n].channel = channel))}
                >
                  {channel === "email" ? "Email" : "WhatsApp"}
                </button>
              ))}
            </div>
          </div>
          <div>
            <label className={r.label} htmlFor={`review-delay-${n}`}>
              Send after completion
            </label>
            <div className={r.inline}>
              <input
                id={`review-delay-${n}`}
                className={`${r.input} ${r.narrow}`}
                type="number"
                inputMode="decimal"
                min={inDays ? (n === 2 ? overview.limits.stage2MinHours : overview.limits.stage3MinHours) / 24 : 0}
                max={inDays ? (n === 2 ? overview.limits.stage2MaxHours : overview.limits.stage3MaxHours) / 24 : overview.limits.stage1MaxHours}
                step={0.5}
                disabled={busy}
                value={shown(inDays ? tidy(stage.delayHours / 24) : stage.delayHours)}
                onChange={(event) => setDelay(event.target.value)}
                aria-describedby={delayNote ? `review-delay-note-${n}` : undefined}
              />
              <span className={r.unit}>{inDays ? "days" : "hours"}</span>
            </div>
            {delayNote ? (
              <p className={r.problem} role="alert" id={`review-delay-note-${n}`} data-review-delay-problem={n}>
                {delayNote}
              </p>
            ) : null}
          </div>
          {stage.channel === "whatsapp" ? (
            <div className={`${r.note} ${templateApproved ? r.noteGreen : r.noteAmber}`} style={{ display: "flex", alignItems: "center", gap: 10 }} data-review-template-note>
              <span style={{ flex: 1 }}>
                WhatsApp template: {templateLabel}.
                {templateApproved
                  ? ""
                  : n > 1 && !noticeActive
                    ? " It is not used until reminders can send."
                    : n === 1 && !noticeActive
                      ? " It is not used until the review line is on the booking forms."
                      : s.whatsappEmailFallback
                      ? " Until Meta approves it, this message goes by email instead."
                      : " Until Meta approves it, this message is not sent."}
              </span>
              <button
                type="button"
                className={styles.linkButton}
                style={{ color: "inherit", minHeight: 44 }}
                onClick={() => {
                  setMessageStage(n);
                  setTab("messages");
                  window.scrollTo({ top: 0 });
                }}
              >
                View
              </button>
            </div>
          ) : null}
          {stage.channel === "whatsapp" && n !== 2 ? (
            <p className={r.small}>WhatsApp has one approved message, written as a reminder. It would be used for this message too, so email suits this one better.</p>
          ) : null}
        </div>
        {n === 2 ? (
          <div className={r.block}>
            <div className={r.headRow}>
              <div className={r.headText}>
                <h3 className={r.cardTitle} style={{ margin: 0, fontSize: 16 }}>
                  Email if WhatsApp can’t be used
                </h3>
                <p className={r.text}>No number, no permission, template not approved, or WhatsApp could not deliver it</p>
              </div>
              <Toggle checked={s.whatsappEmailFallback} label="Email if WhatsApp can’t be used" disabled={busy} onChange={(value) => patch((next) => void (next.whatsappEmailFallback = value))} />
            </div>
          </div>
        ) : null}
      </section>
    );
  };

  const settingsTab = (
    <>
      <div className={r.chips} data-review-status-chips>
        <span className={`${styles.chip} ${overview.masterEnabled ? styles.green : styles.red}`}>{overview.masterEnabled ? "Automation on" : "Automation off"}</span>
        <span className={`${styles.chip} ${sequenceOn ? styles.green : styles.grey}`}>{sequenceOn ? "Staged sequence on" : "Today’s single request"}</span>
        <span className={`${styles.chip} ${remindersOn && noticeActive ? styles.green : styles.amber}`} data-review-reminders-chip>
          {remindersOn === 0 ? "Reminders off" : !noticeActive ? "Reminders cannot send yet" : remindersOn === 1 ? "1 reminder on" : "2 reminders on"}
        </span>
      </div>

      {error ? (
        <div className={`${r.note} ${r.noteRed}`} role="alert" data-review-error>
          {error}
        </div>
      ) : null}

      {!overview.available ? (
        <div className={`${r.note} ${r.noteBlue}`} data-review-preview-note>
          This is the preview server. The settings can be looked at here, but not changed: they are changed, and review messages are sent, only on the live system.
        </div>
      ) : null}

      <section className={styles.card} style={{ overflow: "hidden" }} data-review-automation>
        <div className={r.block}>
          <div className={r.headRow}>
            <div className={r.headText}>
              <p className={r.eyebrow}>Automation</p>
              <h2 className={r.cardTitle}>Review automation</h2>
            </div>
            <Toggle checked={overview.masterEnabled} label="Review automation" disabled={busy || !overview.available} onChange={setMaster} />
          </div>
          <p className={r.text}>Master switch, saved the moment you change it. Off cancels every pending message and stops new ones, including today’s single request.</p>
        </div>
        <div className={r.block} data-review-engine>
          <div className={r.headText}>
            <h3 className={r.cardTitle} style={{ margin: 0, fontSize: 16 }}>
              How requests are sent
            </h3>
            <p className={r.text}>
              {sequenceOn
                ? `The staged sequence, since ${reviewDateTime(overview.settings.engineSince)}. Journeys completed before then kept today’s single request.`
                : "Today’s single request: one WhatsApp and one email after each completed journey, exactly as before."}
            </p>
          </div>
          {sequenceOn ? (
            <button
              type="button"
              className={styles.secondaryButton}
              style={{ minHeight: 48 }}
              disabled={busy}
              onClick={() =>
                ask({
                  title: "Go back to today’s single request?",
                  body: (
                    <>
                      Every review message still waiting is cancelled for good ({overview.pending} waiting now). Journeys completed from now on get today’s single request again.
                    </>
                  ),
                  action: "Go back",
                  danger: true,
                  run: () =>
                    run(async () => {
                      acceptKeepingEdits(await reviewApi.setEngine(ownerKey, "legacy"));
                      onToast("Back on today’s request");
                    }),
                })
              }
            >
              Go back to today’s single request
            </button>
          ) : live[1] ? (
            <button
              type="button"
              className={styles.primaryButton}
              disabled={busy || dirty || !overview.available}
              data-review-switch-on
              onClick={() =>
                ask({
                  title: "Switch on the staged sequence?",
                  body: (
                    <>
                      Each booking completed from now on gets the staged sequence instead of today’s single request.
                      <br />
                      <br />
                      Today: one WhatsApp and one email after each completed journey, at any hour.
                      <br />
                      The sequence: {firstRequestText}, sent between {overview.settings.sendFrom} and {overview.settings.sendUntil} only
                      {remindersOn === 0
                        ? ", and nothing after it while both reminders are off."
                        : noticeActive
                          ? ", then the reminders you have switched on."
                          : `. The reminders you have switched on reach no one for now, because ${remindersBlocked}.`}
                      <br />
                      <br />
                      Journeys already completed keep today’s request. You can go back at any time.
                    </>
                  ),
                  action: "Switch it on",
                  run: () =>
                    run(async () => {
                      acceptKeepingEdits(await reviewApi.setEngine(ownerKey, "sequence"));
                      onToast("Sequence switched on");
                    }),
                })
              }
            >
              Switch on the staged sequence
            </button>
          ) : (
            <div className={`${r.note} ${r.noteAmber}`} data-review-awaiting-approval>
              Waiting for your go-live approval. Until then customers keep getting today’s single request, and nothing on this screen sends anything.
            </div>
          )}
          {!sequenceOn && live[1] && dirty ? <p className={r.small}>Save or discard your changes first, so the sequence starts with the settings you mean.</p> : null}
        </div>
        <div className={r.block}>
          <div className={r.headText}>
            <h3 className={r.cardTitle} style={{ margin: 0, fontSize: 16 }}>
              Emergency stop
            </h3>
            <p className={r.text}>Cancels all pending review messages now, on both channels, and switches review automation off.</p>
          </div>
          <button
            type="button"
            className={r.dangerWide}
            disabled={busy || !overview.available}
            data-review-emergency-stop
            onClick={() =>
              ask({
                title: "Stop everything now?",
                body: (
                  <>
                    Every review message still waiting is cancelled for good and review automation is switched off, including today’s single request. Nothing more is sent until you switch it back
                    on, and journeys completed before then are never asked.
                  </>
                ),
                action: "Stop everything",
                danger: true,
                run: () =>
                  run(async () => {
                    const out = await reviewApi.emergencyStop(ownerKey);
                    acceptKeepingEdits(out);
                    onToast(out.stopped.messages ? `Stopped. ${out.stopped.messages} cancelled` : "Stopped");
                  }),
              })
            }
          >
            Stop everything now
          </button>
        </div>
      </section>

      <p className={styles.groupLabel}>The sequence</p>
      {!sequenceOn ? (
        <div className={`${r.note} ${r.noteBlue}`} data-review-legacy-note>
          Today’s single request is in use. Only review automation, the initial request’s delay and the Google review link change it. Everything else below is saved now and takes effect
          when you switch the staged sequence on.
        </div>
      ) : null}
      {REVIEW_STAGE_NUMBERS.map(stageCard)}

      <p className={styles.groupLabel}>Rules</p>
      <section className={styles.card} style={{ overflow: "hidden" }} data-review-rules>
        <div className={r.block}>
          <span className={r.label} id="review-hours">
            Sending hours (UK time)
          </span>
          <div className={r.inline} role="group" aria-labelledby="review-hours">
            <input aria-label="Earliest sending time" className={`${r.input} ${r.time}`} type="time" disabled={busy} value={s.sendFrom} onChange={(event) => patch((next) => void (next.sendFrom = event.target.value))} />
            <span className={r.unit}>to</span>
            <input aria-label="Latest sending time" className={`${r.input} ${r.time}`} type="time" disabled={busy} value={s.sendUntil} onChange={(event) => patch((next) => void (next.sendUntil = event.target.value))} />
          </div>
          <p className={r.small}>Anything due outside these hours waits until the next morning.</p>
        </div>
        <div className={r.block}>
          <div className={r.headRow} style={{ alignItems: "center" }}>
            <div className={r.headText}>
              <label className={r.cardTitle} style={{ margin: 0, fontSize: 16 }} htmlFor="review-cooldown">
                Repeat-customer cooldown
              </label>
              <p className={r.text}>No new request within this time of the last one. 0 switches it off</p>
            </div>
            <div className={r.inline}>
              <input
                id="review-cooldown"
                className={`${r.input} ${r.narrow}`}
                type="number"
                inputMode="numeric"
                min={0}
                max={overview.limits.cooldownMaxDays}
                step={1}
                disabled={busy}
                value={shown(s.cooldownDays)}
                onChange={(event) => patch((next) => void (next.cooldownDays = numberOrNaN(event.target.value)))}
              />
              <span className={r.unit}>days</span>
            </div>
          </div>
        </div>
        <div className={r.block}>
          <label className={r.label} style={{ marginBottom: 0 }} htmlFor="review-url">
            Google review link
          </label>
          {/* Grows to fit, so the whole link can be read on a phone. */}
          <AutoTextarea id="review-url" rows={1} singleLine link disabled={busy} value={draft.reviewUrl} onChange={(value) => setDraft({ ...draft, reviewUrl: value.replace(/\s+/g, "") })} />
          <p className={r.small}>The only place a review button can lead. Customers reach it through a tracked link that carries no details about them.</p>
        </div>
        <div className={r.block}>
          <div className={r.headRow} style={{ alignItems: "center" }}>
            <div className={r.headText}>
              <label className={r.cardTitle} style={{ margin: 0, fontSize: 16 }} htmlFor="review-cost">
                WhatsApp cost per message
              </label>
              <p className={r.text}>Used for the spend estimate only</p>
            </div>
            <div className={r.inline}>
              <span className={r.unit}>£</span>
              <input
                id="review-cost"
                className={`${r.input} ${r.narrow}`}
                type="number"
                inputMode="decimal"
                min={0}
                max={1}
                step={0.001}
                disabled={busy}
                value={shown(s.whatsappCostGbp)}
                onChange={(event) => patch((next) => void (next.whatsappCostGbp = numberOrNaN(event.target.value)))}
              />
            </div>
          </div>
        </div>
      </section>

      <p className={styles.groupLabel}>Booking form</p>
      <section className={styles.card} style={{ overflow: "hidden" }} data-review-booking-notice>
        <div className={r.block}>
          <div className={r.headRow}>
            <div className={r.headText}>
              <h3 className={r.cardTitle} style={{ margin: 0, fontSize: 16 }}>
                Review line on the booking form
              </h3>
              <p className={r.text}>Shows customers this line, with a tick box to say no, when they give their contact details.</p>
            </div>
            <Toggle
              checked={s.bookingNotice.enabled}
              label="Review line on the booking form"
              disabled={busy || (!noticeOnWebsite && !s.bookingNotice.enabled)}
              onChange={(value) => patch((next) => void (next.bookingNotice = { enabled: value, since: next.bookingNotice.since }))}
            />
          </div>
          {!noticeOnWebsite ? (
            <span className={`${styles.chip} ${styles.amber}`} style={{ alignSelf: "flex-start" }} data-review-notice-needs-approval>
              Not on the website yet
            </span>
          ) : null}
          <div className={`${r.note} ${r.noteGrey}`}>
            “{REVIEW_NOTICE_TEXT}”
            <br />☐ {REVIEW_NOTICE_OPT_OUT_LABEL}
          </div>
          <p className={r.small}>
            Reminders only go to customers who were shown this line and did not tick the box. Without it, customers get the initial request only. Switching it on changes the public booking
            forms and adds a paragraph to the privacy page.
            {noticeOnWebsite ? "" : " It is added to the website only once you have approved that wording, so this switch stays off until then, and until then reminders reach no one."}
          </p>
        </div>
      </section>

      <p className={styles.groupLabel}>Customers</p>
      <section className={styles.card} style={{ overflow: "hidden" }} data-review-customers>
        <button
          type="button"
          className={styles.row}
          disabled={!overview.available}
          onClick={() => {
            // Any toast still on screen is cleared first, so it cannot sit over the sheet's buttons.
            onToast("");
            void run(async () => {
              setPending((await reviewApi.pending(ownerKey)).items);
            });
          }}
        >
          <span className={styles.rowBody}>
            <span className={styles.rowTitle}>Pending reminders</span>
            <span className={styles.rowDetail} style={{ whiteSpace: "normal" }}>
              Waiting to be sent across all bookings
            </span>
          </span>
          <span className={`${r.count} ${overview.pending ? "" : r.countZero}`}>{overview.pending}</span>
          <ChevronIcon size={18} />
        </button>
        <button
          type="button"
          className={styles.row}
          disabled={!overview.available}
          onClick={() => {
            onToast("");
            void run(async () => {
              setSuppressed((await reviewApi.suppressions(ownerKey)).items);
            });
          }}
        >
          <span className={styles.rowBody}>
            <span className={styles.rowTitle}>Suppressed customers</span>
            <span className={styles.rowDetail} style={{ whiteSpace: "normal" }}>
              Never sent a review message
            </span>
          </span>
          <span className={`${r.count} ${r.countZero}`}>{overview.suppressed}</span>
          <ChevronIcon size={18} />
        </button>
        <div className={r.block}>
          <button
            type="button"
            className={styles.secondaryButton}
            style={{ minHeight: 48 }}
            disabled={busy || !overview.pending}
            onClick={() =>
              ask({
                title: "Cancel all pending reminders?",
                body: <>The {overview.pending} review message{overview.pending === 1 ? "" : "s"} waiting now are cancelled for good. Review automation stays on for journeys completed after this.</>,
                action: "Cancel them",
                danger: true,
                run: () =>
                  run(async () => {
                    const out = await reviewApi.cancelPending(ownerKey);
                    acceptKeepingEdits(out);
                    onToast(`${out.stopped.messages} message${out.stopped.messages === 1 ? "" : "s"} cancelled`);
                  }),
              })
            }
          >
            Cancel all pending reminders
          </button>
        </div>
      </section>

      <button type="button" className={`${styles.emeraldButton} ${r.wide}`} disabled={busy || !dirty || anyWordingProblem || anyDelayProblem || Boolean(initialProblem) || !overview.available} onClick={save} data-review-save>
        {busy ? "Saving…" : dirty ? "Save changes" : "No changes to save"}
      </button>
      {anyWordingProblem ? <p className={`${r.small} ${r.center}`}>The wording on the Messages tab needs a change before this can be saved.</p> : null}
      {anyDelayProblem ? <p className={`${r.small} ${r.center}`}>One of the “Send after completion” times needs a change before this can be saved.</p> : null}
      {initialProblem ? <p className={`${r.small} ${r.center}`}>The initial request’s channel needs a change before this can be saved.</p> : null}
      {!overview.available ? <p className={`${r.small} ${r.center}`}>Settings cannot be changed on the preview server.</p> : null}
      <button
        type="button"
        className={`${styles.linkButton} ${r.center}`}
        disabled={busy || !overview.available}
        onClick={() =>
          ask({
            title: "Restore the default settings?",
            body: (
              <>
                Timings, channels, sending hours, the cooldown, the email fallback and all message wording go back to the defaults. The on/off switches, the booking-form line and the review link
                stay as they are.{dirty ? " Your unsaved changes on this screen are thrown away." : ""}
              </>
            ),
            action: "Restore defaults",
            run: () =>
              run(async () => {
                accept(await reviewApi.restoreDefaults(ownerKey));
                onToast("Defaults restored");
              }),
          })
        }
      >
        Restore default settings
      </button>
      <p className={`${r.small} ${r.center}`}>
        Settings are saved and enforced on the server.
        {overview.settings.updatedAt ? (
          <>
            <br />
            Last changed {reviewDateTime(overview.settings.updatedAt)}
          </>
        ) : null}
      </p>
    </>
  );

  /* ---------------- Messages tab ---------------- */
  const messageChannel = s.stages[messageStage].channel;
  const wording = s.wording.email[messageStage];
  const problems = wordingProblems[messageStage];
  const previewHtml = buildReviewSequenceEmail({ stage: messageStage, wording, customerName: "Sarah", token: REVIEW_TEST_TOKEN }).html;
  const setWording = (field: keyof ReviewEmailWording, value: string) => patch((next) => void (next.wording.email[messageStage][field] = value));
  const field = (key: keyof ReviewEmailWording, label: string, multiline = false) => (
    <div>
      <label className={r.label} htmlFor={`review-wording-${key}`}>
        {label}
      </label>
      <AutoTextarea id={`review-wording-${key}`} rows={multiline ? 6 : 1} singleLine={!multiline} disabled={busy} value={wording[key]} onChange={(value) => setWording(key, value)} />
      {(problems[key] ?? []).map((problem) => (
        <p key={problem} className={r.problem} role="alert">
          {problem}
        </p>
      ))}
    </div>
  );

  const messagesTab = (
    <>
      {error ? (
        <div className={`${r.note} ${r.noteRed}`} role="alert" data-review-error>
          {error}
        </div>
      ) : null}
      <div className={styles.filterRow} role="group" aria-label="Which message">
        {REVIEW_STAGE_NUMBERS.map((n) => (
          <button key={n} type="button" className={`${styles.filter} ${messageStage === n ? styles.filterActive : ""}`} aria-pressed={messageStage === n} onClick={() => setMessageStage(n)}>
            {n} · {s.stages[n].channel === "email" ? "Email" : "WhatsApp"}
          </button>
        ))}
      </div>

      {messageChannel === "whatsapp" ? (
        <section className={styles.card} style={{ overflow: "hidden" }} data-review-whatsapp-message>
          <div className={r.block}>
            <div className={r.headRow}>
              <div className={r.headText}>
                <p className={r.eyebrow}>
                  Stage {messageStage} · {overview.stageLabels[messageStage]}
                </p>
                <h2 className={r.cardTitle}>WhatsApp message</h2>
              </div>
              <span className={`${styles.chip} ${templateApproved ? styles.green : overview.whatsapp.status === "rejected" ? styles.red : styles.amber}`} data-review-template-status={overview.whatsapp.status}>
                {templateApproved ? "Approved" : templateWaiting ? "With Meta" : templateNotSent ? "Not sent to Meta" : overview.whatsapp.status === "rejected" ? "Rejected by Meta" : "Not approved"}
              </span>
            </div>
            <div className={r.waWrap}>
              <div className={r.waBubble}>
                <WhatsAppBanner url={overview.whatsapp.bannerUrl} />
                <p className={r.waBody}>{overview.whatsapp.body.replace("{{1}}", "Sarah")}</p>
                <div className={r.waButton}>{overview.whatsapp.button}</div>
              </div>
            </div>
            <p className={r.small}>
              Template {overview.whatsapp.template}: {templateLabel}. WhatsApp wording is fixed by Meta’s approval, so it cannot be edited here: a change to the words means a new approval. The
              banner picture is sent with each message.{" "}
              {templateApproved
                ? ""
                : overview.whatsapp.status === "rejected"
                  ? "Meta rejected this wording, so it has to change before it can be sent again. Until then this message goes by email instead, where it can."
                  : templateWaiting
                    ? `Meta is reviewing the wording and a sample of the banner.${noticeActive ? " Until it decides, this message goes by email instead." : ""}`
                    : "They go to Meta only when you send them."}
            </p>
            {templateNotSent ? (
              <button
                type="button"
                className={styles.primaryButton}
                disabled={busy || !overview.available}
                data-review-submit-template
                onClick={() =>
                  ask({
                    title: "Send the reminder to Meta for approval?",
                    body: (
                      <>
                        Meta reviews the wording and the banner picture shown here. Sending them costs nothing and no customer receives anything. Once Meta approves, each WhatsApp reminder
                        costs about {pounds(overview.settings.whatsappCostGbp, 3)}, and reminders stay off until you switch them on.
                      </>
                    ),
                    action: "Send to Meta",
                    run: () =>
                      run(async () => {
                        const out = await reviewApi.submitTemplate(ownerKey);
                        acceptKeepingEdits(out);
                        onToast(out.submit.status === "not_submitted" ? "Not sent to Meta" : out.submit.detail.startsWith("Already") ? "Already with Meta" : "Sent to Meta");
                      }),
                  })
                }
              >
                Send to Meta for approval
              </button>
            ) : null}
            <button
              type="button"
              className={`${styles.secondaryButton} ${r.dimWhenDisabled}`}
              style={{ minHeight: 48 }}
              data-review-test-whatsapp
              disabled={busy || !templateApproved || !overview.testWhatsAppReady || !overview.whatsappTemplatesEnabled || !overview.available}
              onClick={() =>
                ask({
                  title: "Send a test WhatsApp?",
                  body: <>This sends the real reminder to your own mobile. Meta charges for it like any other reminder (about {pounds(overview.settings.whatsappCostGbp, 3)}). Test taps are not counted.</>,
                  action: "Send the test",
                  run: () =>
                    run(async () => {
                      const out = await reviewApi.testWhatsApp(ownerKey);
                      onToast(out.ok ? "Test WhatsApp sent" : "Test not sent");
                      if (!out.ok) setError(out.error || "The test WhatsApp was not sent.");
                    }),
                })
              }
            >
              Send test WhatsApp to my mobile
            </button>
            {!templateApproved ? (
              <p className={r.small}>A test can be sent once Meta has approved the reminder.</p>
            ) : !overview.whatsappTemplatesEnabled ? (
              <p className={r.small}>WhatsApp template messages are switched off for the business, so a test cannot be sent.</p>
            ) : !overview.testWhatsAppReady ? (
              <p className={r.small}>Your own mobile number is not saved on the server, so a test has nowhere to go.</p>
            ) : null}
          </div>
        </section>
      ) : null}

      <section className={styles.card} style={{ overflow: "hidden" }} data-review-email-wording>
        <div className={r.block}>
          <div className={r.headRow}>
            <div className={r.headText}>
              <p className={r.eyebrow}>
                Stage {messageStage} · {overview.stageLabels[messageStage]}
              </p>
              <h2 className={r.cardTitle}>{messageChannel === "whatsapp" ? "Email used when WhatsApp can’t be" : "Email wording"}</h2>
            </div>
            <span className={`${styles.chip} ${dirty ? styles.amber : styles.green}`}>{dirty ? "Not saved" : "Saved"}</span>
          </div>
          {field("subject", "Subject")}
          {field("heading", "Heading")}
          {field("message", "Message", true)}
          <p className={r.small}>
            Write {"{First Name}"} where the customer’s first name should go (anywhere except the button). Leave a blank line between paragraphs.
          </p>
          {field("button", "Button")}
          {field("closing", "Closing line")}
          <p className={r.small}>The review button, “I’ve already left a review” and “Stop review reminders” are always included and cannot be removed.{messageStage === 3 ? " The final reminder always says it is the final one." : ""}</p>
        </div>
        <div className={r.block}>
          {Object.keys(problems).length === 0 ? (
            <p className={`${r.note} ${r.noteGreen}`} data-review-wording-ok>
              Wording check passed: no star rating asked for, no reward offered.
            </p>
          ) : (
            <p className={`${r.note} ${r.noteRed}`} data-review-wording-problem>
              The wording needs a change before it can be saved. See the notes under the boxes above.
            </p>
          )}
        </div>
      </section>

      <section className={`${styles.card} ${styles.cardPad}`} style={{ display: "flex", flexDirection: "column", gap: 12 }} data-review-email-preview>
        <div className={r.headText}>
          <p className={r.eyebrow}>Live preview</p>
          <h2 className={r.cardTitle}>As the customer sees it</h2>
        </div>
        <div className={r.phone}>
          <PreviewFrame html={previewHtml} />
        </div>
      </section>

      <button
        type="button"
        className={`${styles.secondaryButton} ${r.dimWhenDisabled}`}
        style={{ minHeight: 52, fontSize: 16 }}
        disabled={busy || dirty || !overview.emailCentre.on || !overview.available}
        onClick={() =>
          run(async () => {
            const out = await reviewApi.testEmail(ownerKey, messageStage);
            onToast(out.ok ? "Test email sent" : "Test not sent");
            if (!out.ok) setError(out.error || "The test email was not sent.");
          })
        }
        data-review-test-email
      >
        Send test email
      </button>
      <p className={`${r.small} ${r.center}`}>
        Goes to bookings@myairporttaxini.co.uk only, marked TEST. Test clicks are not counted.
        {!overview.available ? " Tests are sent from the live system only." : dirty ? " Save the wording first, so the test matches what customers would get." : ""}
      </p>
      <button type="button" className={`${styles.emeraldButton} ${r.wide}`} disabled={busy || !dirty || anyWordingProblem || anyDelayProblem} onClick={save}>
        {busy ? "Saving…" : dirty ? "Save wording" : "No changes to save"}
      </button>
    </>
  );

  /* ---------------- Results tab ---------------- */
  const rep = report?.report;
  const google = report?.google;
  const rate = (clicks: number, sent: number) => (sent ? `${((clicks / sent) * 100).toFixed(1)}%` : "–");
  const resultsTab = (
    <>
      <div className={styles.filterRow} role="group" aria-label="Period">
        {([7, 30, 90] as const).map((days) => (
          <button
            key={days}
            type="button"
            className={`${styles.filter} ${period.kind === "days" && period.days === days ? styles.filterActive : ""}`}
            aria-pressed={period.kind === "days" && period.days === days}
            onClick={() => setPeriod({ kind: "days", days })}
          >
            {days} days
          </button>
        ))}
        <button
          type="button"
          className={`${styles.filter} ${period.kind === "custom" ? styles.filterActive : ""}`}
          aria-pressed={period.kind === "custom"}
          onClick={() => setPeriod(period.kind === "custom" ? period : { kind: "custom", from: "", to: "" })}
        >
          Custom
        </button>
      </div>
      {period.kind === "custom" ? (
        <section className={`${styles.card} ${styles.cardPad}`}>
          <div className={r.inline} style={{ flexWrap: "wrap" }}>
            <input aria-label="From date" className={r.input} style={{ flex: 1, minWidth: 150 }} type="date" value={period.from} onChange={(event) => setPeriod({ ...period, from: event.target.value })} />
            <span className={r.unit}>to</span>
            <input aria-label="To date" className={r.input} style={{ flex: 1, minWidth: 150 }} type="date" value={period.to} onChange={(event) => setPeriod({ ...period, to: event.target.value })} />
          </div>
        </section>
      ) : null}
      {!overview.available ? <div className={`${r.note} ${r.noteBlue}`}>Figures are kept on the live system only.</div> : null}
      {reportError ? <div className={`${r.note} ${r.noteRed}`}>{reportError}</div> : null}
      {period.kind === "custom" && (!period.from || !period.to) ? <p className={styles.empty}>Choose a start date and an end date.</p> : null}
      {!sequenceOn && overview.available ? (
        <div className={`${r.note} ${r.noteBlue}`}>The staged sequence is not switched on, so there is nothing to count yet. Today’s single request is not included in these figures.</div>
      ) : null}

      {rep ? (
        <>
          <div className={r.tiles} data-review-tiles>
            <Tile label="Eligible completed bookings" value={rep.eligibleBookings} />
            <Tile label="Unique review link clicks" value={rep.uniqueClicks} note="Clicks, not reviews" />
            <Tile label="Initial emails sent" value={rep.initialEmailsSent} />
            <Tile label="WhatsApp reminders sent" value={rep.whatsappRemindersSent} />
            <Tile label="Final emails sent" value={rep.finalEmailsSent} />
            <Tile label="Email fallback messages" value={rep.emailFallbacks} />
            <Tile label="Pending reminders" value={rep.pendingNow} note="Waiting now" />
            <Tile label="Cancelled reminders" value={rep.cancelledMessages} note="Messages that were waiting" />
            <Tile label="Customer opt-outs" value={rep.optOuts.total} />
            <Tile label="Delivery failures" value={rep.deliveryFailures.permanent + rep.deliveryFailures.temporary} />
            <Tile label="Estimated WhatsApp spend" value={pounds(rep.whatsapp.spendGbp)} note={`${rep.whatsapp.delivered} delivered × ${pounds(rep.whatsapp.costGbp, 3)}`} />
          </div>

          <section className={`${styles.card} ${styles.cardPad}`} style={{ display: "flex", flexDirection: "column", gap: 12 }} data-review-click-through>
            <div className={r.headText}>
              <p className={r.eyebrow}>By stage and channel</p>
              <h2 className={r.cardTitle}>Click-through</h2>
            </div>
            {rep.rows.length ? (
              <table className={r.table}>
                <thead>
                  <tr>
                    <th scope="col">Stage</th>
                    <th scope="col">Sent</th>
                    <th scope="col">Clicks</th>
                    <th scope="col">Rate</th>
                  </tr>
                </thead>
                <tbody>
                  {rep.rows.map((row) => (
                    <tr key={`${row.stage}-${row.via}-${row.fallback}`}>
                      <td>
                        {row.stage} · {row.via === "email" ? (row.fallback ? "Email fallback" : "Email") : "WhatsApp"}
                      </td>
                      <td>{row.sent}</td>
                      <td>{row.clicks}</td>
                      <td>{rate(row.clicks, row.sent)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className={r.text}>Nothing sent in this period.</p>
            )}
            <p className={r.small}>
              Cost per WhatsApp click {rep.whatsapp.costPerClickGbp === null ? "–" : pounds(rep.whatsapp.costPerClickGbp)} · per click overall{" "}
              {rep.costPerClickOverallGbp === null ? "–" : pounds(rep.costPerClickOverallGbp)}
              {rep.suspectedAutomatedHits ? ` · ${rep.suspectedAutomatedHits} link visit${rep.suspectedAutomatedHits === 1 ? "" : "s"} that looked like email security scanners left out` : ""}
            </p>
          </section>

          <section className={styles.card} style={{ overflow: "hidden" }} data-review-stopped>
            <div className={r.block} style={{ gap: 2 }}>
              <p className={r.eyebrow}>Stopped before the last message</p>
              <h2 className={r.cardTitle}>Why sequences stopped</h2>
            </div>
            {rep.stopped.length ? (
              rep.stopped.map((item) => (
                <div key={item.reason} className={r.listRow}>
                  <span>{item.label}</span>
                  <span>{item.count}</span>
                </div>
              ))
            ) : (
              <p className={styles.empty}>None in this period.</p>
            )}
          </section>

          {rep.notStarted.length ? (
            <section className={styles.card} style={{ overflow: "hidden" }} data-review-not-started-list>
              <div className={r.block} style={{ gap: 2 }}>
                <p className={r.eyebrow}>Completed journeys with no request</p>
                <h2 className={r.cardTitle}>Why nothing was sent</h2>
              </div>
              {rep.notStarted.map((item) => (
                <div key={item.reason} className={r.listRow}>
                  <span>{item.label}</span>
                  <span>{item.count}</span>
                </div>
              ))}
            </section>
          ) : null}

          <section className={`${styles.card} ${styles.cardPad}`} style={{ display: "flex", flexDirection: "column", gap: 10 }} data-review-google-count>
            <div className={r.headRow}>
              <div className={r.headText}>
                <p className={r.eyebrow}>From Google, once a day</p>
                <h2 className={r.cardTitle}>Actual Google reviews</h2>
              </div>
              {google?.change !== null && google?.change !== undefined ? (
                <span className={`${styles.chip} ${google.change > 0 ? styles.green : styles.grey}`}>
                  {google.change > 0 ? "+" : ""}
                  {google.change} since {shortDay(google.atStart?.date)}
                </span>
              ) : null}
            </div>
            {google?.latest ? (
              <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
                <span className={r.big}>{google.latest.count}</span>
                <span>
                  <span className={r.stepTitle} style={{ display: "block" }}>
                    reviews{typeof google.latest.rating === "number" ? ` · rated ${google.latest.rating.toFixed(1)}` : ""}
                  </span>
                  <span className={r.stepLine} style={{ display: "block" }}>
                    {google.atStart && google.atStart.date !== google.latest.date ? `${google.atStart.count} on ${shortDay(google.atStart.date)}` : `Counted on ${shortDay(google.latest.date)}`}
                  </span>
                </span>
              </div>
            ) : (
              <p className={r.text}>No count saved yet. It is kept once a day while the staged sequence is on.</p>
            )}
            <p className={r.small}>Google does not say who left a review, so this count is never matched to a click or a customer.</p>
          </section>
        </>
      ) : overview.available && !reportError && !(period.kind === "custom" && (!period.from || !period.to)) ? (
        <p className={styles.empty}>Loading the figures…</p>
      ) : null}

      {recent && recent.length ? (
        <section className={styles.card} style={{ overflow: "hidden" }} data-review-recent>
          <div className={r.block} style={{ gap: 2 }}>
            <p className={r.eyebrow}>Latest bookings</p>
            <h2 className={r.cardTitle}>Review request history</h2>
          </div>
          {recent.map((seq) => (
            <button key={seq.id} type="button" className={styles.row} onClick={() => setHistory(seq)}>
              <span className={styles.rowBody}>
                <span className={styles.rowTitle}>
                  {seq.firstName}
                  {seq.ref ? ` · ${seq.ref}` : ""}
                </span>
                <span className={styles.rowDetail} style={{ whiteSpace: "normal" }}>
                  Completed {reviewDateTime(seq.completedAt)}
                  {seq.status === "ended" ? ` · ${(seq.endReasonLabel ?? "ended").toLowerCase()}` : ""}
                </span>
              </span>
              <span className={`${styles.chip} ${seq.click ? styles.green : seq.status === "active" ? styles.blue : styles.grey}`}>{seq.click ? "Clicked" : seq.status === "active" ? "Active" : "Ended"}</span>
              <ChevronIcon size={18} />
            </button>
          ))}
        </section>
      ) : null}
    </>
  );

  return (
    <>
      <Header onBack={leave} tab={tab} onTab={setTab} />
      <main className={styles.main} style={dirty ? { paddingBottom: 132 } : undefined} data-owner-reviews-screen data-review-tab={tab} data-review-unsaved={dirty ? "1" : "0"}>
        {/* One wrapper, so the customer site's own spacing for page sections does not reach these cards. */}
        <div className={r.stack}>{tab === "settings" ? settingsTab : tab === "messages" ? messagesTab : resultsTab}</div>
      </main>

      {dirty ? (
        <div className={styles.stickyFooter} data-review-unsaved-bar>
          <div className={`${styles.stickyFooterInner} ${r.unsavedBar}`}>
            <span className={r.unsavedText} role="status">
              {!overview.available ? "Cannot be saved on the preview server" : anyWordingProblem || anyDelayProblem || initialProblem ? "Changes not saved: one needs fixing first" : "Changes not saved"}
            </span>
            <button type="button" className={styles.secondaryButton} style={{ minHeight: 48 }} disabled={busy} onClick={discard} data-review-discard>
              Discard
            </button>
            <button type="button" className={styles.emeraldButton} style={{ minHeight: 48 }} disabled={busy || anyWordingProblem || anyDelayProblem || Boolean(initialProblem) || !overview.available} onClick={save} data-review-save-bar>
              {busy ? "Saving…" : "Save"}
            </button>
          </div>
        </div>
      ) : null}

      {pending ? (
        <Sheet title="Pending reminders" onClose={() => setPending(null)}>
          {pending.length === 0 ? <p className={r.text}>Nothing is waiting to be sent.</p> : null}
          <div>
            {pending.map((item) => (
              <div key={`${item.id}-${item.stage}`} className={r.sheetRow} style={{ cursor: "default" }}>
                <span className={r.sheetRowBody}>
                  <span className={r.sheetRowTitle}>
                    {item.firstName}
                    {item.ref ? ` · ${item.ref}` : ""}
                  </span>
                  <span className={r.sheetRowDetail}>
                    {reviewStageTitle(item.stage, item.channel)} · due {reviewDateTime(item.dueAt)}
                  </span>
                </span>
              </div>
            ))}
          </div>
          <p className={r.small}>Each one is checked again just before it is sent, and held until the sending hours open.</p>
        </Sheet>
      ) : null}

      {suppressed ? (
        <Sheet title="Suppressed customers" onClose={() => setSuppressed(null)}>
          {error ? (
            <p className={`${r.note} ${r.noteRed}`} role="alert">
              {error}
            </p>
          ) : null}
          <p className={r.text}>These customers are never sent a review message, whatever they book.</p>
          <div>
            {suppressed.map((item) => (
              <div key={item.key} className={r.sheetRow} style={{ cursor: "default" }}>
                <span className={r.sheetRowBody}>
                  <span className={r.sheetRowTitle}>{item.label}</span>
                  <span className={r.sheetRowDetail}>
                    {item.note} · {reviewDateTime(item.at)}
                  </span>
                </span>
                <button
                  type="button"
                  className={styles.linkButton}
                  style={{ minHeight: 44 }}
                  disabled={busy}
                  onClick={() =>
                    run(async () => {
                      const out = await reviewApi.unsuppress(ownerKey, item.key);
                      setSuppressed(out.items);
                      setOverview((current) => (current ? { ...current, suppressed: out.items.length } : current));
                    })
                  }
                >
                  Remove
                </button>
              </div>
            ))}
          </div>
          <div style={{ display: "grid", gap: 8 }}>
            <label className={r.label} style={{ marginBottom: 0 }} htmlFor="review-suppress-value">
              Add a customer (email address or mobile number)
            </label>
            <input id="review-suppress-value" className={r.input} type="text" autoComplete="off" value={suppressValue} onChange={(event) => setSuppressValue(event.target.value)} />
            <label className={r.label} style={{ marginBottom: 0 }} htmlFor="review-suppress-note">
              Reason (for your own reference)
            </label>
            <input id="review-suppress-note" className={r.input} type="text" autoComplete="off" value={suppressNote} onChange={(event) => setSuppressNote(event.target.value)} />
            <button
              type="button"
              className={styles.primaryButton}
              disabled={busy || !suppressValue.trim() || !suppressNote.trim()}
              onClick={() =>
                run(async () => {
                  const out = await reviewApi.suppress(ownerKey, suppressValue, suppressNote);
                  setSuppressed(out.items);
                  setOverview((current) => (current ? { ...current, suppressed: out.items.length } : current));
                  setSuppressValue("");
                  setSuppressNote("");
                  onToast("Customer suppressed");
                })
              }
            >
              Never send them a review message
            </button>
          </div>
          <div style={{ display: "grid", gap: 8, borderTop: "1px solid #dce3ec", paddingTop: 14 }} data-review-opt-out-undo>
            <label className={r.label} style={{ marginBottom: 0 }} htmlFor="review-opt-out-value">
              A customer who opted out wants review requests again (their email address or mobile number)
            </label>
            <input id="review-opt-out-value" className={r.input} type="text" autoComplete="off" value={optOutValue} onChange={(event) => setOptOutValue(event.target.value)} />
            <button
              type="button"
              className={styles.secondaryButton}
              style={{ minHeight: 48 }}
              disabled={busy || !optOutValue.trim()}
              onClick={() =>
                ask({
                  title: "Remove their opt-out?",
                  body: (
                    <>
                      Only do this if the customer has asked you to. They can then be sent review requests after later bookings. A reply of STOP on WhatsApp, a marketing unsubscribe and a spam
                      complaint are kept separately and still apply.
                    </>
                  ),
                  action: "Remove their opt-out",
                  run: () =>
                    run(async () => {
                      await reviewApi.undoOptOut(ownerKey, optOutValue);
                      setOptOutValue("");
                      onToast("Opt-out removed");
                    }),
                })
              }
            >
              Remove their opt-out
            </button>
          </div>
        </Sheet>
      ) : null}

      {history ? (
        <Sheet title={`${history.firstName}${history.ref ? ` · ${history.ref}` : ""}`} onClose={() => setHistory(null)}>
          <OwnerReviewHistory
            ownerKey={ownerKey}
            paymentReference={history.id}
            initial={history}
            cancelReasons={overview.cancelReasons}
            bare
            onToast={onToast}
            onChanged={(next) => {
              setHistory(next);
              setRecent((current) => (current ? current.map((seq) => (seq.id === next.id ? next : seq)) : current));
            }}
          />
        </Sheet>
      ) : null}

      {/* Last, so it is drawn above any sheet it was opened from. */}
      {confirm ? (
        <div className={styles.overlay} role="dialog" aria-modal="true" aria-label={confirm.title} onClick={() => setConfirm(null)}>
          <div className={styles.sheet} onClick={(event) => event.stopPropagation()}>
            <span className={styles.grabber} aria-hidden="true" />
            <h2 className={r.sheetTitle}>{confirm.title}</h2>
            <p className={r.text} style={{ fontSize: 15 }}>
              {confirm.body}
            </p>
            <button
              type="button"
              className={confirm.danger ? r.dangerWide : styles.primaryButton}
              disabled={busy}
              onClick={() => {
                const action = confirm.run;
                setConfirm(null);
                void action();
              }}
              data-review-confirm
            >
              {confirm.action}
            </button>
            <button type="button" className={styles.secondaryButton} style={{ minHeight: 48 }} onClick={() => setConfirm(null)}>
              Not now
            </button>
          </div>
        </div>
      ) : null}
    </>
  );
}

/** A text box that is always as tall as its words, so nothing is hidden on a phone. */
function AutoTextarea({
  id,
  value,
  rows,
  singleLine,
  link,
  disabled,
  onChange,
}: {
  id: string;
  value: string;
  rows: number;
  /** One paragraph only: a pressed Return becomes a space. */
  singleLine?: boolean;
  /** A web address: no spell-check or capitals, and it may break anywhere. */
  link?: boolean;
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + 2}px`;
  }, [value]);
  return (
    <textarea
      ref={ref}
      id={id}
      className={`${r.textarea} ${r.auto} ${link ? r.link : ""}`}
      rows={rows}
      disabled={disabled}
      value={value}
      {...(link ? { inputMode: "url" as const, autoComplete: "off", autoCapitalize: "none", spellCheck: false } : {})}
      onChange={(event) => onChange(singleLine ? event.target.value.replace(/[\r\n]+/g, " ") : event.target.value)}
    />
  );
}

/**
 * The real email template, shown as a picture of the email: no scripts can run in it and its links
 * are taken out, so a tap in the preview does nothing. Sized to the email's own height.
 */
function PreviewFrame({ html }: { html: string }) {
  const [shownHtml, setShownHtml] = useState(html);
  const [height, setHeight] = useState(560);
  useEffect(() => {
    const timer = setTimeout(() => setShownHtml(html), 250);
    return () => clearTimeout(timer);
  }, [html]);
  return (
    <iframe
      className={r.frame}
      style={{ height }}
      title="Email preview"
      sandbox="allow-same-origin"
      srcDoc={shownHtml.replace(/ href="[^"]*"/g, "")}
      onLoad={(event) => {
        const frame = event.currentTarget;
        const doc = frame.contentDocument;
        if (!doc) return;
        // A page is never shorter than its window, so measure with the frame collapsed:
        // otherwise a short email keeps the height of the longer one shown before it.
        frame.style.height = "0px";
        const next = Math.min(1600, Math.max(360, doc.documentElement.scrollHeight));
        frame.style.height = `${next}px`;
        setHeight(next);
      }}
    />
  );
}

/** The reminder's banner picture. Until the site carries the file, a plain box stands in for it. */
function WhatsAppBanner({ url }: { url: string }) {
  const [missing, setMissing] = useState(false);
  if (missing || !url) return <div className={r.waBanner}>Banner picture</div>;
  // eslint-disable-next-line @next/next/no-img-element -- a plain picture from the site's own public folder
  return <img className={r.waBannerImage} src={url} alt="Banner: My Airport Taxi NI, Review us on Google" onError={() => setMissing(true)} />;
}

function shortDay(ymd: string | undefined): string {
  if (!ymd) return "";
  const date = new Date(`${ymd}T12:00:00Z`);
  return Number.isNaN(date.getTime()) ? ymd : date.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "Europe/London" });
}

function Tile({ label, value, note }: { label: string; value: number | string; note?: string }) {
  return (
    <div className={r.tile}>
      <span className={r.tileLabel}>{label}</span>
      <span className={r.tileValue}>{value}</span>
      {note ? <span className={r.tileNote}>{note}</span> : null}
    </div>
  );
}

function Header({ onBack, tab, onTab }: { onBack: () => void; tab: Tab; onTab: (tab: Tab) => void }) {
  return (
    <div data-owner-mobile-header className={styles.pageHeader}>
      <div className={styles.backRow}>
        <button type="button" className={styles.backButton} onClick={onBack}>
          <BackIcon size={24} />
          More
        </button>
      </div>
      <div style={{ padding: "0 4px" }}>
        <h1 className={styles.pageTitle}>Google reviews</h1>
        <p className={r.sub}>Review requests after completed journeys</p>
      </div>
      <div className={styles.segmented} role="tablist" aria-label="Google reviews sections">
        {(["settings", "messages", "results"] as Tab[]).map((key) => (
          <button key={key} type="button" role="tab" aria-selected={tab === key} className={`${styles.segment} ${tab === key ? styles.segmentActive : ""}`} onClick={() => onTab(key)}>
            {key === "settings" ? "Settings" : key === "messages" ? "Messages" : "Results"}
          </button>
        ))}
      </div>
    </div>
  );
}
