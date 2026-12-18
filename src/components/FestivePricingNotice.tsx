import { HOLIDAY_NOTICES, holidayPricingNotices } from "@/lib/festive-pricing-notice";

/**
 * Subtle holiday pricing explanation shown directly under the quoted fare and on the booking
 * summary. Display only: it never changes the price, and renders nothing on ordinary dates.
 */
export default function FestivePricingNotice({
  outboundDate,
  returnJourney = false,
  returnDate,
  className = "",
}: {
  outboundDate?: string | null;
  returnJourney?: boolean;
  returnDate?: string | null;
  className?: string;
}) {
  const kinds = holidayPricingNotices({ outboundDate, returnJourney, returnDate });
  if (!kinds.length) return null;
  return (
    <div className={`space-y-2 text-left ${className}`} data-festive-pricing-notice={kinds.join(" ")}>
      {kinds.map((kind) => (
        <div key={kind} className="flex items-start gap-2" role="note" data-holiday-notice={kind}>
          <svg
            aria-hidden="true"
            viewBox="0 0 20 20"
            className="mt-0.5 h-4 w-4 shrink-0 text-emerald"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
          >
            <circle cx="10" cy="10" r="8" />
            <path d="M10 9v5" strokeLinecap="round" />
            <circle cx="10" cy="6.2" r="0.6" fill="currentColor" stroke="none" />
          </svg>
          <p className="min-w-0 text-xs leading-relaxed text-white/75">
            <span className="block font-semibold text-white/90">{HOLIDAY_NOTICES[kind].title}</span>
            {HOLIDAY_NOTICES[kind].text}
          </p>
        </div>
      ))}
    </div>
  );
}
