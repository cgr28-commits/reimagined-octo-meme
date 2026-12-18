import { holidayPricingNotices } from "@/lib/festive-pricing-notice";

/**
 * Subtle holiday pricing explanation. "full" (under the quoted fare) gives the title and the
 * date-specific explanation; "reminder" (booking summary) gives one short line. Display only:
 * it never changes the price, and renders nothing on ordinary dates.
 */
export default function FestivePricingNotice({
  outboundDate,
  returnJourney = false,
  returnDate,
  variant = "full",
  className = "",
}: {
  outboundDate?: string | null;
  returnJourney?: boolean;
  returnDate?: string | null;
  variant?: "full" | "reminder";
  className?: string;
}) {
  const notices = holidayPricingNotices({ outboundDate, returnJourney, returnDate });
  if (!notices.length) return null;
  return (
    <div
      className={`space-y-2 text-left ${className}`}
      data-festive-pricing-notice={notices.map(n => n.kind).join(" ")}
      data-festive-pricing-variant={variant}
    >
      {notices.map((notice) => (
        <div key={notice.kind} className="flex items-start gap-2" role="note" data-holiday-notice={notice.kind}>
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
          {variant === "reminder" ? (
            <p className="min-w-0 text-xs leading-relaxed text-white/75">{notice.reminder}</p>
          ) : (
            <p className="min-w-0 text-xs leading-relaxed text-white/75">
              <span className="block font-semibold text-white/90">{notice.title}</span>
              {notice.text}
            </p>
          )}
        </div>
      ))}
    </div>
  );
}
