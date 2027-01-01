"use client";

import GoogleReviewsBadge from "./GoogleReviewsBadge";
import { useJourneyBenefits } from "./JourneyBenefits";

/**
 * Shared desktop quote panel (1200px+). Phones and tablets keep their compact benefits.
 * Six benefits for the page's journey type (src/lib/journey-benefits.ts). Only titles are
 * visible in the split layout. "Driver tracking" is the owner's wording (1 Jan 2027); its condition, that the driver
 * shares their location, is in the line beneath it, which screen readers and the moving benefits give.
 */
export default function DesktopQuoteBenefits() {
  const benefits = useJourneyBenefits("desktop");
  return (
    <aside className="hidden" data-desktop-quote-benefits aria-label="Why travel with My Airport Taxi NI">
      <p data-desktop-benefits-heading>Why travel with us</p>
      <ul data-desktop-benefits-list>
        {benefits.map(({ label, text, icon: Icon }) => (
          <li key={label}>
            <span data-desktop-benefit-icon aria-hidden="true">
              <Icon strokeWidth={2.2} />
            </span>
            <span>
              <strong>{label}</strong>
              <span>{text}</span>
            </span>
          </li>
        ))}
      </ul>
      <div data-desktop-benefits-reviews>
        <GoogleReviewsBadge variant="panel" />
      </div>
    </aside>
  );
}
