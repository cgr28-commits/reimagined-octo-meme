"use client";

import type { AirportAccessChoice } from "../../shared/meet-greet";
import { formatMeetGreetGbp, MEET_GREET_CHECKOUT_BENEFITS, MEET_GREET_PRICING_RULE, standardPickupExplanation } from "../../shared/meet-greet";

type Props = {
  leg: "outbound" | "return";
  airportCode: "BFS" | "BHD";
  service: "pick-up" | "drop-off";
  choice: AirportAccessChoice;
  onChange: (choice: AirportAccessChoice) => void;
  freeAvailable: boolean;
  meetGreetIncluded: boolean;
  terminalFee: number;
  meetGreetFee: number;
  /** Desktop: already offered under the vehicles, so the checkout copy is hidden by CSS (1200px+). */
  meetGreetOfferedEarlier?: boolean;
  /** Checkout: the customer must answer Yes or No for Meet & Greet before paying (no default). */
  requireDecision?: boolean;
  decided?: boolean;
  decisionError?: boolean;
  onDecide?: () => void;
  /**
   * Owner switch "Always include Belfast airport access charges" (19 Dec 2026): no free Long Stay
   * choice; the terminal charge is part of the price and shown as included.
   */
  terminalIncluded?: boolean;
};

export default function TerminalAccessOptions(props: Props) {
  const { leg, airportCode, service, choice, onChange, freeAvailable, meetGreetIncluded,
    terminalFee, meetGreetFee, meetGreetOfferedEarlier = false,
    requireDecision = false, decided = true, decisionError = false, onDecide, terminalIncluded = false } = props;
  const id = `${leg}-${airportCode}-${service}`;
  const meetGreet = choice === "meet-greet" || meetGreetIncluded;
  /** Paid Meet & Greet while the terminal charge is always part of the fare: added on top of it (25 Dec 2026). */
  const meetGreetOnTop = terminalIncluded && !meetGreetIncluded && MEET_GREET_PRICING_RULE === "on-top";
  const pickup = service === "pick-up";
  const direction = pickup ? "Pickup" : "Drop-off";
  const name = airportCode === "BFS" ? "Belfast International" : "Belfast City";
  const walk = airportCode === "BFS" ? "4 minutes" : "5–10 minutes";
  const price = (fee: number) => `${fee > 0 ? "+" : ""}${formatMeetGreetGbp(fee)}`;
  const card = (selected: boolean) => `grid min-h-11 cursor-pointer grid-cols-[1rem_minmax(0,1fr)_auto] items-start gap-x-2.5 gap-y-1 rounded-xl border px-3 py-2.5 text-sm text-white transition-colors focus-within:ring-2 focus-within:ring-emerald ${selected ? "border-emerald/50 bg-emerald/5" : "border-white/20 bg-white/[0.03]"}`;
  return <div className="min-w-0 space-y-2.5 text-left" data-terminal-access={id}>
    <header>
      {leg === "return" && <p className="mb-0.5 text-xs font-medium text-white/65">Return journey</p>}
      <h3 className="text-sm font-semibold leading-snug text-white">Airport {direction} — {name}</h3>
      <p className="mt-1 text-xs text-white/70">{pickup ? (meetGreet ? "Meet & Greet: your driver meets you inside Arrivals with a name board." : terminalIncluded && !requireDecision ? "Your driver meets you at the terminal." : "Choose how you’d like to meet your driver.") : terminalIncluded ? "Your driver drops you at the terminal." : "Choose where you’d like your driver to drop you off."}</p>
    </header>
    {pickup && requireDecision && <fieldset className="min-w-0 space-y-2" data-meet-greet-choice aria-required="true" aria-invalid={decisionError && !decided ? true : undefined}>
      <legend className="sr-only">Would you like Meet &amp; Greet at arrivals?</legend>
      <div className="flex items-start justify-between gap-3">
        <div><h3 className="text-base font-bold leading-tight text-white">Airport Meet &amp; Greet</h3><p className="mt-0.5 text-xs text-white/80">A stress-free arrival experience</p></div>
        <div className="text-right"><p className="text-2xl font-bold leading-none text-emerald">{formatMeetGreetGbp(meetGreetFee)}</p><p className="mt-0.5 text-[11px] leading-tight text-white/80">One price for your entire party</p></div>
      </div>
      <ul className="space-y-1 text-xs leading-snug text-white/85">
        {MEET_GREET_CHECKOUT_BENEFITS.map((benefit) => <li key={benefit} className="flex items-start gap-1.5"><span aria-hidden className="font-bold text-emerald">✓</span><span>{benefit}</span></li>)}
      </ul>
      <div className="space-y-2">
        <label className={card(decided && meetGreet)} data-access-option="meet-greet">
          <input type="radio" name={`${id}-meet-greet`} value="yes" checked={decided && meetGreet}
            onChange={() => { onChange("meet-greet"); onDecide?.(); }} className="mt-0.5 h-4 w-4 accent-emerald" />
          <span className="col-span-2 font-semibold">Yes, upgrade my arrival (+{formatMeetGreetGbp(meetGreetFee)})</span>
        </label>
        <label className={card(decided && !meetGreet)} data-access-option="no-meet-greet">
          <input type="radio" name={`${id}-meet-greet`} value="no" checked={decided && !meetGreet}
            onChange={() => { onChange(freeAvailable ? "free" : "express"); onDecide?.(); }} className="mt-0.5 h-4 w-4 accent-emerald" />
          <span className="col-span-2 font-semibold">No thanks, standard airport pickup</span>
        </label>
      </div>
      <p className="text-[11px] leading-snug text-white/75" data-standard-pickup-note>{standardPickupExplanation(airportCode, { terminalIncluded })}</p>
      {decisionError && !decided && <p role="alert" className="text-xs text-red-300">Please choose an option to continue.</p>}
    </fieldset>}
    {pickup && !requireDecision && <label className={card(meetGreet)} data-access-option="meet-greet" data-offered-at-vehicle-step={meetGreetOfferedEarlier ? "true" : undefined}>
      <input type="checkbox" checked={meetGreet} disabled={meetGreetIncluded}
        onChange={(event) => onChange(event.target.checked ? "meet-greet" : freeAvailable ? "free" : "express")}
        className="mt-0.5 h-4 w-4 accent-emerald" />
      <span className="font-semibold">Meet &amp; Greet</span>
      <span className="whitespace-nowrap font-semibold text-emerald">{meetGreetIncluded ? "Included" : price(meetGreetFee)}</span>
      <span className="col-start-2 col-end-4 text-xs leading-relaxed text-white/70">Your driver meets you inside Arrivals with a name board and helps with your luggage.{meetGreetOnTop ? "" : " Parking and terminal access included."}</span>
    </label>}
    {(!pickup || !requireDecision || decided) && <fieldset className="min-w-0 space-y-2" disabled={meetGreet}>
      {/* With Meet & Greet there is nothing to choose, so no "Choose…" heading over the note. */}
      <legend className={meetGreet || terminalIncluded ? "sr-only" : "mb-1.5 text-sm font-semibold text-white"}>{meetGreet || terminalIncluded ? `${direction} location` : `Choose Your ${direction} Location`}</legend>
      {meetGreet ? <p className="rounded-xl border border-emerald/30 bg-emerald/5 px-3 py-2 text-xs leading-relaxed text-white/80" role="status" data-meet-greet-access-note>{meetGreetOnTop
        /* Owner, 25 Dec 2026: Meet & Greet is charged on top of the standard fare, which keeps its airport access charge. */
        ? <>Meet &amp; Greet is added to your price. The airport access charge is still included.</>
        : <>Terminal pickup included with Meet &amp; Greet. No separate access charge.</>}</p> : terminalIncluded ? <div className="rounded-xl border border-emerald/30 bg-emerald/5 px-3 py-2.5 text-sm text-white" role="status" data-access-option="terminal-included">
        <p className="flex items-start gap-1.5 font-semibold"><span aria-hidden className="font-bold text-emerald">✓</span><span>Terminal {direction} included</span></p>
        <p className="mt-0.5 pl-[1.125rem] text-xs leading-relaxed text-white/75">{pickup ? "Meet your driver at the designated pickup area, close to the terminal." : "Your driver uses the designated drop-off area, close to the terminal."} The airport access charge is included in your price.</p>
      </div> : <>
        {freeAvailable && <label className={card(choice === "free")} data-access-option="free">
          <input type="radio" name={id} value="free" checked={choice === "free"} onChange={() => onChange("free")}
            className="mt-0.5 h-4 w-4 accent-emerald" />
          <span className="font-semibold">Free {direction}</span>
          <span className="whitespace-nowrap font-semibold text-emerald">£0</span>
          <span className="col-start-2 col-end-4 text-xs leading-relaxed text-white/70">
            {pickup ? `Just a short walk to the Long Stay collection point (approximately ${walk}). Follow the airport signs to meet your driver.` : `Your driver drops you at the Long Stay car park. Follow the airport signs to the terminal (approximately ${walk} on foot).`}
          </span>
        </label>}
        <label className={card(choice === "express")} data-access-option="terminal">
          <input type="radio" name={id} value="express" checked={choice === "express"} onChange={() => onChange("express")}
            className="mt-0.5 h-4 w-4 accent-emerald" />
          <span className="font-semibold">Terminal {direction}</span>
          <span className="whitespace-nowrap font-semibold text-emerald">{price(terminalFee)}</span>
          <span className="col-start-2 col-end-4 text-xs leading-relaxed text-white/70">{pickup ? "Meet your driver at the designated paid pickup area, closer to the terminal." : "Your driver uses the designated paid drop-off area, closer to the terminal."}</span>
        </label>
        {choice === "free" && airportCode === "BFS" && <p className="px-1 text-[11px] leading-snug text-white/60" data-access-note>Long Stay: 15-minute vehicle limit for free access.</p>}
      </>}
    </fieldset>}
  </div>;
}
