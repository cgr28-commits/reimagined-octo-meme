import OwnerVehicleAvailabilityRows from "@/components/OwnerVehicleAvailabilityRows";
import type { OwnerAvailabilityOverall, OwnerAvailabilityOverview } from "@/lib/owner-vehicle-availability";

/*
 * Phones and tablets draw the dashboard on pale boxes (html[data-mobile-light]). The pale amber, red
 * and green made for the dark design cannot be read there, so each has a dark version for it.
 */
const HEADLINE: Record<OwnerAvailabilityOverall, { icon: string; tone: string }> = {
  available: { icon: "🟢", tone: "text-emerald [html[data-mobile-light]_&]:!text-[#17692a]" },
  partial: { icon: "🟠", tone: "text-amber-100 [html[data-mobile-light]_&]:!text-[#7a4b00]" },
  unavailable: { icon: "🔴", tone: "text-red-100 [html[data-mobile-light]_&]:!text-[#b42318]" },
  unconfirmed: { icon: "⚪", tone: "text-white" },
  checking: { icon: "⚪", tone: "text-white" },
  unknown: { icon: "⚪", tone: "text-white" },
};

/** The card around the summary, in the colour of the status. */
export const OWNER_AVAILABILITY_CARD_TONE: Record<OwnerAvailabilityOverall, string> = {
  available: "border-emerald/40 bg-emerald/10",
  partial: "border-amber-300/40 bg-amber-500/10",
  unavailable: "border-red-400/40 bg-red-500/10",
  unconfirmed: "border-white/15 bg-navy/70",
  checking: "border-white/15 bg-navy/70",
  unknown: "border-white/15 bg-navy/70",
};

/**
 * Owner Dashboard: the availability status, the vehicles and any exceptions. The Availability page
 * and the Jobs card both draw this, so they always say the same. Display only.
 */
export default function OwnerAvailabilitySummary({ overview, paymentPaused = false }: { overview: OwnerAvailabilityOverview; paymentPaused?: boolean }) {
  const { icon, tone } = HEADLINE[overview.overall];
  return (
    <>
      {paymentPaused ? (
        <div className="mb-3 rounded-xl border border-red-400/50 bg-red-500/15 px-3 py-3" data-owner-payment-paused>
          <p className="text-base font-bold text-red-100 [html[data-mobile-light]_&]:!text-[#8f1d12]">Online payment is paused</p>
          <p className="mt-1 text-sm text-white text-pretty">
            Customers can’t pay online, whatever it says below, until you confirm your availability on the Availability page.
          </p>
        </div>
      ) : null}
      <p className={`text-xl font-extrabold tracking-tight text-pretty sm:text-2xl ${tone}`} data-owner-availability-headline>
        {icon} {overview.headline}
      </p>
      {overview.note ? (
        <p className="mt-1 text-sm text-white/70 text-pretty" data-owner-availability-note>
          {overview.note}
        </p>
      ) : null}
      <OwnerVehicleAvailabilityRows overview={overview} className="mt-3" />
      {overview.requests.length ? (
        <div className="mt-3 rounded-xl border border-amber-300/50 bg-amber-400/15 px-3 py-3" data-owner-availability-exceptions>
          <p className="text-sm font-bold text-amber-100 [html[data-mobile-light]_&]:!text-[#7a4b00]">🟡 Exceptions requiring your approval</p>
          <p className="mt-2 text-sm font-semibold text-white">Saloon and Estate pickups</p>
          <ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-white/85 marker:text-amber-300">
            {overview.requests.map((request, index) => (
              <li key={index}>
                <span className="font-semibold text-white">{request.times}</span> — {request.need}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </>
  );
}
