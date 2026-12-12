/**
 * "Stay Connected With Your Driver" — complimentary driver updates, included with every transfer
 * (standard and Meet & Greet alike). Reusable: full card for page sections, compact for the quote
 * results and booking details so it adds as little scrolling as possible.
 */
export const DRIVER_UPDATES_HEADING = "Stay Connected With Your Driver";
export const DRIVER_UPDATES_DESCRIPTION =
  "No guessing. No unnecessary phone calls. Travel with confidence knowing we’ll keep you informed every step of the way.";
export const DRIVER_UPDATES_BENEFITS = [
  "Instant booking confirmation",
  "Driver on the way notifications",
  "Optional live driver location sharing via WhatsApp",
  "Driver arrival notifications",
  "No additional tracking app required",
] as const;
export const DRIVER_UPDATES_STATEMENT = "Complimentary with every transfer.";
/** One line for the "Book with Confidence" panel. */
export const DRIVER_UPDATES_CONFIDENCE_LINE =
  "Complimentary driver status updates, with optional WhatsApp live location sharing.";

type Props = {
  /** full: page section card. compact: two-line card for quote results and booking details. */
  variant?: "full" | "compact";
  /** dark: navy surfaces (pages). light: white quote card surfaces. */
  tone?: "dark" | "light";
  className?: string;
};

function Tick({ tone }: { tone: "dark" | "light" }) {
  return (
    <span aria-hidden className={`mt-px shrink-0 font-bold ${tone === "light" ? "text-[#16803C]" : "text-emerald"}`}>
      ✓
    </span>
  );
}

export default function DriverUpdatesBenefits({ variant = "full", tone = "dark", className = "" }: Props) {
  const light = tone === "light";
  const surface = light ? "border border-navy/15 bg-white text-navy" : "border border-emerald/25 bg-white/[0.04] text-white";
  const muted = light ? "text-navy/80" : "text-white/75";

  if (variant === "compact") {
    return (
      <section className={`rounded-xl px-3 py-2.5 text-left ${surface} ${className}`} data-driver-updates="compact" aria-label={DRIVER_UPDATES_HEADING}>
        <h3 className="text-sm font-bold leading-tight">{DRIVER_UPDATES_HEADING}</h3>
        <p className={`mt-1 text-xs leading-snug ${muted}`}>
          Booking confirmation, driver on the way and driver arrival updates, plus optional live location sharing via WhatsApp. No tracking app needed.
        </p>
        <p className={`mt-1 text-xs font-semibold ${light ? "text-[#16803C]" : "text-emerald"}`}>{DRIVER_UPDATES_STATEMENT}</p>
      </section>
    );
  }

  return (
    <section
      className={`rounded-2xl p-6 text-left sm:p-8 ${surface} ${className}`}
      data-driver-updates="full"
      aria-labelledby="driver-updates-heading"
    >
      <h2 id="driver-updates-heading" className="text-xl font-bold leading-tight sm:text-2xl">
        {DRIVER_UPDATES_HEADING}
      </h2>
      <p className={`mt-2 max-w-2xl text-sm leading-relaxed ${muted}`}>{DRIVER_UPDATES_DESCRIPTION}</p>
      <ul className="mt-4 grid gap-2 text-sm font-medium sm:grid-cols-2">
        {DRIVER_UPDATES_BENEFITS.map((benefit) => (
          <li key={benefit} className="flex items-start gap-2">
            <Tick tone={tone} />
            <span>{benefit}</span>
          </li>
        ))}
      </ul>
      <p className={`mt-4 text-sm font-bold ${light ? "text-[#16803C]" : "text-emerald"}`}>{DRIVER_UPDATES_STATEMENT}</p>
    </section>
  );
}
