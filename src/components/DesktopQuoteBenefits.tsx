import { Tag, Plane, Clock, CalendarCheck, UserRoundCheck, MapPin, type LucideIcon } from "lucide-react";
import GoogleReviewsBadge from "./GoogleReviewsBadge";

/**
 * Shared desktop quote panel (1200px+). Phones and tablets keep their compact benefits.
 * Only titles are visible in the split layout, so keep optional services labelled here.
 */
const BENEFITS: ReadonlyArray<{ title: string; text: string; icon: LucideIcon }> = [
  { title: "Fixed price, no meter", text: "The price you see is the price you pay.", icon: Tag },
  { title: "Flight monitoring", text: "We track your flight and adjust to the actual landing time.", icon: Plane },
  { title: "60 mins free airport waiting", text: "Up to 60 minutes' free waiting on airport pickups.", icon: Clock },
  { title: "Free cancellation up to 24 hrs", text: "Full refund if you cancel at least 24 hours before pickup.", icon: CalendarCheck },
  { title: "Driver assigned in advance", text: "We email your driver and vehicle details before pickup.", icon: UserRoundCheck },
  { title: "Optional live location sharing", text: "Your driver can share their live location with you on WhatsApp.", icon: MapPin },
];

export default function DesktopQuoteBenefits() {
  return (
    <aside className="hidden" data-desktop-quote-benefits aria-label="Why travel with My Airport Taxi NI">
      <p data-desktop-benefits-heading>Why travel with us</p>
      <ul data-desktop-benefits-list>
        {BENEFITS.map(({ title, text, icon: Icon }) => (
          <li key={title}>
            <span data-desktop-benefit-icon aria-hidden="true">
              <Icon strokeWidth={2.2} />
            </span>
            <span>
              <strong>{title}</strong>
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
