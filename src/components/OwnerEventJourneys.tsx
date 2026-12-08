"use client";

/**
 * Owner Dashboard → Event & Business Class → a Concerts & Events request.
 *
 * Shows each journey of the request in full (its own route, date and time) and, once the
 * booking is paid, the driver job behind each journey: who it is assigned to and how far it has
 * got. Read-only: drivers are assigned and journeys are progressed in Jobs, one journey at a time.
 *
 * Kept in its own file so the shared Event & Business Class panel gains one line only.
 * Golf and Business Class requests render nothing here.
 */
import { useEffect, useState } from "react";
import { eventJourneyAfterMidnightNote, eventJourneysOfJourney } from "../../shared/event-journeys";
import { formatUkDate } from "../../shared/uk-time";
import { fetchOwnerBespokeRequest, newIdempotencyKey, postOwnerBespokeAction, type BespokeOwnerView, type OwnerEventJob } from "@/lib/bespoke-quote-api";

const card = "w-full min-w-0 max-w-full rounded-2xl border border-white/10 bg-white/[0.03] p-4";
const sectionTitle = "text-xs font-semibold uppercase tracking-wider text-white/50";

const JOURNEY_STATUS_LABELS: Record<string, string> = {
  idle: "Not started",
  tracking: "Driver on the way",
  arrived_pickup: "Driver at pickup",
  en_route: "On the journey",
  arrived_destination: "Arrived",
  completed: "Completed",
};
const ASSIGNMENT_LABELS: Record<string, string> = { pending: "waiting for the driver to accept", accepted: "accepted", declined: "declined" };

