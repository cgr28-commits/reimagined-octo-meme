"use client";

/**
 * "Assign to me" (#1411), in the Owner Dashboard only: the owner takes one of his own unassigned journeys. He is already
 * signed in here, so the owner key is never used on the Driver App (owner decision, 1 Jan 2027; review of #1464).
 */
import { useRef, useState } from "react";
import styles from "./OwnerAssignToMePanel.module.css";
import { assignJourneyToMe, fetchSelfAssignJobs, SelfAssignError, type SelfAssignJob, type SelfAssignList } from "@/lib/owner-self-assign-api";

const pounds = (pence: number) => `£${(pence / 100).toFixed(2)}`;

function whenLabel(job: SelfAssignJob): string {
  const date = new Date(`${job.tripDate}T12:00:00Z`);
  const day = Number.isNaN(date.getTime())
    ? job.tripDate
    : date.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
  return `${day}, ${job.tripTime}`;
}

const CUSTOMER_TOLD: Record<string, string> = {
  sent: " The customer has been sent your driver details.",
  queued: " Your driver details are on their way to the customer.",
  already_sent: " The customer already had your driver details.",
  no_customer_email: " There is no customer email on this booking, so check they have your details.",
  send_failed: " The email with your driver details couldn't be sent to the customer, so please contact them.",
};

