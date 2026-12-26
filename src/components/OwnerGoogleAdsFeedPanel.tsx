"use client";

/**
 * Owner dashboard: the daily booking file Google Ads collects (Goals → Conversions → Uploads →
 * Schedules → HTTPS). Shows the address, username and password to paste into Google Ads.
 */
import { useCallback, useEffect, useState } from "react";
import { ownerInboxFetch } from "@/lib/owner-inbox-api";

type FeedInfo = {
  url: string;
  username: string;
  password: string;
  conversionName: string;
  lookbackDays: number;
  rows: number;
  bookings?: { paymentReference: string; paidAt: string; value: number; currency: string }[];
  lastFetchedAt: string | null;
};

function paidAtLabel(value: string): string {
  const time = new Date(value.replace(" ", "T").replace("+0000", "Z"));
  return Number.isNaN(time.getTime())
    ? value
    : time.toLocaleString("en-GB", { timeZone: "Europe/London", dateStyle: "medium", timeStyle: "short" });
}

function CopyRow({ label, value, secret }: { label: string; value: string; secret?: boolean }) {
  const [shown, setShown] = useState(!secret);
  const [copied, setCopied] = useState(false);
  return (
    <div className="rounded-xl border border-white/10 bg-white/5 p-3">
      <p className="text-xs font-semibold uppercase tracking-wide text-white/55">{label}</p>
      <div className="mt-1 flex flex-wrap items-center gap-2">
        <code className="min-w-0 flex-1 break-all text-sm text-white">{shown ? value : "••••••••••••"}</code>
        {secret ? (
          <button
            type="button"
            onClick={() => setShown((v) => !v)}
            className="rounded-lg border border-white/20 px-3 py-1.5 text-xs font-semibold text-white/80"
          >
            {shown ? "Hide" : "Show"}
          </button>
        ) : null}
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard?.writeText(value).then(() => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1500);
            });
          }}
          className="rounded-lg bg-emerald px-3 py-1.5 text-xs font-bold text-navy"
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
    </div>
  );
}

type SpendInfo = { connected: boolean; lastReportAt: string | null; script: string };

function AdSpendSetup({ ownerKey }: { ownerKey: string }) {
  const [spend, setSpend] = useState<SpendInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    ownerInboxFetch<SpendInfo>(ownerKey, "/owner/ads-spend")
      .then(setSpend)
      .catch((err) => setError(err instanceof Error ? err.message : "Could not load ad spend setup"));
  }, [ownerKey]);

  return (
    <section className="space-y-3 rounded-2xl border border-white/10 bg-navy-light/40 p-4 text-white sm:p-5">
      <div>
        <h2 className="text-lg font-bold">Google Ads spend on Money</h2>
        <p className="mt-1 text-sm leading-relaxed text-white/75">
          Shows what you spend on Google Ads today, this week and this month next to your earnings. A small script in
          your Google Ads account sends the totals here every hour.
        </p>
      </div>
      {error ? <p className="rounded-xl bg-red-500/15 p-3 text-sm text-red-200">{error}</p> : null}
      {spend ? (
        <>
          <p className="text-sm text-white/80">
            {spend.connected && spend.lastReportAt
              ? `Connected — last update ${new Date(spend.lastReportAt).toLocaleString("en-GB", {
                  timeZone: "Europe/London",
                  dateStyle: "medium",
                  timeStyle: "short",
                })}.`
              : "Not connected yet."}
          </p>
          <ol className="list-decimal space-y-1 pl-5 text-sm text-white/80">
            <li>On a computer, open Google Ads → Tools → Bulk actions → Scripts.</li>
            <li>Click +, then New script. Delete what is in the box.</li>
            <li>Click Copy script below and paste it in. Name it “Dashboard spend”.</li>
            <li>Click Authorise and allow it, then Preview — it should say “Sent … days: HTTP 200”.</li>
            <li>Save, then set Frequency to Hourly.</li>
          </ol>
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard?.writeText(spend.script).then(() => {
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1500);
              });
            }}
            className="rounded-lg bg-emerald px-4 py-2 text-sm font-bold text-navy"
          >
            {copied ? "Copied" : "Copy script"}
          </button>
        </>
      ) : !error ? (
        <p className="text-sm text-white/70">Loading…</p>
      ) : null}
    </section>
  );
}

