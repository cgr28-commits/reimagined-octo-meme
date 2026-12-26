"use client";

import { useOwnerAvailabilityStatus } from "@/lib/use-owner-availability-status";

type OwnerLiveAvailabilityCardProps = {
  ownerKey: string;
  onOpenAvailability: () => void;
};

const LOOK = {
  available: { icon: "🟢", tone: "border-emerald/40 bg-emerald/10 text-emerald" },
  partial: { icon: "🟠", tone: "border-amber-300/40 bg-amber-500/10 text-amber-100" },
  unavailable: { icon: "🔴", tone: "border-red-400/40 bg-red-500/10 text-red-100" },
  unconfirmed: { icon: "⚪", tone: "border-white/15 bg-navy/70 text-white" },
  checking: { icon: "⚪", tone: "border-white/15 bg-navy/70 text-white" },
  unknown: { icon: "⚪", tone: "border-white/15 bg-navy/70 text-white" },
} as const;

/** The same status as the Availability page, from the same loader: the two cannot disagree. */
export default function OwnerLiveAvailabilityCard({
  ownerKey,
  onOpenAvailability,
}: OwnerLiveAvailabilityCardProps) {
  const { view: status } = useOwnerAvailabilityStatus(ownerKey);
  const { icon, tone } = LOOK[status.overall];

  return (
    <button
      type="button"
      onClick={onOpenAvailability}
      data-owner-live-availability
      data-availability-state={status.overall}
      className={`mb-4 w-full min-w-0 max-w-full rounded-2xl border p-4 text-left ${tone}`}
    >
      <p className="text-xs font-semibold uppercase tracking-wider text-white/55">Booking status</p>
      <p className="mt-1 text-xl font-extrabold tracking-tight">
        {icon} {status.headline}
      </p>
      <p className="mt-1 text-sm text-white/75 text-pretty">{status.detail}</p>
      {status.requestNote ? <p className="mt-1 text-sm text-white/75 text-pretty">{status.requestNote}</p> : null}
      <p className="mt-2 text-sm font-semibold text-white/80">Open availability</p>
    </button>
  );
}
