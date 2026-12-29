"use client";

/**
 * Smart Quote & Approval Centre, Stage 2: the private recommended fare on an enquiry card.
 *
 * Owner only, and shown only while the Worker's switch is on. The fare comes from the live website
 * calculator. Saving a price here is a private note: it sends nothing to the customer and does not
 * fill in or change the quotation form below it. The form can take the fare and the suggested wording
 * from here (onView), but only when the owner presses its own buttons.
 */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  fareDifference,
  RECOMMENDATION_VEHICLE_LABELS,
  RECOMMENDATION_VEHICLES,
  type FareDecisionAction,
  type FareDecisionState,
  type RecommendationOverrides,
  type RecommendationSource,
} from "../../shared/fare-recommendation";
import { formatUkDate } from "../../shared/uk-time";
import {
  FareRecommendationError,
  fetchFareRecommendation,
  saveFareDecision,
  watchFareRecommendations,
  type FareRecommendationView,
} from "@/lib/fare-recommendation-api";

type Props = {
  ownerKey: string;
  source: RecommendationSource;
  reference: string;
  /** Changes when the enquiry changes, so the fare is worked out again. */
  revision?: string | number;
  /** Lists wait for a tap, so opening a long list doesn't price every request. */
  onDemand?: boolean;
  /** The fare on screen, or null when there is none (switched off, failed or being worked out again). */
  onView?: (view: FareRecommendationView | null) => void;
};

const box = "w-full min-w-0 max-w-full rounded-2xl border border-emerald/40 bg-emerald/[0.06] p-4 text-white";
const field =
  "box-border mt-1 block min-h-12 w-full min-w-0 rounded-xl border border-white/25 bg-navy/60 px-3 py-2.5 text-base text-white outline-none focus:border-emerald [color-scheme:dark] [html[data-mobile-light]_&]:[color-scheme:light]";
// Safari draws its own dark box behind a plain drop-down, whatever colours it is given. This one is drawn by us.
const dropdown = `${field} appearance-none pr-9`;
const Arrow = () => (
  <span aria-hidden="true" className="pointer-events-none absolute bottom-3.5 right-3 text-sm text-white/70">
    ▾
  </span>
);
const primary = "min-h-12 w-full rounded-xl bg-emerald px-4 py-2.5 text-base font-bold text-navy disabled:opacity-50";
const secondary = "min-h-12 w-full rounded-xl border border-white/30 px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-50";

// Pale amber can't be read on the light phone and tablet design, so warnings turn dark there.
const warn =
  "text-amber-100 [html[data-mobile-light]_&]:![-webkit-text-fill-color:#7a4b00] [html[data-mobile-light]_&]:!text-[#7a4b00]";

const gbp = (n: number) => `£${n.toFixed(2)}`;
const signed = (n: number) => `${n > 0 ? "+" : n < 0 ? "−" : ""}£${Math.abs(n).toFixed(2)}`;
const hours = (m: number) => (m >= 60 ? `${Math.floor(m / 60)} hr ${m % 60} min` : `${m} min`);

const REVIEW: Record<Exclude<FareDecisionState, "none" | "current">, string> = {
  details_changed: "The customer's details have changed since you saved it.",
  no_fare: "There is no recommended fare to compare it with now.",
  fare_changed: "The recommended fare has changed since you saved it.",
  basis_changed: "The recommended total is the same, but a charge or check behind it has changed.",
};

