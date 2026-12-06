"use client";

/**
 * Owner Dashboard → More → Belfast events → "Automatic weekly updates".
 * Switch the weekly events automation on or off, check for this week's list now, and see the last
 * runs and the change log. Research is done by the owner's Claude scheduled task at no extra cost.
 * Uses the dashboard owner key (header only).
 */

import { useCallback, useEffect, useState } from "react";
import { BelfastEventsApiError, fetchEventsAutomation, postEventsAutomation, type EventsAutomationStatus } from "@/lib/belfast-events-api";

const card = "w-full min-w-0 rounded-2xl border border-white/10 bg-white/[0.03] p-4";
const primaryButton = "min-h-11 w-full min-w-0 rounded-xl bg-emerald px-4 py-2.5 text-sm font-semibold text-navy disabled:opacity-60 sm:w-auto";
const secondaryButton = "min-h-11 w-full min-w-0 rounded-xl border border-white/20 px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-60 sm:w-auto";

const STEP_LABELS: Record<string, string> = { verify: "Checking official pages", apply: "Updating the Events page" };
const STATE_LABELS: Record<string, string> = {
  completed: "Completed",
  "completed-with-errors": "Completed with some errors",
  failed: "Could not run (nothing changed)",
  stopped: "Stopped by you",
};
const ACTION_LABELS: Record<string, string> = {
  create: "Added",
  update: "Updated",
  "hide-cancelled": "Cancelled and hidden",
  "roll-forward": "Moved to next performance",
  "run-started": "Update started",
  "run-finished": "Update finished",
  settings: "Settings changed",
  "check-requested": "Check now requested",
  "stop-requested": "Stop requested",
};

