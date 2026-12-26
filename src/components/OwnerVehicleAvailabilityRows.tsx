import type { CurrentAvailabilityState } from "../../shared/smart-availability";
import type { OwnerAvailabilityOverview } from "@/lib/owner-vehicle-availability";

const DOT: Record<CurrentAvailabilityState, string> = {
  available: "bg-emerald",
  request_only: "bg-amber-400",
  unavailable: "bg-red-400",
};

const TONE: Record<CurrentAvailabilityState, string> = {
  available: "text-emerald",
  request_only: "text-amber-200",
  unavailable: "text-red-200",
};

/**
 * Owner Dashboard, Availability: one row for each vehicle with its own live status.
 * Display only. The statuses come from `resolveCurrentAvailabilityStatusByVehicle`.
 */
export default function OwnerVehicleAvailabilityRows({
  overview,
  className = "",
}: {
  overview: OwnerAvailabilityOverview;
  className?: string;
}) {
  return (
    <ul
      className={`divide-y divide-white/10 rounded-xl border border-white/10 bg-navy/60 ${className}`}
      aria-label="Availability by vehicle"
      data-owner-vehicle-availability
    >
      {overview.vehicles.map((vehicle) => (
        <li
          key={vehicle.key}
          className="flex items-baseline justify-between gap-x-4 px-3 py-2.5"
          data-vehicle={vehicle.key}
          data-vehicle-state={vehicle.state}
        >
          <span className="shrink-0 text-sm font-semibold text-white">{vehicle.label}</span>
          {/* Phones: the status over its end time, both to the right, so every row lines up whatever
              its length. From 640px: one line. */}
          <span className="flex min-w-0 flex-col items-end text-right sm:flex-row sm:items-baseline sm:gap-x-1.5">
            <span className={`inline-flex items-center gap-2 text-sm font-semibold ${TONE[vehicle.state]}`}>
              <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${DOT[vehicle.state]}`} />
              {vehicle.stateLabel}
            </span>
            {vehicle.untilText ? (
              <span className="text-xs text-white/70 sm:text-sm">{vehicle.untilText}</span>
            ) : null}
          </span>
        </li>
      ))}
    </ul>
  );
}
