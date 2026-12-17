import type { DriveChargeMisses } from "@/lib/booking-jobs-api";

/** Owner Dashboard: how often a website price left out the drive-to-pickup charge because it couldn't be measured. */
export default function DriveChargeMissBox({ misses }: { misses: DriveChargeMisses | undefined }) {
  return (
    <div className="mt-6 rounded-xl border border-white/10 bg-navy p-4" data-drive-charge-misses>
      <h3 className="text-lg font-bold text-white">Website prices without the drive-to-pickup charge</h3>
      <p className="mt-2 text-sm text-white/80">Counts price checks where the drive from home couldn’t be measured. These aren’t bookings or lost money, and one customer can check a price several times.</p>
      {misses?.status === "on" ? (
        <dl className="mt-4 grid grid-cols-2 gap-3">
          {([["Last 7 days", misses.last7Days], ["Last 30 days", misses.last30Days]] as const).map(([label, n]) => (
            <div key={label} className="rounded-lg bg-white/5 p-3">
              <dt className="text-xs text-white/70">{label}</dt>
              <dd className="mt-1 text-sm text-white/80">
                {n.atLeast ? "At least " : ""}<strong className="text-2xl text-white">{n.priceChecks}</strong> price {n.priceChecks === 1 ? "check" : "checks"}
              </dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className="mt-3 text-sm text-white/80">{misses?.status === "off" ? "This counter is switched off, so nothing is being counted." : "This count isn’t available right now."}</p>
      )}
    </div>
  );
}
