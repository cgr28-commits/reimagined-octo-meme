"use client";

/**
 * Smart Journey Stage 2c: the optional Smart Journey fare, shown beside the normal quote at checkout.
 * The normal quote stays selected unless the customer chooses this; they can switch back any time
 * before paying.
 */
import { formatCustomerClock } from "../../shared/customer-smart-availability";
import { useEffect } from "react";
import { reportSmartJourneyOfferShown, type SmartJourneyCustomerOffer } from "@/lib/smart-journey-offer-api";

const gbp = (n: number) => `£${n.toFixed(2).replace(/\.00$/, "")}`;

export function smartJourneyTimeLine(offer: SmartJourneyCustomerOffer): string {
  const at = formatCustomerClock(offer.pickupTime) || offer.pickupTime;
  const asked = formatCustomerClock(offer.requestedTime) || offer.requestedTime;
  if (offer.airportCollection) {
    // The landing time is never changed. A later meeting time is shown separately; otherwise no promise of
    // collection at touchdown: the driver waits in arrivals (airport pickups include up to 60 minutes' waiting).
    return offer.timeChanged
      ? `Your flight lands at ${asked}. Your driver meets you in arrivals at ${at}. We still track your flight.`
      : `Your flight lands at ${asked}. Your driver will be waiting in arrivals, with up to 60 minutes' waiting included. We still track your flight.`;
  }
  return offer.timeChanged ? `Pickup at ${at} instead of ${asked}.` : `Pickup at your chosen time, ${asked}.`;
}

export function SmartJourneyOfferCard({
  offer,
  chosen,
  onChoose,
  onUseNormal,
}: {
  offer: SmartJourneyCustomerOffer;
  chosen: boolean;
  onChoose: () => void;
  onUseNormal: () => void;
}) {
  // The card is on screen: count this offer as displayed for the pilot report (once per offer).
  useEffect(() => {
    reportSmartJourneyOfferShown(offer.token);
  }, [offer.token]);
  return (
    <section
      className="mt-3 rounded-xl border-2 p-4 text-left"
      style={{ borderColor: chosen ? "#2FBF4A" : "#D5DEE9", background: chosen ? "#F1FBF3" : "#FFFFFF", color: "#071C38" }}
      data-smart-journey-offer
      data-smart-journey-chosen={chosen ? "true" : "false"}
      aria-label="Optional Smart Journey fare"
    >
      <p className="text-xs font-bold uppercase tracking-wide" style={{ color: "#16803C" }}>
        Optional · Smart Journey fare
      </p>
      <p className="mt-1 text-lg font-bold leading-snug">
        {gbp(offer.priceGbp)} <span className="text-sm font-semibold" style={{ color: "#4B5B70" }}>instead of {gbp(offer.normalFareGbp)}</span>
      </p>
      <p className="mt-1 text-sm leading-snug">
        Save {gbp(offer.savingGbp)}: {offer.onward ? "your driver has another job ending near your pickup." : "your driver is already heading this way."} {smartJourneyTimeLine(offer)}
      </p>
      {chosen ? (
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
          <span className="text-sm font-bold" style={{ color: "#16803C" }} data-smart-journey-selected>
            ✓ Smart Journey fare chosen
          </span>
          <button type="button" className="text-sm font-semibold underline" style={{ color: "#071C38" }} onClick={onUseNormal} data-smart-journey-use-normal>
            Use my normal fare instead
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="mt-3 w-full rounded-lg px-4 py-3 text-base font-bold"
          style={{ background: "#2FBF4A", color: "#071C38", WebkitTextFillColor: "#071C38" }}
          onClick={onChoose}
          data-smart-journey-choose
        >
          Choose Smart Journey fare
        </button>
      )}
      <p className="mt-2 text-xs leading-snug" style={{ color: "#4B5B70" }}>
        Fixed price for this one-way journey. Same car and service. Held for about 20 minutes; your normal fare stays available.
      </p>
    </section>
  );
}
