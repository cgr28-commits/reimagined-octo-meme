"use client";

import { withBasePath } from "@/lib/paths";
import { googleReviewsAriaLabel, useGoogleReviewSummary } from "@/lib/google-review-summary";
import { GOOGLE_BUSINESS_PROFILE_URL } from "../../shared/google-business-profile";

/**
 * "★★★★★ 5.0 from N Google reviews" — links to the Business Profile.
 * Numbers come only from the shared live source (src/lib/google-review-summary.ts): the last
 * successfully retrieved rating and count. Until they are known, they are left out.
 */
export default function GoogleReviewsBadge({
  className = "",
  variant = "pill",
}: {
  className?: string;
  /** "panel": the desktop navy panel's larger strip. Same live numbers and link. */
  variant?: "pill" | "panel" | "compact" | "confidence";
}) {
  const summary = useGoogleReviewSummary();
  const { rating, count } = summary;
  const ratingStrong = rating ? <><strong>{rating}</strong> · </> : null;
  const countText = count ? `${count} Google reviews` : "Google reviews";

  if (variant === "compact") {
    return (
      <a
        href={GOOGLE_BUSINESS_PROFILE_URL}
        target="_blank"
        rel="noopener noreferrer"
        data-reviews-compact
        className={className}
        aria-label={googleReviewsAriaLabel(summary)}
      >
        {/* Phones (owner, 17 Nov 2026): multicolour Google "G" (Icons8 flat-color-icons, MIT) before the stars,
            and "5.0 · N Google reviews". Hidden by default; mobile-home-mockup.css shows the G up to 1199px
            (phones and tablets) and the shorter text on phones. */}
        <img data-reviews-google-g src={withBasePath("/images/google-g.svg")} alt="" width={18} height={18} hidden aria-hidden="true" />
        <span data-reviews-stars aria-hidden="true">★★★★★</span>
        <span data-reviews-text-phone hidden aria-hidden="true">
          {ratingStrong}{countText}
        </span>
        <span data-reviews-text aria-hidden="true">
          {rating ? <><strong>{rating}</strong> on Google</> : "Reviews on Google"}{count ? ` · ${count} reviews` : ""}
        </span>
      </a>
    );
  }

  if (variant === "confidence") {
    // "Book with confidence" line on phones (owner, 17 Nov 2026): Google G, gold stars, live rating and count.
    return (
      <a
        href={GOOGLE_BUSINESS_PROFILE_URL}
        target="_blank"
        rel="noopener noreferrer"
        data-reviews-confidence
        className={className}
        aria-label={googleReviewsAriaLabel(summary)}
      >
        <img data-reviews-google-g src={withBasePath("/images/google-g.svg")} alt="" width={18} height={18} aria-hidden="true" />
        <span data-reviews-stars aria-hidden="true">★★★★★</span>
        <span aria-hidden="true">
          {ratingStrong}{countText}
        </span>
      </a>
    );
  }

  if (variant === "panel") {
    return (
      <a
        href={GOOGLE_BUSINESS_PROFILE_URL}
        target="_blank"
        rel="noopener noreferrer"
        data-reviews-panel
        className={className}
        aria-label={googleReviewsAriaLabel(summary, " — read them on Google")}
      >
        {/* Desktop homepage (owner, 17 Nov 2026): multicolour Google "G" before the score; hidden unless desktop-home-premium.css shows it. */}
        <img data-reviews-google-g src={withBasePath("/images/google-g.svg")} alt="" width={20} height={20} hidden aria-hidden="true" />
        <span data-reviews-score aria-hidden="true">
          {rating ? <strong>{rating}</strong> : null}
          <span data-reviews-stars>★★★★★</span>
        </span>
        <span data-reviews-meta aria-hidden="true">
          <span>{countText}</span>
          <span data-reviews-source>Read on Google ↗</span>
        </span>
      </a>
    );
  }

  return (
    <a
      href={GOOGLE_BUSINESS_PROFILE_URL}
      target="_blank"
      rel="noopener noreferrer"
      className={`inline-flex min-h-11 items-center gap-2 rounded-full border border-white/15 bg-white/5 px-3 py-1.5 text-sm lg:min-h-0 text-white/85 transition-colors hover:border-emerald/40 hover:text-white ${className}`}
      aria-label={googleReviewsAriaLabel(summary, " — read them on Google")}
    >
      {/* Owner, 17 Nov 2026: multicolour Google "G" immediately before the gold stars, on every page that shows this badge. */}
      <img data-reviews-google-g src={withBasePath("/images/google-g.svg")} alt="" width={16} height={16} className="h-4 w-4 shrink-0" aria-hidden="true" />
      <span data-reviews-stars className="-ml-1 tracking-tight text-amber-300" aria-hidden="true">
        ★★★★★
      </span>
      <span>
        {rating ? <><strong className="font-semibold text-white">{rating}</strong> from </> : null}
        {count ? `${count} Google reviews` : rating ? "Google reviews" : "Our Google reviews"}
      </span>
    </a>
  );
}
