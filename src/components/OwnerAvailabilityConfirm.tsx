"use client";

import { useState } from "react";
import type { AvailabilityReview } from "@/lib/smart-ops-api";

/**
 * The owner checks his blocks and settings, and confirms them. Everything he confirms is listed here, from the one
 * answer that the confirmation belongs to: nothing else on the page is part of it.
 */
export default function OwnerAvailabilityConfirm({
  review,
  current,
  now,
  busy,
  onRefresh,
  onConfirm,
}: {
  review: AvailabilityReview;
  /** False: the last check failed, so this may be out of date and cannot be confirmed. */
  current: boolean;
  now: Date;
  busy: boolean;
  onRefresh: () => void;
  onConfirm: (setAgain: boolean) => void;
}) {
  const [checked, setChecked] = useState(false);
  const [setAgain, setSetAgain] = useState(false);
  const waiting = now.getTime() < Date.parse(review.readyAt);
  const paused = review.phase === "paused";
  const ink = "text-amber-100 [html[data-mobile-light]_&]:!text-[#7a4b00]";
  const tick = "mt-3 flex min-h-11 items-center gap-3 text-base text-white";
  const list = (items: string[]) => (
    <ul className="mt-1 list-disc space-y-1 pl-5 text-base text-white">
      {items.map((item, index) => (
        <li key={index}>{item}</li>
      ))}
    </ul>
  );
  return (
    <div className="rounded-2xl border border-amber-300/50 bg-amber-400/15 p-4 sm:p-5" data-owner-availability-confirm={review.phase}>
      <h2 className={`text-lg font-bold ${ink}`}>{paused ? "Online payment is paused" : "Switch on safer online booking"}</h2>
      <p className="mt-1 text-base text-white text-pretty">
        {paused
          ? "The website is not certain it has your latest settings. Customers can’t pay online until you confirm this list."
          : "Once on, customers can’t pay online if the website isn’t certain when you’re free. Bookings carry on as normal until you switch it on."}
      </p>
      {review.missing.length ? (
        <div className="mt-3">
          <p className={`text-base font-semibold ${ink}`}>Here before, but not now:</p>
          {list(review.missing)}
        </div>
      ) : null}
      <p className={`mt-3 text-base font-semibold ${ink}`}>Your blocks and unavailable periods</p>
      {review.blocks.length ? list(review.blocks) : <p className="mt-1 text-base text-white">None</p>}
      <p className={`mt-3 text-base font-semibold ${ink}`}>Your booking settings</p>
      <dl className="mt-1 divide-y divide-white/10 text-base text-white">
        {review.settings.map(([name, value]) => (
          <div key={name} className="flex justify-between gap-4 py-1.5">
            <dt>{name}</dt>
            <dd className="text-right font-semibold">{value}</dd>
          </div>
        ))}
      </dl>
      {review.incomplete ? (
        <p className={`mt-3 text-base font-semibold text-pretty ${ink}`}>
          Some of your saved settings were lost. The list shows what will be used. Change anything that is wrong further down this page first.
        </p>
      ) : null}
      {current ? (
        <>
          <label className={tick}>
            <input type="checkbox" className="h-6 w-6 shrink-0" checked={checked} onChange={(event) => setChecked(event.target.checked)} />
            I have checked this list
          </label>
          {review.incomplete ? (
            <label className={tick}>
              <input type="checkbox" className="h-6 w-6 shrink-0" checked={setAgain} onChange={(event) => setSetAgain(event.target.checked)} />
              I have put back everything that was lost
            </label>
          ) : null}
          <button
            type="button"
            disabled={!checked || (review.incomplete && !setAgain) || waiting || busy}
            onClick={() => onConfirm(setAgain)}
            className="mt-2 min-h-12 w-full rounded-xl bg-emerald px-4 text-base font-bold text-navy disabled:opacity-60"
          >
            {waiting ? "Ready in about two minutes" : busy ? "Confirming…" : paused ? "These are right" : "These are right: switch it on"}
          </button>
        </>
      ) : (
        <div className="mt-3" data-owner-availability-not-current>
          <p className={`text-base font-semibold text-pretty ${ink}`}>This list could not be checked just now, so it can’t be confirmed.</p>
          <button type="button" onClick={onRefresh} className="mt-2 min-h-12 w-full rounded-xl border border-white/30 px-4 text-base font-bold text-white">
            Check again
          </button>
        </div>
      )}
    </div>
  );
}
