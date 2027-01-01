"use client";

import FestivePricingNotice from "@/components/FestivePricingNotice";
import type { InstantQuoteView } from "@/lib/event-instant-api";
import { ESTATE_CUSTOMER_NAME, SALOON_CUSTOMER_NAME } from "../../shared/vehicle-display";
import type { InstantLegKind, InstantVehicle } from "../../shared/event-instant-booking";

const LEG: Record<InstantLegKind, string> = { to_event: "To the races", from_event: "Home from the races" };
const CAR: Record<InstantVehicle, { name: string; note: string }> = {
  saloon: { name: SALOON_CUSTOMER_NAME, note: "Up to 4 passengers" },
  estate: { name: ESTATE_CUSTOMER_NAME, note: "Up to 4 passengers. More room for comfort" },
};
/** Button and helper wording for an eligible journey before its price is ready. Every other journey keeps the request wording. */
export const INSTANT_COPY = {
  seePrice: "See Your Fixed Price",
  checking: "Checking your price…",
  chooseTime: "Choose an available time",
  help: "Complete your journey details to see your fixed price, then book and pay securely online.",
  sevenSeaterFull: "No 8-Seater availability",
  sevenSeaterHelp: "Choose up to 4 passengers to see your fixed price for a Saloon or Estate.",
} as const;

const gbp = (n: number) => `£${n.toFixed(2).replace(/\.00$/, "")}`;

type Props = {
  card: string;
  legend: string;
  loading: boolean;
  quote: InstantQuoteView | null;
  /** What is still needed before a price can be shown. */
  waitingFor: string | null;
  vehicle: InstantVehicle;
  onVehicle: (v: InstantVehicle) => void;
  onTime: (leg: InstantLegKind, time: string) => void;
  date: string;
};

/** The price, or other times, inside the existing event form and in its own style. */
export default function EventInstantPrice({ card, legend, loading, quote, waitingFor, vehicle, onVehicle, onTime, date }: Props) {
  return (
    <fieldset className={card} data-instant-price aria-busy={loading}>
      <legend className={legend}>Your price</legend>
      <div aria-live="polite" className="min-h-24 space-y-4">
        {waitingFor ? <p className="text-sm text-white/70">{waitingFor}</p> : null}
        {!waitingFor && loading ? <p className="text-sm text-white/70">Checking your price and our availability…</p> : null}
        {!waitingFor && !loading && quote?.mode === "book" ? (
          <>
            <div role="radiogroup" aria-label="Choose your car" className="grid gap-3 sm:grid-cols-2">
              {(["saloon", "estate"] as const).map((v) => {
                const on = v === vehicle;
                return (
                  <button
                    key={v}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    data-instant-vehicle={v}
                    onClick={() => onVehicle(v)}
                    className={`flex min-h-12 items-start justify-between gap-3 rounded-xl border p-4 text-left transition-colors ${on ? "border-emerald bg-emerald/10 ring-1 ring-emerald" : "border-white/10 bg-white/5 hover:border-emerald/60"}`}
                  >
                    <span className="min-w-0">
                      <span className="block text-base font-bold text-white">{CAR[v].name}</span>
                      <span className="mt-0.5 block text-sm text-white/70">{CAR[v].note}</span>
                      {on ? <span className="mt-1 block text-sm font-semibold text-white">Selected</span> : null}
                    </span>
                    <span className="shrink-0 text-2xl font-bold text-white" data-instant-total>{gbp(quote.fares[v].totalGbp)}</span>
                  </button>
                );
              })}
            </div>
            {quote.fares[vehicle].legs.length > 1 ? (
              <dl className="space-y-1 text-sm text-white/80">
                {quote.fares[vehicle].legs.map((l) => (
                  <div key={l.kind} className="flex justify-between gap-4">
                    <dt>{LEG[l.kind]}</dt>
                    <dd className="font-semibold text-white">{gbp(l.fareGbp)}</dd>
                  </div>
                ))}
                {quote.fares[vehicle].returnDiscount ? (
                  <div className="flex justify-between gap-4" data-instant-return-discount>
                    <dt>{quote.fares[vehicle].returnDiscount.percent}% return booking discount</dt>
                    <dd className="font-semibold text-white">−{gbp(quote.fares[vehicle].returnDiscount.savingGbp)}</dd>
                  </div>
                ) : null}
              </dl>
            ) : null}
            <FestivePricingNotice outboundDate={date} returnJourney={false} />
            <p className="text-sm text-white/70">Fixed price for the whole car, including up to 10 minutes&apos; waiting at each pickup. This is a strict maximum.</p>
          </>
        ) : null}
        {!waitingFor && !loading && quote?.mode === "unavailable" ? (
          <div className="space-y-4" data-instant-unavailable>
            {quote.legs.filter((l) => !l.available).map((l) => (
              <div key={l.kind}>
                <p className="text-sm font-semibold text-white">
                  {LEG[l.kind]}: {l.time} isn&apos;t available.{l.alternatives.length ? " We can offer:" : ""}
                </p>
                {l.alternatives.length ? (
                  <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label={`Other times, ${LEG[l.kind].toLowerCase()}`}>
                    {l.alternatives.map((t) => (
                      <button key={t} type="button" data-instant-time={`${l.kind}-${t}`} onClick={() => onTime(l.kind, t)} className="min-h-11 rounded-full border border-white/20 bg-white/5 px-4 text-sm font-bold text-white transition-colors hover:border-emerald/60">
                        {t}
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className="mt-1 text-sm text-white/70">Please choose another time, or WhatsApp us.</p>
                )}
              </div>
            ))}
          </div>
        ) : null}
        {!waitingFor && !loading && (!quote || quote.mode === "request") ? (
          <p className="text-sm text-white/70" data-instant-request>We&apos;ll price this journey for you personally. Send your request below and we&apos;ll reply with a quotation.</p>
        ) : null}
      </div>
    </fieldset>
  );
}
