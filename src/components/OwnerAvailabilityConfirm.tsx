"use client";

import { useState } from "react";
import type { AvailabilityConfirmation } from "@/lib/smart-ops-api";

/**
 * After an update to the website, the owner checks that his blocks and periods are right. Until he does,
 * the server either refuses online payment or goes by the newest settings it knows: this says which.
 */
export default function OwnerAvailabilityConfirm({
  confirmation,
  now,
  busy,
  onConfirm,
}: {
  confirmation: AvailabilityConfirmation;
  now: Date;
  busy: boolean;
  onConfirm: () => void;
}) {
  const [checked, setChecked] = useState(false);
  const waiting = now.getTime() < Date.parse(confirmation.readyAt);
  const incomplete = Object.values(confirmation.records).some((record) => !record.complete);
  const ink = "text-amber-100 [html[data-mobile-light]_&]:!text-[#7a4b00]";
  return (
    <div className="rounded-2xl border border-amber-300/50 bg-amber-400/15 p-4 sm:p-5" data-owner-availability-confirm>
      <h2 className={`text-lg font-bold ${ink}`}>
        {confirmation.paymentPaused ? "Online payment is paused" : "Please check your availability"}
      </h2>
      <p className="mt-1 text-base text-white text-pretty">
        The website was updated. Check that every block and unavailable period on this page is right
        {confirmation.paymentPaused ? ". Customers can’t pay online until you confirm." : ", then confirm."}
      </p>
      {incomplete ? (
        <p className={`mt-2 text-base font-semibold text-pretty ${ink}`}>
          Some saved settings could not be read. Put back anything that is missing first.
        </p>
      ) : null}
      {confirmation.missing.length ? (
        <div className="mt-2">
          <p className={`text-base font-semibold ${ink}`}>These were here before and are not now:</p>
          <ul className="mt-1 list-disc space-y-1 pl-5 text-base text-white">
            {confirmation.missing.map((label, index) => (
              <li key={index}>{label}</li>
            ))}
          </ul>
        </div>
      ) : null}
      <label className="mt-3 flex min-h-11 items-center gap-3 text-base text-white">
        <input type="checkbox" className="h-6 w-6 shrink-0" checked={checked} onChange={(event) => setChecked(event.target.checked)} />
        I have checked my blocks and unavailable periods
      </label>
      <button
        type="button"
        disabled={!checked || waiting || busy}
        onClick={onConfirm}
        className="mt-2 min-h-12 w-full rounded-xl bg-emerald px-4 text-base font-bold text-navy disabled:opacity-60"
      >
        {waiting ? "Ready in about two minutes" : busy ? "Confirming…" : "These are right"}
      </button>
    </div>
  );
}