export default function OwnerFareRecommendation({ ownerKey, source, reference, revision, onDemand = false, onView }: Props) {
  const id = useId();
  const [available, setAvailable] = useState(false);
  const [wanted, setWanted] = useState(!onDemand);
  const [view, setView] = useState<FareRecommendationView | null>(null);
  const [draft, setDraft] = useState<RecommendationOverrides>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [price, setPrice] = useState("");
  const [reason, setReason] = useState("");
  const [ticked, setTicked] = useState<string[]>([]);
  const [saved, setSaved] = useState<string | null>(null);
  const latest = useRef(0);
  const report = useRef(onView);
  report.current = onView;

  const show = useCallback((next: FareRecommendationView, keepPrice = false) => {
    setView(next);
    report.current?.(next);
    setDraft(next.overrides);
    setTicked([]);
    if (!keepPrice) {
      const own = next.decision.current?.sellingFareGbp ?? next.recommendation.recommendedFareGbp;
      setPrice(own === null || own === undefined ? "" : own.toFixed(2));
      setReason(next.decision.current?.reason ?? "");
    }
  }, []);

  const load = useCallback(
    async (overrides?: RecommendationOverrides, enquiryDigest?: string) => {
      const run = ++latest.current;
      setBusy(true);
      setError(null);
      setSaved(null);
      try {
        const next = await fetchFareRecommendation(ownerKey, { source, reference }, overrides, enquiryDigest);
        if (run === latest.current) show(next);
      } catch (e) {
        if (run === latest.current) {
          setError(e instanceof Error ? e.message : "Could not work out the fare.");
          // Nothing below may go on using a fare that couldn't be worked out again.
          setView(null);
          report.current?.(null);
        }
      } finally {
        if (run === latest.current) setBusy(false);
      }
    },
    [ownerKey, reference, show, source],
  );

  useEffect(() => {
    let live = true;
    const stop = watchFareRecommendations(ownerKey, (on) => {
      if (!live) return;
      setAvailable(on);
      if (!on) {
        // Switched off or no longer allowed: forget the fare, and ignore any answer still on its way.
        latest.current += 1;
        setView(null);
        report.current?.(null);
        setBusy(false);
        setSaved(null);
      }
    });
    return () => {
      live = false;
      stop();
    };
  }, [ownerKey]);

  useEffect(() => {
    if (available && wanted) void load();
  }, [available, wanted, load, revision]);

  if (!available) return null;
  if (!wanted) {
    return (
      <button type="button" className={`${secondary} mt-4`} onClick={() => setWanted(true)}>
        Work out recommended fare
      </button>
    );
  }

  const r = view?.recommendation;
  const d = view?.decision;
  const selling = Number(price.replace(/[£,\s]/g, ""));
  const validPrice = price.trim() !== "" && Number.isFinite(selling) && selling >= 1 && selling <= 10_000;
  const recommended = r?.recommendedFareGbp ?? null;
  const difference = recommended !== null && validPrice ? fareDifference(recommended, selling) : null;
  // The fare on screen was worked out from view.overrides. Edited details must be priced before saving.
  const edited = Boolean(view) && JSON.stringify(Object.entries(draft).filter(([, v]) => v !== undefined).sort()) !== JSON.stringify(Object.entries(view?.overrides ?? {}).sort());
  const openChecks = (r?.checks ?? []).filter((c) => c.confirm && !ticked.includes(c.code));
  const codes = [...new Map((r?.checks ?? []).map((c) => [c.code, c])).values()];

  const decide = async (action: FareDecisionAction) => {
    if (!view || !r || busy) return;
    setBusy(true);
    setError(null);
    setSaved(null);
    try {
      const next = await saveFareDecision(ownerKey, {
        source, reference, action, overrides: view.overrides, enquiryDigest: r.enquiryDigest, expectedVersion: view.decision.version,
        expectedRevision: r.revision, confirmedChecks: ticked,
        ...(action === "amend" ? { sellingFareGbp: selling } : {}),
        ...(reason.trim() ? { reason: reason.trim() } : {}),
      });
      show(next);
      setSaved(action === "clear" ? "Saved price removed." : `${gbp(next.decision.current?.sellingFareGbp ?? 0)} saved privately. Nothing was sent.`);
    } catch (e) {
      // Keep what he typed, unless the customer's details changed under it.
      if (e instanceof FareRecommendationError && e.view) show(e.view, !e.view.choicesDropped);
      setError(e instanceof Error ? e.message : "Could not save your price.");
    } finally {
      setBusy(false);
    }
  };

  const number = (key: "passengers" | "suitcases" | "vehicleCount", label: string, value: number | null | undefined) => (
    <label className="block text-sm text-white/85" htmlFor={`${id}-${key}`}>
      {label}
      <input
        id={`${id}-${key}`}
        className={field}
        inputMode="numeric"
        value={draft[key] ?? value ?? ""}
        onChange={(e) => {
          const raw = e.target.value.replace(/\D/g, "");
          setDraft((p) => ({ ...p, [key]: raw === "" ? undefined : Number(raw) }));
        }}
      />
    </label>
  );

  return (
    <section className={box} aria-labelledby={`${id}-title`} data-fare-recommendation={reference}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h3 id={`${id}-title`} className="text-base font-bold">
          Recommended fare
        </h3>
        <p className="text-xs font-semibold text-white/70">Private to you</p>
      </div>

      {busy && !view ? <p className="mt-2 text-sm text-white/75">Working out the fare…</p> : null}
      {error ? (
        <div role="alert" className="mt-3 rounded-xl border border-red-300/40 bg-red-500/15 px-3 py-2 text-sm text-red-50">
          {error}
          {!view ? (
            <button type="button" className={`${secondary} mt-2`} onClick={() => void load()}>
              Try again
            </button>
          ) : null}
        </div>
      ) : null}

      {r?.status === "not_applicable" ? <p className="mt-2 text-sm text-white/75">{r.reason}</p> : null}

      {r && r.status !== "not_applicable" ? (
        <>
          {recommended !== null ? (
            <p className="mt-1 text-4xl font-extrabold tabular-nums">{gbp(recommended)}</p>
          ) : (
            <div className={`mt-3 rounded-xl border border-amber-300/50 bg-amber-500/15 p-3 text-sm ${warn}`}>
              <p className="font-bold">No fare yet</p>
              <ul className="mt-1 list-disc space-y-1 pl-5">
                {r.missing.map((m, i) => (
                  <li key={`${m.code}-${i}`}>{m.message.charAt(0).toUpperCase() + m.message.slice(1)}</li>
                ))}
              </ul>
            </div>
          )}

          {d?.current && d.state !== "current" && d.state !== "none" ? (
            <div className={`mt-3 rounded-xl border border-amber-300/50 bg-amber-500/15 p-3 text-sm ${warn}`} data-saved-price-review>
              <p className="font-bold">Check your saved price of {gbp(d.current.sellingFareGbp ?? 0)}</p>
              <p className="mt-1">
                {REVIEW[d.state]}
                {view?.choicesDropped ? " Your earlier vehicle, passenger and luggage choices were cleared." : ""}
              </p>
              {recommended === null ? (
                <button type="button" className={`${secondary} mt-2`} disabled={busy} onClick={() => void decide("clear")}>
                  Remove saved price
                </button>
              ) : null}
            </div>
          ) : null}

          {r.customerPrice ? (
            <p className="mt-2 text-sm text-white/85">
              The customer was quoted <strong>{gbp(r.customerPrice.gbp)}</strong>
              {r.customerPrice.differenceGbp !== null
                ? r.customerPrice.differenceGbp === 0
                  ? ", the same as today’s fare."
                  : <>. Today’s fare is <span className="whitespace-nowrap">{signed(r.customerPrice.differenceGbp)}</span> against that.</>
                : "."}{" "}
              For comparison only.
            </p>
          ) : null}

          {codes.length ? (
            <div className="mt-3 space-y-2">
              {codes.map((c) => {
                const messages = r.checks.filter((x) => x.code === c.code).map((x) => x.message);
                return c.confirm && r.decisionAllowed ? (
                  <label key={c.code} className={`flex min-h-11 items-start gap-3 rounded-xl border border-amber-300/40 bg-amber-500/10 p-3 text-sm ${warn}`}>
                    <input
                      type="checkbox"
                      className="mt-0.5 h-5 w-5 shrink-0 accent-emerald"
                      checked={ticked.includes(c.code)}
                      onChange={(e) => setTicked((p) => (e.target.checked ? [...p, c.code] : p.filter((x) => x !== c.code)))}
                    />
                    <span>{messages.join(" ")}</span>
                  </label>
                ) : (
                  <p key={c.code} className="rounded-xl border border-white/15 p-3 text-sm text-white/85">
                    {messages.join(" ")}
                  </p>
                );
              })}
            </div>
          ) : null}

          <details className="mt-3 rounded-xl border border-white/15 p-3" open={recommended === null}>
            <summary className="min-h-8 cursor-pointer text-sm font-semibold">Vehicle, passengers and luggage</summary>
            <div className="mt-3 grid grid-cols-2 gap-3">
              <label className="relative block text-sm text-white/85" htmlFor={`${id}-vehicle`}>
                Vehicle
                <select
                  id={`${id}-vehicle`}
                  className={dropdown}
                  value={draft.vehicle ?? r.known.vehicle ?? ""}
                  onChange={(e) => setDraft((p) => ({ ...p, vehicle: (e.target.value || undefined) as RecommendationOverrides["vehicle"] }))}
                >
                  <option value="">Choose</option>
                  {RECOMMENDATION_VEHICLES.map((v) => (
                    <option key={v} value={v}>
                      {RECOMMENDATION_VEHICLE_LABELS[v]}
                    </option>
                  ))}
                </select>
                <Arrow />
              </label>
              {number("vehicleCount", "How many", 1)}
              {number("passengers", "Passengers", r.known.passengers)}
              {number("suitcases", "Suitcases", r.known.suitcases)}
            </div>
            {r.known.airportAccess ? (
              <label className="relative mt-3 block text-sm text-white/85" htmlFor={`${id}-access`}>
                Airport access, every visit
                <select
                  id={`${id}-access`}
                  className={dropdown}
                  value={draft.airportAccess ?? ""}
                  onChange={(e) => setDraft((p) => ({ ...p, airportAccess: (e.target.value || undefined) as RecommendationOverrides["airportAccess"] }))}
                >
                  <option value="">As requested</option>
                  <option value="free">Free area</option>
                  <option value="express">Express access</option>
                  <option value="meet-greet">Meet &amp; Greet</option>
                </select>
                <Arrow />
              </label>
            ) : null}
            {r.known.stops.length ? (
              <label className="mt-3 flex min-h-11 items-center gap-3 text-sm text-white/85">
                <input
                  type="checkbox"
                  className="h-5 w-5 shrink-0 accent-emerald"
                  checked={draft.priceWithoutStops === true}
                  onChange={(e) => setDraft((p) => ({ ...p, priceWithoutStops: e.target.checked || undefined }))}
                />
                Show the fare without the extra stops
              </label>
            ) : null}
            <button type="button" className={`${secondary} mt-3`} disabled={busy} onClick={() => void load(draft, r.enquiryDigest)}>
              {busy ? "Working…" : recommended === null ? "Work out the fare" : "Work it out again"}
            </button>
          </details>

          {r.journeys.length ? (
            <details className="mt-3 rounded-xl border border-white/15 p-3">
              <summary className="min-h-8 cursor-pointer text-sm font-semibold">How it was worked out</summary>
              {r.journeys.map((j) => (
                <div key={j.key} className="mt-3 border-t border-white/10 pt-3 first-of-type:border-0 first-of-type:pt-0">
                  <div className="flex justify-between gap-3 text-sm font-bold">
                    <span>{j.label}</span>
                    <span className="tabular-nums">{gbp(j.fareGbp)}</span>
                  </div>
                  <p className="mt-1 break-words text-sm text-white/75">
                    {j.pickup.split(",")[0]} to {j.dropoff.split(",")[0]}
                  </p>
                  <p className="text-sm text-white/75">
                    {formatUkDate(j.date)} {j.time}
                    {j.returnDate ? `, back ${formatUkDate(j.returnDate)} ${j.returnTime ?? ""}` : ""}
                    {j.routeMiles !== null ? ` · ${j.routeMiles} miles${j.returnDate ? " each way" : ""}` : ""}
                    {j.routeMinutes !== null ? ` · ${hours(j.routeMinutes)}` : ""}
                  </p>
                  <dl className="mt-2 space-y-1 text-sm">
                    {j.lines.map((l, i) => (
                      <div key={`${l.label}-${i}`} className={l.value.length > 16 ? "" : "flex justify-between gap-3"}>
                        <dt className="text-white/70">{l.label}</dt>
                        <dd className={`tabular-nums ${l.value.length > 16 ? "break-words" : "whitespace-nowrap"}`}>{l.value}</dd>
                      </div>
                    ))}
                  </dl>
                </div>
              ))}
              {r.returnDiscount ? (
                <div className="mt-3 flex justify-between gap-3 border-t border-white/10 pt-3 text-sm font-bold" data-return-pair-discount>
                  <span>Return discount {r.returnDiscount.percent}%, both journeys together</span>
                  <span className="whitespace-nowrap tabular-nums">−{gbp(r.returnDiscount.savingGbp)}</span>
                </div>
              ) : null}
              {r.notes.map((n) => (
                <p key={n} className="mt-3 text-sm text-white/75">
                  {n}
                </p>
              ))}
              {r.pricingVersion !== null ? <p className="mt-3 text-xs text-white/60">Your pricing settings, version {r.pricingVersion}</p> : null}
            </details>
          ) : null}

          {r.premiumWording && difference?.gbp === 0 ? (
            <details className="mt-3 rounded-xl border border-white/15 p-3">
              <summary className="min-h-8 cursor-pointer text-sm font-semibold">Suggested wording for the higher fare</summary>
              <p className="mt-2 whitespace-pre-line text-sm text-white/85">{r.premiumWording}</p>
              <p className="mt-2 text-xs text-white/60">Nothing is added for you. Use it, or not, in Costs and quotation below.</p>
            </details>
          ) : null}

          {recommended !== null && r.decisionAllowed ? (
            <div className="mt-4 border-t border-white/15 pt-4">
              <label className="block text-sm font-semibold" htmlFor={`${id}-price`}>
                Your price (£)
                <input id={`${id}-price`} className={`${field} text-xl font-bold`} inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} />
              </label>
              <p className="mt-1 min-h-5 text-sm text-white/80" aria-live="polite">
                {difference
                  ? difference.gbp === 0
                    ? "Same as the recommended fare"
                    : `${signed(difference.gbp)} (${difference.percent > 0 ? "+" : "−"}${Math.abs(difference.percent)}%) against the recommended fare`
                  : "Enter a price between £1 and £10,000"}
              </p>
              <label className="mt-2 block text-sm" htmlFor={`${id}-reason`}>
                Private reason (optional)
                <input id={`${id}-reason`} className={field} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
              </label>
              <button
                type="button"
                className={`${primary} mt-3`}
                disabled={busy || edited || !validPrice || openChecks.length > 0 || (r.incompleteFare && difference?.gbp === 0)}
                onClick={() => void decide(difference?.gbp === 0 && !r.incompleteFare ? "approve" : "amend")}
              >
                {busy ? "Saving…" : difference?.gbp === 0 ? "Approve recommended fare" : `Save my price${validPrice ? ` of ${gbp(selling)}` : ""}`}
              </button>
              {edited ? <p className={`mt-2 text-sm ${warn}`}>You changed the details. Work the fare out again first.</p> : null}
              {openChecks.length ? <p className={`mt-2 text-sm ${warn}`}>Tick each check above first.</p> : null}
              {r.incompleteFare && difference?.gbp === 0 ? <p className={`mt-2 text-sm ${warn}`}>Add an amount for the extra stops first.</p> : null}
              <div className="mt-2 grid grid-cols-2 gap-2">
                <button type="button" className={secondary} disabled={busy} onClick={() => setPrice(recommended.toFixed(2))}>
                  Use {gbp(recommended)}
                </button>
                <button type="button" className={secondary} disabled={busy || !d?.current} onClick={() => void decide("clear")}>
                  Remove saved price
                </button>
              </div>
              {d?.current && d.state === "current" ? (
                <p className="mt-3 text-sm text-white/85">
                  Saved: <strong>{gbp(d.current.sellingFareGbp ?? 0)}</strong>
                  {d.current.action === "approve" ? ", the recommended fare" : ""}
                  {d.settingsMoved ? ". Your pricing settings have been edited since. Worked out again today, the fare, charges and checks are the same." : ""}
                </p>
              ) : null}
              <p className="mt-2 text-sm text-white/70">Saving keeps this price for you only. Nothing is sent to the customer.</p>
            </div>
          ) : null}
        </>
      ) : null}
      {saved ? (
        <p role="status" className="mt-3 rounded-xl border border-emerald/50 bg-emerald/15 px-3 py-2 text-sm">
          {saved}
        </p>
      ) : null}
    </section>
  );
}
