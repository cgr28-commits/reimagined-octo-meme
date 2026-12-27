"use client";

import OwnerAvailabilitySummary, { OWNER_AVAILABILITY_CARD_TONE } from "@/components/OwnerAvailabilitySummary";
import { useOwnerAvailabilityStatus } from "@/lib/use-owner-availability-status";

type OwnerLiveAvailabilityCardProps = {
  ownerKey: string;
  onOpenAvailability: () => void;
};

/** The same status as the Availability page, from the same loader and drawn by the same component: the two cannot disagree. */
export default function OwnerLiveAvailabilityCard({
  ownerKey,
  onOpenAvailability,
}: OwnerLiveAvailabilityCardProps) {
  const { view: status, review } = useOwnerAvailabilityStatus(ownerKey);

  return (
    <div
      data-owner-live-availability
      data-availability-state={status.overall}
      className={`relative mb-4 w-full min-w-0 max-w-full rounded-2xl border p-4 text-left ${OWNER_AVAILABILITY_CARD_TONE[status.overall]}`}
    >
      <p className="mb-1 text-xs font-semibold uppercase tracking-wider text-white/55">Booking status</p>
      <OwnerAvailabilitySummary overview={status} paymentPaused={review?.phase === "paused"} />
      {/* The button covers the whole card, so a tap anywhere on it still opens Availability. */}
      <button
        type="button"
        onClick={onOpenAvailability}
        className="mt-3 text-sm font-semibold text-white/80 after:absolute after:inset-0 after:rounded-2xl after:content-['']"
      >
        Open availability
      </button>
    </div>
  );
}
