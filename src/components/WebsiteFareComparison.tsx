/**
 * "Fixed fare vs metered fare" under the price on the quote screen (issue #1405; owner's design, 30 Dec
 * 2026): only for journeys on Christmas Eve, Christmas Day, New Year's Eve and New Year's Day, and only
 * while the owner's "Website quote screen" switch is on. The meter figure and its wording come from the
 * server (shared/website-fare-comparison.ts); the fixed fare is the price already on screen, which the
 * caller has checked is the one the figure belongs to. Display only: no price is worked out, no button.
 *
 * Styled by its own attributes (src/app/website-fare-comparison.css): the quote pages recolour ordinary
 * text for navy and white surfaces, and this box is white with navy text on all of them.
 */
import { Fragment } from "react";
import { fareFigureName } from "../../shared/fare-comparison-card";
import type { WebsiteFareComparison } from "../../shared/website-fare-comparison";

/** "0–30 min waiting" and "cross-border" stay on one line. */
function kept(text: string) {
  return text.split(/(0–\d+ min waiting|cross-border)/).map((part, i) => (i % 2 ? <span key={i} data-fc-kept>{part}</span> : part));
}

export function WebsiteFareComparisonPanel({ comparison, fixedFareLabel }: { comparison: WebsiteFareComparison; fixedFareLabel: string }) {
  const figures = comparison.also ? [comparison, comparison.also] : [comparison];
  return (
    <section data-fare-comparison aria-label="Fixed fare vs metered fare">
      <p data-fc="title">Fixed fare vs metered fare</p>
      <div data-fc="tiles">
        <div data-fc="tile" data-fc-ours>
          <p data-fc="label">Your fixed fare</p>
          <p data-fc="amount">{fixedFareLabel}</p>
        </div>
        {figures.map((figure) => (
          <div key={figure.label} data-fc="tile">
            <p data-fc="label">{figure.label}</p>
            <p data-fc="amount">{figure.range}</p>
            {figure.approx ? <p data-fc="approx">{figure.approx}</p> : null}
          </div>
        ))}
      </div>
      {figures.map((figure) => (
        <Fragment key={figure.label}>
          <p data-fc="basis">{kept(figures.length > 1 ? `${fareFigureName(figure.label)}: ${figure.basis}` : figure.basis)}</p>
          {figure.notes.map((note) => (
            <p key={note} data-fc="note">{kept(note)}</p>
          ))}
        </Fragment>
      ))}
      <ul data-fc="points">
        {comparison.points.map((point) => (
          <li key={point}>{point}</li>
        ))}
      </ul>
    </section>
  );
}