function OwnerGoogleAdsUploadSection({ ownerKey }: { ownerKey: string }) {
  const [info, setInfo] = useState<FeedInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    async (rotate = false) => {
      setBusy(true);
      setError(null);
      try {
        const next = rotate
          ? await ownerInboxFetch<FeedInfo>(ownerKey, "/owner/ads-feed/rotate", {})
          : await ownerInboxFetch<FeedInfo>(ownerKey, "/owner/ads-feed");
        setInfo(next);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not load the Google Ads file");
      } finally {
        setBusy(false);
      }
    },
    [ownerKey],
  );

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <section className="space-y-4 rounded-2xl border border-white/10 bg-navy-light/40 p-4 text-white sm:p-5">
      <div>
        <h2 className="text-lg font-bold">Google Ads booking upload</h2>
        <p className="mt-1 text-sm leading-relaxed text-white/75">
          Google Ads collects this file once a day and counts paid bookings from customers who clicked an ad and
          accepted cookies. It is recorded under the conversion action{" "}
          <strong>{info?.conversionName ?? "PAID BOOKING-SERVER"}</strong>.
        </p>
      </div>

      {error ? <p className="rounded-xl bg-red-500/15 p-3 text-sm text-red-200">{error}</p> : null}

      {info ? (
        <>
          <CopyRow label="File address (HTTPS)" value={info.url} />
          <CopyRow label="Username" value={info.username} />
          <CopyRow label="Password" value={info.password} secret />
          <p className="text-sm text-white/75">
            Bookings in the file now: <strong>{info.rows}</strong> (last {info.lookbackDays} days).{" "}
            {info.lastFetchedAt
              ? `Google Ads last collected it ${new Date(info.lastFetchedAt).toLocaleString("en-GB", {
                  timeZone: "Europe/London",
                  dateStyle: "medium",
                  timeStyle: "short",
                })}.`
              : "Google Ads has not collected it yet."}
          </p>
          {info.bookings && info.bookings.length > 0 ? (
            <div className="rounded-xl border border-white/10 bg-white/5 p-3">
              <p className="text-xs font-semibold uppercase tracking-wide text-white/55">Bookings sent to Google Ads</p>
              <ul className="mt-2 divide-y divide-white/10 text-sm">
                {info.bookings.map((booking) => (
                  <li key={booking.paymentReference} className="flex flex-wrap items-center justify-between gap-2 py-2">
                    <span>
                      <span className="font-semibold text-white">{booking.paymentReference}</span>
                      <span className="block text-xs text-white/60">Paid {paidAtLabel(booking.paidAt)}</span>
                    </span>
                    <span className="font-semibold text-emerald">
                      {booking.currency === "GBP" ? "£" : `${booking.currency} `}
                      {booking.value.toFixed(2)}
                    </span>
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-xs text-white/55">
                Google records each one against the day the customer clicked the ad. Search the reference in Job admin
                to see the full booking.
              </p>
            </div>
          ) : null}
          <details className="rounded-xl border border-white/10 bg-white/5 p-3 text-sm text-white/80">
            <summary className="cursor-pointer font-semibold text-white">How to set it up in Google Ads</summary>
            <ol className="mt-2 list-decimal space-y-1 pl-5">
              <li>Google Ads → Goals → Conversions → Uploads.</li>
              <li>Click Schedules, then the + button.</li>
              <li>Source: HTTPS. Paste the file address, username and password above.</li>
              <li>Frequency: daily. Save and preview.</li>
            </ol>
          </details>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              if (window.confirm("Make a new password? You will need to update it in the Google Ads schedule.")) {
                void load(true);
              }
            }}
            className="rounded-lg border border-white/20 px-3 py-2 text-xs font-semibold text-white/80 disabled:opacity-50"
          >
            Make a new password
          </button>
        </>
      ) : !error ? (
        <p className="text-sm text-white/70">Loading…</p>
      ) : null}
    </section>
  );
}

type MultisourceInfo = {
  url: string;
  username: string;
  password: string;
  startDate: string | null;
  lookbackDays: number;
  rows: { transactionId: string; conversionTime: string; value: number; currency: string }[];
  lastFetchedAt: string | null;
};

/**
 * Second file for multi-source conversions on "Paid Booking" (owner decision, 5 Dec 2026).
 * Read-only here: it is switched on only when the owner approves the migration plan.
 */
function OwnerMultisourceUploadSection({ ownerKey }: { ownerKey: string }) {
  const [info, setInfo] = useState<MultisourceInfo | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    ownerInboxFetch<MultisourceInfo>(ownerKey, "/owner/ads-msc-feed")
      .then(setInfo)
      .catch((err) => setError(err instanceof Error ? err.message : "Could not load the multi-source file"));
  }, [ownerKey]);

  return (
    <section
      data-ads-multisource-feed="true"
      className="space-y-3 rounded-2xl border border-white/10 bg-navy-light/40 p-4 text-white sm:p-5"
    >
      <div>
        <h2 className="text-lg font-bold">Paid Booking: extra data source (not connected)</h2>
        <p className="mt-1 text-sm leading-relaxed text-white/75">
          A second daily file for Google&apos;s multi-source conversions on <strong>Paid Booking</strong>. It is kept
          separate from the upload above and stays empty until it is switched on with a start date.
        </p>
      </div>
      {error ? <p className="rounded-xl bg-red-500/15 p-3 text-sm text-red-200">{error}</p> : null}
      {info ? (
        <>
          <CopyRow label="File address (HTTPS)" value={info.url} />
          <CopyRow label="Username" value={info.username} />
          <CopyRow label="Password" value={info.password} secret />
          <p className="text-sm text-white/75">
            {info.startDate
              ? `On since ${paidAtLabel(info.startDate)} · bookings in the file now: ${info.rows.length} (last ${info.lookbackDays} days).`
              : "Off: no start date set, so the file has no bookings in it."}{" "}
            {info.lastFetchedAt ? `Last collected ${paidAtLabel(info.lastFetchedAt)}.` : "Not collected yet."}
          </p>
        </>
      ) : !error ? (
        <p className="text-sm text-white/70">Loading…</p>
      ) : null}
    </section>
  );
}

export default function OwnerGoogleAdsFeedPanel({ ownerKey }: { ownerKey: string }) {
  return (
    <div className="space-y-4">
      <AdSpendSetup ownerKey={ownerKey} />
      <OwnerGoogleAdsUploadSection ownerKey={ownerKey} />
      <OwnerMultisourceUploadSection ownerKey={ownerKey} />
    </div>
  );
}
