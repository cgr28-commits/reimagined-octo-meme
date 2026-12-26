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
 * Owner Dashboard, Availability: one row for each vehicle with its own live status, and how
 * it is sold when that is not simply online ("On request", "Not offered online").
 * Display only. The statuses come from `resolveCurrentAvailabilityStatusByVehicle`.
 */
export default function OwnerVehicleAvailabilityRows({
  overview,
  className = "",
}: {
  overview: OwnerAvailabilityOverview;
  className?: string;
}) {
  if (!overview.vehicles.length) return null;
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
          data-vehicle-state={vehicle.offered ? vehicle.state : "not_offered"}
        >
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-sm font-semibold text-white">
            {vehicle.label}
            {vehicle.offered && vehicle.sellingLabel ? (
              <span className="text-xs font-medium text-white/65" data-vehicle-selling>{vehicle.sellingLabel}</span>
            ) : null}
          </span>
          {/* Phones: the status over its end time, both to the right, so every row lines up whatever
              its length. From 640px: one line. */}
          <span className="flex min-w-0 flex-col items-end text-right sm:flex-row sm:items-baseline sm:gap-x-1.5">
            <span className={`inline-flex items-center gap-2 text-sm font-semibold ${vehicle.offered ? TONE[vehicle.state] : "text-white/65"}`}>
              <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${vehicle.offered ? DOT[vehicle.state] : "bg-white/40"}`} />
              {vehicle.offered ? vehicle.stateLabel : vehicle.sellingLabel}
            </span>
            {vehicle.offered && vehicle.untilText ? (
              <span className="text-xs text-white/70 sm:text-sm">{vehicle.untilText}</span>
            ) : null}
          </span>
        </li>
      ))}
    </ul>
  );
}
