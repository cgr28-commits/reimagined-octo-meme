/**
 * Quotation clarity (issue #1390): the two journey amounts of a return quotation, and the
 * reassurance-first value panel with its optional meter estimate.
 *
 * Presentation only. Every figure and sentence comes from the shared, read-only modules
 * (shared/return-leg-breakdown.ts, shared/quote-value-message.ts). These components price nothing.
 *
 * ReturnJourneyAmounts is shown by the website price breakdown (QuoteFareTrust.tsx), under "Amount
 * payable", when the two amounts add up to it. The value panel and the owner's note are NOT mounted
 * on any page: they are rendered by scripts/build-quote-clarity-preview.tsx with fictional data, and
 * connecting them is a separate, owner-approved step.
 *
 * Colours follow the brand rules in AGENTS.md: on navy, white and the quote's secondary ink; on
 * white, navy text and the darker green for small text (emerald is never small text on white).
 */

import type { QuoteValueMessage } from "../../shared/quote-value-message";
import type { OwnerEnteredLegAmounts, ReturnLegBreakdown } from "../../shared/return-leg-breakdown";

type Tone = "navy" | "light";

const INK: Record<Tone, { title: string; label: string; value: string; note: string; rule: string; accent: string }> = {
  navy: {
    title: "text-white",
    label: "quote-secondary",
    value: "text-white/80",
    note: "quote-secondary",
    rule: "border-white/10",
    accent: "text-emerald",
  },
  light: {
    title: "text-[#071C38]",
    label: "text-[#475569]",
    value: "text-[#071C38]",
    note: "text-[#5b6b80]",
    rule: "border-[#071C38]/10",
    accent: "text-[#16803C]",
  },
};

/**
 * "Outbound £39.10 / Return £42.90" under a return quotation's price breakdown.
 * Renders nothing when the journey amounts cannot be shown: a total is never split by guesswork.
 */
export function ReturnJourneyAmounts({
  legs,
  outboundWhen,
  returnWhen,
  tone = "navy",
  className = "",
}: {
  legs: ReturnLegBreakdown | null | undefined;
  /** "Wed 10 Feb, 9:30am" for each journey, when the quotation has its dates. */
  outboundWhen?: string;
  returnWhen?: string;
  tone?: Tone;
  className?: string;
}) {
  if (!legs?.ok) return null;
  const ink = INK[tone];
  const discounted = legs.returnSavingPence > 0;
  const feesIncluded = legs.outbound.nonDiscountablePence > 0 || legs.return.nonDiscountablePence > 0;
  const rows = [
    { key: "outbound", label: "Outbound", when: outboundWhen, amount: legs.outbound.amountLabel },
    { key: "return", label: "Return", when: returnWhen, amount: legs.return.amountLabel },
  ];
  return (
    <div className={`mt-2 border-t pt-2 text-xs leading-snug ${ink.rule} ${className}`} data-return-journey-amounts>
      {/* Paragraphs, not spans: the site's light quote surfaces recolour p, dt and dd, so every line
          here stays readable on the white breakdown box as well as on navy. */}
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <p className={`font-semibold ${ink.title}`}>Your two journeys</p>
        {discounted ? <p className={ink.note}>after your {legs.returnDiscountPercentLabel} return discount</p> : null}
      </div>
      <dl className="mt-1 space-y-0.5">
        {rows.map((row) => (
          <div key={row.key} className="flex justify-between gap-3" data-return-journey-amount={row.key}>
            <dt className={ink.label}>
              {row.label}
              {row.when ? <span className="whitespace-nowrap"> · {row.when}</span> : null}
            </dt>
            <dd className={`shrink-0 tabular-nums ${ink.value}`}>{row.amount}</dd>
          </div>
        ))}
      </dl>
      <p className={`mt-1 text-[11px] leading-snug ${ink.note}`}>
        Together {legs.totalLabel}, the amount payable.
        {feesIncluded ? " Each journey includes its own airport charges and tolls." : ""}
      </p>
    </div>
  );
}

/**
 * The owner's view when they type a return price themselves (Quick Quote with a typed fare,
 * "Send a price"). Without amounts for each journey the customer is shown the total for both
 * journeys. Amounts the owner types are shown to the customer only when they add up exactly.
 */
export function OwnerJourneyAmountsNote({
  totalLabel,
  entered,
  className = "",
}: {
  totalLabel: string;
  entered: OwnerEnteredLegAmounts;
  className?: string;
}) {
  const ink = INK.light;
  return (
    <div className={`rounded-xl border border-[#071C38]/15 bg-white px-3.5 py-3 text-sm leading-snug ${className}`} data-owner-journey-amounts>
      <p className={`font-semibold ${ink.title}`}>What the customer sees</p>
      {entered.ok ? (
        <p className={`mt-1 ${ink.label}`}>
          Fixed return fare {entered.totalLabel}. Outbound {entered.outboundLabel}; return {entered.returnLabel}.
        </p>
      ) : (
        <p className={`mt-1 ${ink.label}`}>Fixed return fare {totalLabel} for both journeys. No amount is shown for each journey.</p>
      )}
      {!entered.ok && entered.reason !== "not_entered" ? (
        <p className="mt-2 rounded-lg bg-[#FEF2F2] px-2.5 py-2 text-[13px] font-medium text-[#991B1B]" role="alert">
          {entered.message}
        </p>
      ) : null}
      {entered.ok ? <p className={`mt-2 text-[13px] font-medium ${ink.accent}`}>✓ The two journeys add up to {entered.totalLabel}.</p> : null}
    </div>
  );
}

/**
 * Reassurance first, then the fixed price, then the meter estimate when one can be supported.
 * For a quotation on Christmas Eve, Christmas Day, New Year's Eve or New Year's Day, and as the
 * shape of a reply to a customer who says the price is expensive.
 */
export function QuoteValuePanel({ message, tone = "navy", className = "" }: { message: QuoteValueMessage; tone?: Tone; className?: string }) {
  const ink = INK[tone];
  const frame = tone === "navy" ? "border-emerald/25 bg-emerald/[0.06]" : "border-[#071C38]/15 bg-white";
  const [heading, ...rest] = message.reassurance.split(". ");
  return (
    <div className={`rounded-xl border px-3.5 py-3 ${frame} ${className}`} data-quote-value-panel>
      <p className={`text-sm font-semibold ${ink.accent}`}>{heading}</p>
      <p className={`mt-1.5 text-xs leading-snug ${tone === "navy" ? "text-white/88" : ink.label}`}>{rest.join(". ")}</p>
      <p className={`mt-2 text-sm font-semibold leading-snug ${ink.title}`}>{message.price}</p>
      {message.comparison.length ? (
        <div className={`mt-2 border-t pt-2 ${ink.rule}`} data-quote-meter-estimate>
          <p className={`text-[11px] font-semibold uppercase tracking-wider ${ink.note}`}>Metered taxi estimate (for information)</p>
          {message.comparison.map((line) => (
            <p key={line} className={`mt-1 text-xs leading-snug ${ink.label}`}>
              {line}
            </p>
          ))}
        </div>
      ) : null}
      <p className={`mt-2 text-xs leading-snug ${ink.label}`}>{message.covers}</p>
      <ul className="mt-1.5 space-y-1">
        {message.benefits.map((line) => (
          <li key={line} className={`flex gap-2 text-xs leading-snug ${tone === "navy" ? "text-white/88" : ink.label}`}>
            <span className={`shrink-0 font-semibold ${ink.accent}`} aria-hidden>
              ✓
            </span>
            <span>{line}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