export default function OwnerEventJourneys({ ownerKey, request }: { ownerKey: string; request: BespokeOwnerView }) {
  const isEvent = request.category === "event" && !request.golf;
  const booked = request.status === "CONFIRMED" || request.status === "PAID";
  const [jobs, setJobs] = useState<OwnerEventJob[] | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [retryMessage, setRetryMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [refetch, setRefetch] = useState(0);

  // Paid but the driver jobs were not created: the system retries on its own, and this retries now.
  // Safe to press more than once: it only creates what is missing.
  const retryBooking = async () => {
    setRetrying(true);
    setRetryMessage(null);
    try {
      await postOwnerBespokeAction(ownerKey, { reference: request.reference, expectedVersion: request.version, idempotencyKey: newIdempotencyKey(), action: { type: "retry_booking" } });
      setRetryMessage({ ok: true, text: "Driver jobs created and the booking confirmed. Reopen the request to see its new status." });
      setRefetch((n) => n + 1);
    } catch (e) {
      setRetryMessage({ ok: false, text: e instanceof Error ? e.message : "The jobs could not be created yet. It will keep retrying." });
    } finally {
      setRetrying(false);
    }
  };

  // Job lines exist only once the booking is paid; refreshed whenever the request changes.
  useEffect(() => {
    if (!isEvent || !booked) {
      setJobs(null);
      return;
    }
    let cancelled = false;
    fetchOwnerBespokeRequest(ownerKey, request.reference)
      .then((data) => {
        if (!cancelled) setJobs(data.eventJobs ?? []);
      })
      .catch(() => {
        if (!cancelled) setJobs([]);
      });
    return () => {
      cancelled = true;
    };
  }, [isEvent, booked, ownerKey, request.reference, request.version, refetch]);

  if (!isEvent) return null;
  const j = request.journey;
  const journeys = eventJourneysOfJourney(j);
  const jobFor = (n: number) => jobs?.find((x) => x.number === n);

  return (
    <section className={card} data-owner-event-journeys>
      <p className={sectionTitle}>{journeys.length > 1 ? `Journeys (${journeys.length}) — each is its own driver job` : "Journey details"}</p>
      <ol className="mt-2 space-y-3 text-sm text-white/85">
        {journeys.map((journey) => {
          const job = jobFor(journey.number);
          const note = eventJourneyAfterMidnightNote(journey);
          return (
            <li key={journey.number} data-owner-event-journey={journey.number} className="rounded-xl border border-white/10 p-3">
              <p className="font-semibold text-white">
                Journey {journey.number}
                {journeys.length > 1 ? ` of ${journeys.length}` : ""} — {journey.label}
              </p>
              <p className="mt-1">
                {formatUkDate(job?.date ?? journey.date)} at {job?.time ?? journey.time}
              </p>
              {note ? (
                <p className="mt-1">
                  <span className="inline-block rounded-md border border-amber-300/40 bg-amber-400/10 px-2 py-0.5 text-xs font-semibold text-amber-100" data-owner-event-after-midnight>
                    {note}
                  </span>
                </p>
              ) : null}
              <p className="mt-1 break-words">
                {job?.pickup ?? journey.pickup} <span aria-hidden="true">→</span> {job?.destination ?? journey.destination}
              </p>
              {job ? (
                <p className="mt-2 text-xs text-white/70" data-owner-event-job>
                  {job.cancelled
                    ? "Job cancelled."
                    : `Driver: ${job.driverName ? `${job.driverName}${job.assignmentStatus && ASSIGNMENT_LABELS[job.assignmentStatus] ? ` (${ASSIGNMENT_LABELS[job.assignmentStatus]})` : ""}` : "not assigned yet"} · ${JOURNEY_STATUS_LABELS[job.journeyStatus ?? "idle"] ?? "Not started"} · ${job.inCalendar ? "in the calendar" : "not in the calendar"}`}
                  {job.jobCreated ? "" : " · job not created yet"}
                </p>
              ) : null}
            </li>
          );
        })}
      </ol>
      <dl className="mt-3 space-y-1 text-sm text-white/85">
        {j.serviceLegs?.length ? (
          <div className="grid grid-cols-[7rem_1fr] gap-2">
            <dt className="text-white/50">Asked for</dt>
            <dd className="min-w-0 break-words">{j.serviceLegs.map((l) => (l === "to_event" ? "Transport to the event" : "Collection from the event")).join(" + ")}</dd>
          </div>
        ) : null}
        {j.pickupKind || j.destinationKind ? (
          <div className="grid grid-cols-[7rem_1fr] gap-2">
            <dt className="text-white/50">Place types</dt>
            <dd className="min-w-0 break-words">{`Pickup: ${j.pickupKind ?? "address"} · Destination: ${j.destinationKind ?? "address"}`}</dd>
          </div>
        ) : null}
      </dl>
      {request.status === "PAID" ? (
        <div className="mt-3 rounded-xl border border-amber-300/30 bg-amber-400/10 p-3 text-sm text-amber-100" data-owner-event-booking-pending>
          <p>Paid, but the driver job{journeys.length > 1 ? "s are" : " is"} not all created yet. The system retries automatically and emails you if it keeps failing.</p>
          <button
            type="button"
            disabled={retrying}
            onClick={() => void retryBooking()}
            className="mt-2 min-h-11 rounded-xl bg-emerald px-4 text-sm font-semibold text-[#071C38] disabled:opacity-60"
          >
            {retrying ? "Retrying…" : "Retry creating the jobs now"}
          </button>
        </div>
      ) : null}
      {retryMessage ? (
        <p role={retryMessage.ok ? "status" : "alert"} className={`mt-2 text-sm ${retryMessage.ok ? "text-emerald" : "text-red-200"}`}>
          {retryMessage.text}
        </p>
      ) : null}
      {journeys.length > 1 ? (
        <p className="mt-3 text-xs leading-relaxed text-white/60">
          One quotation and one payment cover both journeys. After payment each journey appears in Jobs on its own date, so you can assign a different driver to each and
          update each one separately. To cancel or refund, use the main booking (journey 1): it closes both journeys together.
        </p>
      ) : null}
    </section>
  );
}