function when(iso?: string): string {
  if (!iso) return "";
  return new Date(iso).toLocaleString("en-GB", { timeZone: "Europe/London", weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

export default function OwnerEventsAutomationCard({ ownerKey }: { ownerKey: string }) {
  const [status, setStatus] = useState<EventsAutomationStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [open, setOpen] = useState(false);

  const load = useCallback(async () => {
    try {
      const s = await fetchEventsAutomation(ownerKey);
      setStatus(s);
      setError("");
    } catch (e) {
      setError(e instanceof BelfastEventsApiError ? e.message : "Could not load automatic updates.");
    }
  }, [ownerKey]);

  useEffect(() => {
    void load();
  }, [load]);

  async function act(body: Parameters<typeof postEventsAutomation>[1], done: string) {
    setBusy(true);
    setNotice("");
    setError("");
    try {
      const r = await postEventsAutomation(ownerKey, body);
      setNotice(r.message ?? done);
      await load();
    } catch (e) {
      setError(e instanceof BelfastEventsApiError ? e.message : "Something went wrong. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  if (!status) {
    return error ? <p className="text-sm text-red-300" role="alert">{error}</p> : null;
  }
  const s = status.settings;
  const last = status.runs[0];

  return (
    <section className={card} aria-labelledby="evauto-title" data-events-automation>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="evauto-title" className="text-base font-bold text-white">Automatic weekly updates</h2>
        <span className={`rounded-full px-2.5 py-1 text-xs font-semibold ${status.active && s.enabled ? "bg-emerald/20 text-emerald" : "bg-white/10 text-white/70"}`}>
          {!status.active ? "Not switched on for this site yet" : s.enabled ? "On" : "Off"}
        </span>
      </div>
      <p className="mt-2 text-sm text-white/70">
        Every Monday your Claude scheduled task looks for Belfast and Dublin events in the next eight weeks and sends the list to the website. The website checks each one again on the official venue or organiser page before publishing it here. Your own events are never changed. You get a summary email after each update. No extra cost.
      </p>
      {status.run ? (
        <p className="mt-3 rounded-xl border border-emerald/30 bg-emerald/10 p-3 text-sm text-white">
          Updating now: {STEP_LABELS[status.run.step] ?? status.run.step}
          {status.run.step === "verify" ? ` (${status.run.checked} of ${status.run.total})` : ""} · started {when(status.run.startedAt)}
        </p>
      ) : status.checkRequested ? (
        <p className="mt-3 rounded-xl border border-white/15 bg-white/5 p-3 text-sm text-white">Checking within 5 minutes…</p>
      ) : null}
      {last ? (
        <p className="mt-3 text-sm text-white/75">
          Last update {when(last.finishedAt ?? last.startedAt)}: <strong className="text-white">{STATE_LABELS[last.state] ?? last.state}</strong> — {last.created.length} added, {last.updated.length} updated, {last.hidden.length} cancelled. Upcoming now: {last.upcoming.belfast} Belfast, {last.upcoming.dublin} Dublin.
        </p>
      ) : (
        <p className="mt-3 text-sm text-white/75">No weekly update has been applied yet.</p>
      )}
      {status.feed.lastError ? <p className="mt-2 text-sm text-amber-200">Latest check: {status.feed.lastError}.</p> : null}

      <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:items-center">
        <label className="flex min-h-11 items-center gap-3 text-sm font-semibold text-white">
          <input
            type="checkbox"
            className="h-5 w-5 accent-[#2FBF4A]"
            checked={s.enabled}
            disabled={busy}
            onChange={(e) => void act({ action: "save-settings", enabled: e.target.checked }, e.target.checked ? "Automatic updates switched on." : "Automatic updates switched off.")}
          />
          Publish the weekly list automatically
        </label>
      </div>
      <div className="mt-3 flex flex-col gap-2 sm:flex-row">
        {status.run ? (
          <button type="button" className={secondaryButton} disabled={busy} onClick={() => void act({ action: "stop-run" }, "The update will stop. Nothing more will change.")}>
            Stop this update
          </button>
        ) : (
          <button type="button" className={primaryButton} disabled={busy || !status.active || status.checkRequested} onClick={() => void act({ action: "check-now" }, "The website will check within 5 minutes.")}>
            Check for this week’s list now
          </button>
        )}
        <button type="button" className={secondaryButton} onClick={() => setOpen((o) => !o)} aria-expanded={open}>
          {open ? "Hide details" : "Last runs and change log"}
        </button>
      </div>
      {notice ? <p className="mt-3 text-sm text-emerald" role="status">{notice}</p> : null}
      {error ? <p className="mt-3 text-sm text-red-300" role="alert">{error}</p> : null}

      {open ? (
        <div className="mt-4 space-y-4">
          {last && (last.unverified.length || last.ownerReview.length || last.errors.length) ? (
            <div>
              <h3 className="text-sm font-semibold uppercase tracking-wider text-white/50">Last run notes</h3>
              <ul className="mt-2 space-y-1 text-sm text-white/75">
                {last.ownerReview.map((r) => (
                  <li key={`r-${r.title}`}>Your event “{r.title}”: {r.note} (not changed)</li>
                ))}
                {last.unverified.slice(0, 30).map((u, i) => (
                  <li key={`u-${i}`}>Skipped “{u.title}”: {u.reason}</li>
                ))}
                {last.errors.map((e, i) => (
                  <li key={`e-${i}`} className="text-red-200">{e}</li>
                ))}
              </ul>
            </div>
          ) : null}
          <div>
            <h3 className="text-sm font-semibold uppercase tracking-wider text-white/50">Change log</h3>
            {status.audit.length === 0 ? <p className="mt-2 text-sm text-white/60">No automatic changes yet.</p> : null}
            <ul className="mt-2 space-y-1 text-sm text-white/75">
              {status.audit.map((a, i) => (
                <li key={`${a.at}-${i}`}>
                  <span className="text-white/50">{when(a.at)}</span> · {ACTION_LABELS[a.action] ?? a.action}
                  {a.after?.title ? `: ${a.after.title}` : a.eventId && !a.action.startsWith("run") ? `: ${a.eventId}` : ""}
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}
    </section>
  );
}
