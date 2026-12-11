"use client";

/**
 * More → Flight Tracking: customer flights added to the dedicated "Flight Tracking" calendar so
 * Flighty can import them. Shows each flight, whether it is in the calendar, the last good sync,
 * any error, a Sync now button and the on/off switch. Never changes a booking or a customer message.
 */
import { useCallback, useEffect, useState, type CSSProperties } from "react";
import styles from "./OwnerMobile.module.css";
import { BackIcon } from "./OwnerMobileIcons";
import { ownerFlightTracking, type FlightTrackingRow, type FlightTrackingView } from "@/lib/flight-tracking-api";

const note: CSSProperties = { margin: 0, fontSize: 13, color: "#5B6B80", lineHeight: 1.45 };

function when(iso: string | null): string {
  if (!iso) return "Not yet";
  return new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
}

function arrival(row: FlightTrackingRow): string {
  if (row.scheduledArrivalLocal) {
    const [date, time] = row.scheduledArrivalLocal.split(" ");
    const day = new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
    return `${day}, ${time}`;
  }
  if (row.scheduledArrivalUtc) return when(row.scheduledArrivalUtc);
  return new Date(`${row.date}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
}

const CHIP: Record<FlightTrackingRow["status"], string> = {
  synced: styles.green,
  pending: styles.amber,
  error: styles.red,
  lookup_failed: styles.red,
  waiting: styles.blue,
};

export default function OwnerFlightTrackingScreen({ ownerKey, onBack, onToast }: { ownerKey: string; onBack: () => void; onToast: (t: string) => void }) {
  const [view, setView] = useState<FlightTrackingView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      setView(await ownerFlightTracking.get(ownerKey));
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load Flight Tracking.");
    }
  }, [ownerKey]);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 30_000);
    return () => window.clearInterval(timer);
  }, [load]);

  async function run(fn: () => Promise<FlightTrackingView>) {
    setBusy(true);
    setError("");
    try {
      const next = await fn();
      setView(next);
      if (next.message) onToast(next.message);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong.");
    } finally {
      setBusy(false);
    }
  }

  const on = view?.enabled === true;

  return (
    <>
      <div data-owner-mobile-header className={styles.pageHeader}>
        <div className={styles.backRow}>
          <button type="button" className={styles.backButton} onClick={onBack}>
            <BackIcon size={24} />
            More
          </button>
        </div>
        <div className={styles.pageTitleRow}>
          <h1 className={styles.pageTitle}>Flight Tracking</h1>
        </div>
      </div>
      <main className={styles.main} style={{ gap: 14 }} data-owner-flight-tracking>
        {error ? <div className={`${styles.notice} ${styles.red}`}>{error}</div> : null}

        <section className={styles.card} style={{ overflow: "hidden" }}>
          <div className={styles.row} style={{ cursor: "default" }}>
            <span className={styles.rowBody}>
              <span className={styles.rowTitle} style={{ fontWeight: 700, whiteSpace: "normal" }}>
                Add customer flights for Flighty
              </span>
              <span style={{ display: "block", marginTop: 4, ...note }}>
                Adds each customer&apos;s flight to the “{view?.calendarName ?? "Flight Tracking"}” calendar so Flighty can import it. Flights only: no names,
                numbers or addresses.
              </span>
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={on}
              aria-label="Flight Tracking"
              disabled={busy || !view}
              onClick={() => run(() => ownerFlightTracking.setEnabled(ownerKey, !on))}
              style={{ width: 60, height: 36, borderRadius: 999, border: 0, background: on ? "#2FBF4A" : "#C9D2DE", position: "relative", flexShrink: 0, cursor: "pointer" }}
            >
              <span style={{ position: "absolute", top: 3, left: on ? 27 : 3, width: 30, height: 30, borderRadius: 999, background: "#fff", boxShadow: "0 1px 3px rgba(7,28,56,0.25)", transition: "left 150ms" }} />
            </button>
          </div>
        </section>

        {view ? (
          <section className={`${styles.card} ${styles.cardPad}`} style={{ display: "grid", gap: 10 }}>
            <h2 className={styles.sectionTitle}>Sync</h2>
            <div style={{ display: "grid", gap: 4, fontSize: 15, color: "#071C38" }}>
              <span>
                <strong>Last successful sync:</strong> {when(view.lastSuccessAt)}
              </span>
              <span>
                <strong>In calendar:</strong> {view.counts.synced}
              </span>
              <span>
                <strong>Need attention:</strong> {view.counts.needsAttention}
              </span>
              <span>
                <strong>Too early to add:</strong> {view.counts.waiting}
              </span>
            </div>
            {view.lastError ? (
              <div className={`${styles.notice} ${styles.red}`} style={{ margin: 0 }}>
                Last error ({when(view.lastErrorAt)}): {view.lastError}
              </div>
            ) : null}
            {!view.calendarReady && on ? <div className={`${styles.notice} ${styles.amber}`} style={{ margin: 0 }}>{view.calendarProblem}</div> : null}
            <button type="button" className={styles.primaryButton} disabled={busy || !on} onClick={() => run(() => ownerFlightTracking.retry(ownerKey))}>
              {busy ? "Syncing…" : "Sync now / retry failed"}
            </button>
            {!on ? <p style={note}>Switch Flight Tracking on to start. Upcoming confirmed bookings are added automatically.</p> : null}
          </section>
        ) : null}

        <section className={styles.card} style={{ overflow: "hidden" }}>
          <h2 className={styles.sectionTitle} style={{ padding: "14px 16px 6px" }}>
            Flights
          </h2>
          {view && view.rows.length === 0 ? (
            <p style={{ ...note, padding: "4px 16px 16px" }}>No upcoming airport pickups with a flight number yet.</p>
          ) : null}
          {view?.rows.map((row) => (
            <div key={row.identity} className={styles.row} style={{ cursor: "default", alignItems: "flex-start" }} data-flight-row={row.flightNumber}>
              <span className={styles.rowBody}>
                <span className={styles.rowTitle} style={{ fontWeight: 800, whiteSpace: "normal" }}>
                  {row.flightNumber}
                  {row.departureIata ? ` · ${row.departureIata} → ${row.arrivalAirportCode}` : ` · to ${row.arrivalAirportCode}`}
                </span>
                <span className={styles.rowDetail} style={{ whiteSpace: "normal" }}>
                  Arrives {row.arrivalAirportName} · {arrival(row)}
                  {row.bookings > 1 ? ` · ${row.bookings} bookings on this flight` : ""}
                </span>
                {row.status === "synced" ? (
                  <span className={styles.rowDetail} style={{ whiteSpace: "normal" }}>
                    Last synced {when(row.lastSuccessAt)}
                  </span>
                ) : null}
                {row.error ? (
                  <span style={{ display: "block", marginTop: 4, fontSize: 13, color: "#B42318", lineHeight: 1.4 }}>{row.error}</span>
                ) : null}
                {row.warning ? <span style={{ display: "block", marginTop: 4, ...note }}>Couldn&apos;t re-confirm: {row.warning}</span> : null}
              </span>
              <span className={`${styles.chip} ${CHIP[row.status]}`}>{row.statusLabel}</span>
            </div>
          ))}
        </section>

        <section className={`${styles.card} ${styles.cardPad}`} style={{ display: "grid", gap: 6 }}>
          <h2 className={styles.sectionTitle}>Getting it into Flighty</h2>
          <p style={note}>
            Flighty only reads calendars in the iPhone Calendar app. Add your Google account to iPhone Settings → Calendar → Accounts, tick the Flight
            Tracking calendar at calendar.google.com/calendar/syncselect, then in Flighty open Settings → Calendar Sync and choose it. Flighty needs Pro, and
            checks about every 30 minutes. Leave Flighty&apos;s calendar export off for this calendar, so flights aren&apos;t duplicated.
          </p>
          <p style={note}>
            If a booking is cancelled, its flight is removed from the calendar (unless another booking is on the same flight). Flighty&apos;s help pages don&apos;t
            say it removes the flight it already imported, so delete it in Flighty yourself (swipe left in My Flights).
          </p>
        </section>
      </main>
    </>
  );
}
