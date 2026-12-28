"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import Footer from "@/components/Footer";
import OwnerPortalHeader from "@/components/OwnerPortalHeader";
import {
  confirmStripeRefundTest,
  listStripeRefundTests,
  refundStripeRefundTest,
  startStripeRefundTest,
  type RefundTestCallError,
  type StripeRefundTestRecord,
} from "@/lib/refund-test-stripe-api";
import {
  attemptToSend,
  discardRefundTestAttempt,
  finishRefundTestAttempt,
  pendingRefundTestAttempt,
  type RefundTestAttempt,
} from "@/lib/refund-test-attempts";

const OWNER_KEY_STORAGE = "matni-owner-key";

function money(amount: number): string {
  return `£${amount.toFixed(2)}`;
}

const STATUS_LABEL: Record<StripeRefundTestRecord["status"], string> = {
  pending: "Not paid yet",
  paid: "Paid (test)",
  partially_refunded: "Partly refunded (test)",
  refunded: "Fully refunded (test)",
};

export default function OwnerStripeRefundTestClient() {
  const [ownerKey, setOwnerKey] = useState("");
  const [savedKey, setSavedKey] = useState("");
  const [records, setRecords] = useState<StripeRefundTestRecord[]>([]);
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  // Re-read unfinished refund attempts from localStorage after each change.
  const [, setAttemptsVersion] = useState(0);
  const bumpAttempts = () => setAttemptsVersion((v) => v + 1);
  const pendingFor = (reference: string): RefundTestAttempt | null =>
    typeof window === "undefined" ? null : pendingRefundTestAttempt(window.localStorage, reference);

  const load = useCallback(async (key: string) => {
    setError("");
    try {
      const result = await listStripeRefundTests(key);
      setConfigured(true);
      setRecords(result.records ?? []);
    } catch (err) {
      const e = err as Error & { configured?: boolean };
      if (e.configured === false) setConfigured(false);
      setError(e.message);
    }
  }, []);

  useEffect(() => {
    const stored = sessionStorage.getItem(OWNER_KEY_STORAGE)?.trim() ?? "";
    if (stored) {
      setOwnerKey(stored);
      setSavedKey(stored);
    }
  }, []);

  useEffect(() => {
    if (!savedKey) return;
    const params = new URLSearchParams(window.location.search);
    const sessionId = params.get("stripe_test_session")?.trim() ?? "";
    if (params.get("stripe_test_cancelled")) setMessage("Test payment cancelled. Nothing was charged.");
    if (!sessionId) {
      void load(savedKey);
      return;
    }
    let cancelled = false;
    (async () => {
      setBusy(true);
      try {
        const result = await confirmStripeRefundTest(savedKey, sessionId);
        if (cancelled) return;
        setMessage(
          result.paid
            ? `Test payment recorded (${result.record?.reference}). No real money moved.`
            : "Stripe has not marked this test payment as paid yet. Refresh in a moment.",
        );
        window.history.replaceState(null, "", window.location.pathname);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : "Could not record the test payment.");
      } finally {
        if (!cancelled) {
          setBusy(false);
          await load(savedKey);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [savedKey, load]);

  function unlock(event: FormEvent) {
    event.preventDefault();
    const key = ownerKey.trim();
    if (!key) return;
    sessionStorage.setItem(OWNER_KEY_STORAGE, key);
    setSavedKey(key);
  }

  async function start() {
    setBusy(true);
    setError("");
    try {
      const result = await startStripeRefundTest(savedKey);
      if (!result.checkoutUrl) throw new Error("Stripe did not return a test payment page.");
      window.location.assign(result.checkoutUrl);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start the test payment.");
      setBusy(false);
    }
  }

  async function send(attempt: RefundTestAttempt) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const result = await refundStripeRefundTest(savedKey, attempt.reference, attempt.amountPence, attempt.opId);
      finishRefundTestAttempt(window.localStorage, attempt.reference, attempt.opId);
      setMessage(
        result.replayed
          ? `Stripe already had this refund (${result.refundId}, ${money(result.refundedGbp ?? 0)}). Nothing extra was refunded.`
          : `Test refund ${result.refundId} of ${money(result.refundedGbp ?? 0)} done. No real money moved.`,
      );
      setAmounts((current) => ({ ...current, [attempt.reference]: "" }));
    } catch (err) {
      const e = err as RefundTestCallError;
      if (e.status !== undefined && e.refundSent === false) {
        // The server is sure nothing reached Stripe: this attempt is over.
        finishRefundTestAttempt(window.localStorage, attempt.reference, attempt.opId);
        setError(e.message);
      } else {
        setError(
          `${e.message} We don't know yet whether Stripe made this refund. Press "Retry this refund": it sends the same request, so it cannot refund twice.`,
        );
      }
    } finally {
      bumpAttempts();
      setBusy(false);
      await load(savedKey);
    }
  }

  async function refund(record: StripeRefundTestRecord) {
    const pending = pendingFor(record.reference);
    if (pending) {
      await send(pending);
      return;
    }
    const remainingPence = Math.round(record.amountGbp * 100) - Math.round(record.refundedGbp * 100);
    const raw = (amounts[record.reference] ?? "").trim();
    const amountPence = raw === "" ? remainingPence : Math.round(Number(raw) * 100);
    const wholePence = raw === "" || Math.abs(Number(raw) * 100 - amountPence) < 1e-6;
    if (!Number.isFinite(amountPence) || amountPence <= 0 || !wholePence) {
      setError("Enter a refund amount above £0 in pounds and pence, or leave it blank to refund the rest.");
      return;
    }
    const attempt = attemptToSend(window.localStorage, {
      reference: record.reference,
      paymentIntentId: record.paymentIntentId,
      amountPence,
    });
    bumpAttempts();
    await send(attempt);
  }

  function startSeparate(reference: string) {
    discardRefundTestAttempt(window.localStorage, reference);
    bumpAttempts();
    setError("");
    setMessage("The unfinished refund was set aside. Your next refund will be a new, separate request.");
  }

  return (
    <>
      <OwnerPortalHeader variant="owner" title="Refund Test" />
      <main
        data-refund-test-environment="stripe-test"
        className="min-h-screen overflow-x-clip bg-navy pb-16 pt-[calc(4.75rem+env(safe-area-inset-top))] md:pt-[calc(4.5rem+env(safe-area-inset-top))]"
      >
        <div className="mx-auto max-w-3xl px-4 sm:px-6 min-[64rem]:px-8">
          {/* Inline colours: readable in both the dark and the light (mobile) owner themes. */}
          <div
            role="status"
            data-test-mode-banner="true"
            className="mb-6 rounded-2xl p-4"
            style={{ background: "#0b3a66", border: "2px dashed #7cc4ff" }}
          >
            <p className="text-sm font-bold uppercase tracking-wider" style={{ color: "#ffffff", WebkitTextFillColor: "#ffffff" }}>
              Test mode · no real money
            </p>
            <p className="mt-2 text-sm" style={{ color: "#e6f2ff", WebkitTextFillColor: "#e6f2ff" }}>
              Payments and refunds here run in Stripe test mode with Stripe&apos;s test card. Nothing is
              charged or refunded for real, no customer is contacted, and nothing reaches your bookings,
              reports or Google Ads.
            </p>
          </div>

          <header className="mb-8">
            <p className="text-sm font-semibold uppercase tracking-widest text-sky-300">Owner tools</p>
            <h1 className="mt-2 text-3xl font-bold text-white">Refund Test (Stripe test mode)</h1>
            <p className="mt-3 text-sm text-white/70">
              Pay {money(1)} with test card 4242 4242 4242 4242 (any future expiry, any CVC), then try
              partial and full refunds.
            </p>
          </header>

          {!savedKey ? (
            <form onSubmit={unlock} className="rounded-2xl border border-white/10 bg-white/5 p-5">
              <label className="block text-sm font-semibold text-white">
                Owner access key
                <input
                  type="password"
                  value={ownerKey}
                  onChange={(event) => setOwnerKey(event.target.value)}
                  className="mt-2 w-full rounded-xl border border-white/15 bg-navy px-3 py-3 text-white"
                  autoComplete="current-password"
                />
              </label>
              <button type="submit" className="mt-4 min-h-11 rounded-xl bg-sky-400 px-4 py-2.5 text-sm font-bold text-navy">
                Unlock Refund Test
              </button>
            </form>
          ) : (
            <div className="space-y-6">
              {configured === false ? (
                <p className="rounded-xl border border-white/15 bg-white/5 p-4 text-sm text-white/80">
                  Not set up yet: add a Stripe <strong>test</strong> secret key (starts sk_test_) to the
                  Worker as STRIPE_TEST_SECRET_KEY. Live keys are refused.
                </p>
              ) : null}
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={busy || configured === false}
                  onClick={() => void start()}
                  className="min-h-11 rounded-xl bg-sky-400 px-4 py-2.5 text-sm font-bold text-navy disabled:opacity-60"
                >
                  {busy ? "Working…" : "Start £1.00 test payment"}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void load(savedKey)}
                  className="min-h-11 rounded-xl border border-white/20 px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-60"
                >
                  Refresh
                </button>
              </div>

              {message ? <p className="rounded-xl bg-emerald/15 p-3 text-sm text-white">{message}</p> : null}
              {error ? <p className="rounded-xl bg-red-500/15 p-3 text-sm text-red-100">{error}</p> : null}

              <section aria-label="Test payments">
                <h2 className="text-lg font-bold text-white">Test payments</h2>
                {records.length === 0 ? (
                  <p className="mt-2 text-sm text-white/60">No test payments yet.</p>
                ) : (
                  <ul className="mt-3 space-y-3">
                    {records.map((record) => {
                      const remaining = Math.max(0, Math.round((record.amountGbp - record.refundedGbp) * 100) / 100);
                      return (
                        <li key={record.reference} className="rounded-2xl border border-white/10 bg-white/5 p-4">
                          <div className="flex flex-wrap items-baseline justify-between gap-2">
                            <p className="font-semibold text-white">
                              {record.reference}{" "}
                              <span
                                className="ml-1 rounded px-1.5 py-0.5 text-xs font-bold uppercase"
                                style={{ background: "#0b3a66", color: "#ffffff", WebkitTextFillColor: "#ffffff" }}
                              >
                                Test
                              </span>
                            </p>
                            <p className="text-sm text-white/70">{STATUS_LABEL[record.status]}</p>
                          </div>
                          <p className="mt-1 text-sm text-white/70">
                            Paid {money(record.amountGbp)} · refunded {money(record.refundedGbp)} · left {money(remaining)}
                          </p>
                          {record.refunds.length > 0 ? (
                            <ul className="mt-2 space-y-1 text-xs text-white/70" aria-label="Refunds">
                              {record.refunds.map((r) => (
                                <li key={r.id} data-refund-id={r.id}>
                                  {r.id} · {money(r.amountGbp)} · {r.status}
                                </li>
                              ))}
                            </ul>
                          ) : null}
                          {(() => {
                            const pending = pendingFor(record.reference);
                            if (pending) {
                              return (
                                <div
                                  data-refund-attempt={pending.opId}
                                  className="mt-3 rounded-xl p-3"
                                  style={{ background: "#fff4d6", border: "2px solid #d99a00" }}
                                >
                                  <p className="text-sm" style={{ color: "#3a2a00", WebkitTextFillColor: "#3a2a00" }}>
                                    Unfinished refund of {money(pending.amountPence / 100)} (request {pending.opId.slice(0, 8)}…).
                                    Retrying sends the same request, so it cannot refund twice.
                                  </p>
                                  <div className="mt-2 flex flex-wrap gap-2">
                                    <button
                                      type="button"
                                      disabled={busy}
                                      onClick={() => void refund(record)}
                                      className="min-h-11 rounded-xl bg-sky-400 px-4 py-2 text-sm font-bold text-navy disabled:opacity-60"
                                    >
                                      Retry this refund
                                    </button>
                                    <button
                                      type="button"
                                      disabled={busy}
                                      onClick={() => startSeparate(record.reference)}
                                      className="min-h-11 rounded-xl border border-white/30 px-4 py-2 text-sm font-semibold text-white disabled:opacity-60"
                                    >
                                      Start a separate refund
                                    </button>
                                  </div>
                                </div>
                              );
                            }
                            if (record.status === "pending" || remaining <= 0) return null;
                            return (
                              <div className="mt-3 flex flex-wrap items-end gap-2">
                                <label className="text-sm text-white">
                                  Refund amount (blank = the rest)
                                  <input
                                    inputMode="decimal"
                                    value={amounts[record.reference] ?? ""}
                                    onChange={(event) =>
                                      setAmounts((current) => ({ ...current, [record.reference]: event.target.value }))
                                    }
                                    placeholder={remaining.toFixed(2)}
                                    className="mt-1 block w-32 rounded-xl border border-white/15 bg-navy px-3 py-2 text-white"
                                  />
                                </label>
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => void refund(record)}
                                  className="min-h-11 rounded-xl border border-sky-300/60 px-4 py-2 text-sm font-bold text-sky-100 disabled:opacity-60"
                                >
                                  Refund in test mode
                                </button>
                              </div>
                            );
                          })()}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>

              <p className="text-xs text-white/50">
                Older £1 SumUp test bookings (real money) can still be refunded on the{" "}
                <a href="/owner/refund-test/sumup/" className="underline">legacy SumUp page</a>. New SumUp
                test payments are switched off.
              </p>
            </div>
          )}
        </div>
      </main>
      <Footer />
    </>
  );
}
