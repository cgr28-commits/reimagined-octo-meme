"use client";

/**
 * "Assign to me" in the Driver App (#1411). Rendered only when this phone already holds the owner's own sign-in, so
 * an ordinary driver never sees it. The server checks the owner key again on every request.
 */
import { useState } from "react";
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

export default function OwnerAssignToMePanel({ ownerKey, driverName, onAssigned }: { ownerKey: string; driverName: string | null; onAssigned: () => void }) {
  const [list, setList] = useState<SelfAssignList | null>(null);
  const [profileKey, setProfileKey] = useState("");
  const [loading, setLoading] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    setLoading(true);
    setError(null);
    try {
      const next = await fetchSelfAssignJobs(ownerKey);
      setList(next);
      setProfileKey((current) => {
        if (next.profiles.some((p) => p.profileKey === current)) return current;
        const same = next.profiles.find((p) => p.displayName.trim().toLowerCase() === (driverName ?? "").trim().toLowerCase());
        return (same ?? next.profiles[0])?.profileKey ?? "";
      });
    } catch (e) {
      setList(null);
      setError(
        e instanceof SelfAssignError && e.status === 401
          ? "Your owner sign-in on this phone has ended. Sign in to the Owner Dashboard again."
          : "Your unassigned jobs couldn't be loaded. Please try again.",
      );
    } finally {
      setLoading(false);
    }
  }

  async function take(job: SelfAssignJob) {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const result = await assignJourneyToMe(ownerKey, { token: job.token, profileKey, expectedFarePence: job.farePence! });
      setNotice(`${whenLabel(job)} is now your job.${CUSTOMER_TOLD[result.customerDetails] ?? ""}`);
      setConfirming(null);
      onAssigned();
      await load();
    } catch (e) {
      const definite = e instanceof SelfAssignError && e.status >= 400 && e.status < 500;
      setConfirming(null);
      // Show what the server has now, then say what happened.
      await load();
      setError(definite ? (e as Error).message : "We couldn't confirm that. Check below whether the job is yours before trying again.");
    } finally {
      setSaving(false);
    }
  }

  const me = list?.profiles.find((p) => p.profileKey === profileKey);
  const available = list?.jobs.filter((j) => j.state === "available") ?? [];
  const mine = list?.jobs.filter((j) => j.state === "mine") ?? [];
  const blocked = list?.jobs.filter((j) => j.state === "blocked") ?? [];
  const button = "min-h-11 rounded-xl px-5 py-2.5 text-sm font-bold transition-colors disabled:opacity-60";

  const details = (job: SelfAssignJob) => (
    <>
      <p className="font-semibold text-white">{whenLabel(job)}</p>
      <p className="mt-1 break-words text-sm text-white/75">
        {job.pickupLabel} <span aria-hidden="true">→</span>
        <span className="sr-only"> to </span> {job.dropoffLabel}
      </p>
      <p className="mt-1 text-sm text-white/60">
        {job.customerName}
        {job.returnBooking ? ` · ${job.journeyLeg === "return" ? "Return" : "Outbound"} journey` : ""}
      </p>
    </>
  );

  return (
    <section aria-labelledby="assign-to-me-heading" className="mb-8 rounded-2xl border border-emerald/35 bg-emerald/5 p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-semibold uppercase tracking-wider text-emerald">Only you can see this</p>
          <h2 id="assign-to-me-heading" className="mt-1 text-lg font-bold text-white">Your unassigned jobs</h2>
        </div>
        <button type="button" onClick={() => void load()} disabled={loading || saving} className={`${button} border border-emerald/50 text-white hover:bg-emerald/10`}>
          {loading ? "Loading…" : list ? "Refresh" : "Show jobs"}
        </button>
      </div>

      <div aria-live="polite">
        {notice ? <p className="mt-4 rounded-xl border border-emerald/40 bg-emerald/10 px-4 py-3 text-sm text-white">{notice}</p> : null}
        {error ? <p className="mt-4 rounded-xl border border-red-400/30 bg-red-500/10 px-4 py-3 text-sm text-white">{error}</p> : null}
      </div>

      {list && !list.profiles.length ? (
        <p className="mt-4 text-sm text-white/80">
          You need a complete driver profile of your own first: name, email, mobile and car, with the same email or mobile as your owner profile. Set it up in the Owner Dashboard.
        </p>
      ) : null}

      {list && list.profiles.length > 1 ? (
        <label className="mt-4 block text-sm text-white/70">
          Your driver profile
          <select value={profileKey} onChange={(e) => setProfileKey(e.target.value)} disabled={saving} className="mt-1 min-h-11 w-full rounded-xl border border-white/15 bg-navy px-3 py-2 text-base text-white">
            {list.profiles.map((p) => (
              <option key={p.profileKey} value={p.profileKey}>{`${p.displayName}, ${p.vehicle}, ${p.registration}`}</option>
            ))}
          </select>
        </label>
      ) : null}

      {list && me ? (
        <ul className="mt-4 space-y-3">
          {available.map((job) => (
            <li key={job.token} className="rounded-xl border border-white/10 bg-navy/60 p-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">{details(job)}</div>
                <p className="shrink-0 text-lg font-bold text-white">{pounds(job.farePence!)}</p>
              </div>
              {confirming === job.token ? (
                <div className="mt-4 rounded-xl border border-emerald/40 bg-emerald/10 p-4">
                  <p className="font-semibold text-white">Assign this journey to yourself?</p>
                  <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-white/80">
                    <li>{`Driver: ${me.displayName}, ${me.vehicle}, ${me.registration}`}</li>
                    <li>{`Full fare of ${pounds(job.farePence!)} recorded as your own work. Nothing is charged or paid out.`}</li>
                    {job.bookingCashDue ? <li>{`£${job.bookingCashDue.toFixed(2)} cash is still due on this booking.`}</li> : null}
                    <li>The customer gets your name, mobile and car details, unless they already have them.</li>
                  </ul>
                  <div className="mt-4 flex flex-wrap gap-3">
                    <button type="button" onClick={() => void take(job)} disabled={saving} className={`${button} bg-emerald text-navy hover:bg-emerald/90`}>
                      {saving ? "Assigning…" : "Yes, assign to me"}
                    </button>
                    <button type="button" onClick={() => setConfirming(null)} disabled={saving} className={`${button} border border-white/20 text-white hover:border-white/40`}>
                      Cancel
                    </button>
                  </div>
                </div>
              ) : (
                <button type="button" onClick={() => setConfirming(job.token)} disabled={saving || loading} className={`${button} mt-4 w-full bg-emerald text-navy hover:bg-emerald/90 sm:w-auto`}>
                  Assign to me
                </button>
              )}
            </li>
          ))}
          {!available.length ? <li className="text-sm text-white/70">{`No unassigned jobs you can take in the next ${list.daysAhead} days.`}</li> : null}
        </ul>
      ) : null}

      {mine.length ? (
        <details className="mt-4">
          <summary className="min-h-11 cursor-pointer py-2.5 text-sm font-semibold text-white">{`Already yours (${mine.length})`}</summary>
          <ul className="space-y-3">
            {mine.map((job) => (
              <li key={job.token} className="rounded-xl border border-white/10 p-4">
                {details(job)}
                {job.recordedFarePence ? (
                  <p className="mt-2 text-sm text-white/80">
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
        <details className="mt-2">
          <summary className="min-h-11 cursor-pointer py-2.5 text-sm font-semibold text-white">{`Can't be taken here (${blocked.length})`}</summary>
          <ul className="space-y-3">
            {blocked.map((job) => (
              <li key={job.token} className="rounded-xl border border-white/10 p-4">
                {details(job)}
                <p className="mt-2 text-sm text-white/80">{job.reason}</p>
                {job.estimatedSplit && job.farePence ? <p className="mt-1 text-sm text-white/60">{`As a guide only, half the booking is ${pounds(job.farePence)}.`}</p> : null}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}