export default function OwnerAssignToMePanel({ ownerKey, onAssigned }: { ownerKey: string; onAssigned?: () => void }) {
  const [list, setList] = useState<SelfAssignList | null>(null);
  const [profileKey, setProfileKey] = useState("");
  const [loading, setLoading] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  /** Set at once, before the button is redrawn, so a fast double tap sends one request. */
  const sending = useRef(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    setLoading(true);
    setError(null);
    try {
      const next = await fetchSelfAssignJobs(ownerKey);
      setList(next);
      setProfileKey((current) => (next.profiles.some((p) => p.profileKey === current) ? current : next.profiles[0]?.profileKey ?? ""));
    } catch (e) {
      setList(null);
      setError(
        e instanceof SelfAssignError && e.status === 401
          ? "Your owner sign-in has ended. Please sign in again."
          : "Your unassigned jobs couldn't be loaded. Please try again.",
      );
    } finally {
      setLoading(false);
    }
  }

  async function take(job: SelfAssignJob) {
    if (sending.current) return;
    sending.current = true;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const result = await assignJourneyToMe(ownerKey, { token: job.token, profileKey, expectedFarePence: job.farePence! });
      setNotice(`${whenLabel(job)} is now your job.${CUSTOMER_TOLD[result.customerDetails] ?? ""}`);
      setConfirming(null);
      onAssigned?.();
      await load();
    } catch (e) {
      const definite = e instanceof SelfAssignError && e.status >= 400 && e.status < 500;
      setConfirming(null);
      // Show what the server has now, then say what happened.
      await load();
      setError(definite ? (e as Error).message : "We couldn't confirm that. Check below whether the job is yours before trying again.");
    } finally {
      sending.current = false;
      setSaving(false);
    }
  }

  const me = list?.profiles.find((p) => p.profileKey === profileKey);
  const available = list?.jobs.filter((j) => j.state === "available") ?? [];
  const mine = list?.jobs.filter((j) => j.state === "mine") ?? [];
  const blocked = list?.jobs.filter((j) => j.state === "blocked") ?? [];

  const details = (job: SelfAssignJob) => (
    <div className={styles.details}>
      <p className={styles.strong}>{whenLabel(job)}</p>
      <p className={styles.body}>{`${job.pickupLabel} → ${job.dropoffLabel}`}</p>
      <p className={styles.small}>
        {job.customerName}
        {job.returnBooking ? ` · ${job.journeyLeg === "return" ? "Return" : "Outbound"} journey` : ""}
      </p>
    </div>
  );

  return (
    <section aria-labelledby="assign-to-me-heading" className={styles.panel} data-assign-to-me>
      <div className={styles.head}>
        <div className={styles.details}>
          <h2 id="assign-to-me-heading" className={styles.title}>Assign jobs to yourself</h2>
          <p className={styles.small}>Jobs you take appear in My Jobs in the driver app.</p>
        </div>
        <button type="button" className={styles.plain} onClick={() => void load()} disabled={loading || saving}>
          {loading ? "Loading…" : list ? "Refresh" : "Show unassigned jobs"}
        </button>
      </div>

      <div aria-live="polite">
        {notice ? <p className={styles.notice}>{notice}</p> : null}
        {error ? <p className={styles.error}>{error}</p> : null}
      </div>

      {list && !list.profiles.length ? (
        <p className={styles.notice}>
          You need a complete driver profile of your own first: name, email, mobile and car, with the same email or mobile as your owner profile.
        </p>
      ) : null}

      {list && list.profiles.length > 1 ? (
        <label className={styles.pick}>
          Your driver profile
          <select className={styles.select} value={profileKey} onChange={(e) => setProfileKey(e.target.value)} disabled={saving}>
            {list.profiles.map((p) => (
              <option key={p.profileKey} value={p.profileKey}>{`${p.displayName}, ${p.vehicle}, ${p.registration}`}</option>
            ))}
          </select>
        </label>
      ) : null}

      {list && me ? (
        <ul className={styles.list}>
          {available.map((job) => (
            <li key={job.token} className={styles.job}>
              <div className={styles.jobTop}>
                {details(job)}
                <p className={styles.fare}>{pounds(job.farePence!)}</p>
              </div>
              {confirming === job.token ? (
                <div className={styles.confirm}>
                  <p className={styles.strong}>Assign this journey to yourself?</p>
                  <ul className={`${styles.points} ${styles.body}`}>
                    <li>{`Driver: ${me.displayName}, ${me.vehicle}, ${me.registration}`}</li>
                    <li>{`Full fare of ${pounds(job.farePence!)} recorded as your own work. Nothing is charged or paid out.`}</li>
                    {job.bookingCashDue ? <li>{`£${job.bookingCashDue.toFixed(2)} cash is still due on this booking.`}</li> : null}
                    <li>The customer gets your name, mobile and car details, unless they already have them.</li>
                  </ul>
                  <div className={styles.actions}>
                    <button type="button" className={styles.main} onClick={() => void take(job)} disabled={saving}>
                      {saving ? "Assigning…" : "Yes, assign to me"}
                    </button>
                    <button type="button" className={styles.plain} onClick={() => setConfirming(null)} disabled={saving}>Cancel</button>
                  </div>
                </div>
              ) : (
                <button type="button" className={styles.main} onClick={() => setConfirming(job.token)} disabled={saving || loading}>Assign to me</button>
              )}
            </li>
          ))}
          {!available.length ? <li className={styles.body}>{`No unassigned jobs you can take in the next ${list.daysAhead} days.`}</li> : null}
        </ul>
      ) : null}

      {mine.length ? (
        <details className={styles.more}>
          <summary>{`Already yours (${mine.length})`}</summary>
          <ul className={styles.list}>
            {mine.map((job) => (
              <li key={job.token} className={styles.job}>
                {details(job)}
                {job.recordedFarePence ? (
                  <p className={styles.body}>
                    {`Your own work: ${pounds(job.farePence ?? job.recordedFarePence)}`}
                    {job.farePence && job.farePence !== job.recordedFarePence ? ` (was ${pounds(job.recordedFarePence)} when you took it)` : ""}
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      {blocked.length ? (
        <details className={styles.more}>
          <summary>{`Can't be taken here (${blocked.length})`}</summary>
          <ul className={styles.list}>
            {blocked.map((job) => (
              <li key={job.token} className={styles.job}>
                {details(job)}
                <p className={styles.body}>{job.reason}</p>
                {job.estimatedSplit && job.farePence ? <p className={styles.small}>{`As a guide only, half the booking is ${pounds(job.farePence)}.`}</p> : null}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}
