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
  tone = "dark",
  className = "",
}: {
  outboundDate?: string | null;
  returnJourney?: boolean;
  returnDate?: string | null;
  variant?: "full" | "reminder";
  /** "dark" on navy panels (default); "light" on the white result cards. */
  tone?: "dark" | "light";
  className?: string;
}) {
  const notices = holidayPricingNotices({ outboundDate, returnJourney, returnDate });
  if (!notices.length) return null;
  const body = tone === "light" ? "text-[#24364f]" : "text-white/75";
  const heading = tone === "light" ? "text-[#071C38]" : "text-white/90";
  const icon = tone === "light" ? "text-[#16803C]" : "text-emerald";
  return (
    <div
      className={`space-y-2 text-left ${className}`}
      data-festive-pricing-notice={notices.map(n => n.kind).join(" ")}
      data-festive-pricing-variant={variant}
      data-festive-pricing-tone={tone}
    >
      {notices.map((notice) => (
        <div key={notice.kind} className="flex items-start gap-2" role="note" data-holiday-notice={notice.kind}>
          <svg
            aria-hidden="true"
            viewBox="0 0 20 20"
            className={`mt-0.5 h-4 w-4 shrink-0 ${icon}`}
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
          >
            <circle cx="10" cy="10" r="8" />
            <path d="M10 9v5" strokeLinecap="round" />
            <circle cx="10" cy="6.2" r="0.6" fill="currentColor" stroke="none" />
          </svg>
          {variant === "reminder" ? (
            <p className={`min-w-0 text-xs leading-relaxed ${body}`}>{notice.reminder}</p>
          ) : (
            <p className={`min-w-0 text-xs leading-relaxed ${body}`}>
              <span className={`block font-semibold ${heading}`}>{notice.title}</span>
              {notice.text}
            </p>
          )}
        </div>
      ))}
    </div>
  );
}
