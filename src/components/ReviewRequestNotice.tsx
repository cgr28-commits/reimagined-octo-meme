"use client";

import { useEffect, useId, useState } from "react";
import { fetchReviewNoticeConfig, reviewNoticeBuildEnabled, setReviewNoticeState, type ReviewNoticeConfig } from "@/lib/review-link-api";

/**
 * The review line on the booking forms (owner's choice of 19 Dec 2026): one sentence saying a
 * review request may follow the journey, with a "No thanks" tick box.
 *
 * Renders nothing, and asks the server nothing, unless the site was built with
 * NEXT_PUBLIC_REVIEW_NOTICE=1 (set only when the owner approves go-live) and the owner has the
 * line switched on in the dashboard. The booking itself never depends on it.
 *
 * The wording uses the same text class as the terms tick box above it (text-white/92), which the
 * site already recolours on every surface the booking forms appear on: white cards on phones and
 * on the laptop tour form, and the navy payment panel of the laptop checkout. The sentence is a
 * span, not a paragraph, so the payment panel's centred footnote style does not catch it.
 */
export default function ReviewRequestNotice({ startAsNoThanks = false }: {
  /** They ticked "No thanks" on the page before this one. */
  startAsNoThanks?: boolean;
} = {}) {
  const [config, setConfig] = useState<ReviewNoticeConfig | null>(null);
  const [noThanks, setNoThanks] = useState(startAsNoThanks);
  const sentenceId = useId();

  useEffect(() => {
    if (!reviewNoticeBuildEnabled()) return;
    let cancelled = false;
    void fetchReviewNoticeConfig().then((value) => {
      if (!cancelled) setConfig(value);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    setReviewNoticeState(sentenceId, { shown: Boolean(config), noThanks });
    return () => setReviewNoticeState(sentenceId, null);
  }, [config, noThanks, sentenceId]);

  if (!config) return null;

  return (
    <div data-review-request-notice className="px-1 py-1 text-left sm:px-0">
      <span id={sentenceId} className="block text-xs leading-snug text-white/92 sm:text-sm [[data-checkout-aside]_&]:text-[0.8rem]">
        {config.text}
      </span>
      <label className="mt-1 flex min-h-11 cursor-pointer items-center gap-3">
        <input
          type="checkbox"
          checked={noThanks}
          onChange={(event) => setNoThanks(event.target.checked)}
          aria-describedby={sentenceId}
          className="h-5 w-5 shrink-0 rounded border-white/40 bg-navy-dark text-emerald focus:ring-emerald/30"
        />
        <span className="text-xs leading-snug text-white/92 sm:text-sm">{config.optOutLabel}</span>
      </label>
    </div>
  );
}
