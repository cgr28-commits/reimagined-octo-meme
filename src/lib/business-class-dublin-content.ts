/**
 * Business Class Dublin Airport landing page.
 * Copy matches the quote inclusions. It does not add a vehicle, fare, or booking rule.
 */

export const BUSINESS_CLASS_DUBLIN_PATH = "/transfers/business-class-dublin-airport/";

export const BUSINESS_CLASS_DUBLIN_H1 = "Business Class Dublin Airport Transfers";

/** Search headline (full <title>, no brand suffix): Belfast ↔ Dublin executive searches. */
export const BUSINESS_CLASS_DUBLIN_SEO_TITLE = "Business Class Belfast–Dublin Airport Taxi | Executive Car";

export const BUSINESS_CLASS_DUBLIN_SEO_DESCRIPTION =
  "Premium executive vehicle between Belfast and Dublin Airport. Meet & Greet on arrival, luggage help and a fixed fare confirmed before booking.";

export const BUSINESS_CLASS_DUBLIN_WHATSAPP =
  "Hi, I'd like a quote for a Business Class Dublin Airport transfer.";

export const BUSINESS_CLASS_DUBLIN_PICKUP_INCLUSIONS = [
  "Premium executive vehicle",
  "Meet & Greet inside arrivals",
  "Personalised name board",
  "Luggage assistance",
  "Complimentary bottled water",
  "Phone charging",
  "Terminal access included in the fixed fare",
] as const;

export const BUSINESS_CLASS_DUBLIN_DROPOFF_INCLUSIONS = [
  "Premium executive vehicle",
  "Luggage assistance",
  "Complimentary bottled water",
  "Phone charging",
  "Terminal access included in the fixed fare",
] as const;

/**
 * Page-specific section (unique to this page; the main /business-class/ page covers executive
 * travel across Belfast and Northern Ireland, corporate programmes and the Belfast airports).
 */
export const BUSINESS_CLASS_DUBLIN_ROUTES = {
  heading: "Executive journeys between Dublin Airport and Belfast",
  body:
    "This page is for airport journeys between Dublin Airport and Belfast, or other Northern Ireland destinations by arrangement, subject to route eligibility. Collections from Dublin Airport arrivals can continue to a Belfast hotel, office or meeting, and Northern Ireland pickups can be taken to Dublin Airport for your flight.",
  note:
    "Planning corporate travel, hotel and conference transfers or journeys at Belfast International and Belfast City airports?",
} as const;

export const BUSINESS_CLASS_DUBLIN_FAQS = [
  {
    question: "Is Business Class a separate chauffeur service?",
    answer:
      "No. Business Class is a vehicle you select in the normal airport transfer quote. The same booking flow confirms the fixed fare.",
  },
  {
    question: "How many passengers and suitcases can Business Class take?",
    answer:
      "Business Class carries 1–3 passengers and up to 2 standard suitcases (23kg). If you have 3 or 4 standard suitcases (23kg), select Estate instead.",
  },
  {
    question: "What is included on a Business Class pickup at Dublin Airport?",
    answer:
      "A Dublin Airport pickup includes Meet & Greet inside arrivals, a personalised name board, luggage assistance, complimentary bottled water, phone charging, and terminal access in the fixed fare.",
  },
  {
    question: "Does a drop-off at Dublin Airport include Meet & Greet?",
    answer:
      "No. A drop-off includes luggage assistance, complimentary bottled water, phone charging, and terminal access in the fixed fare. Meet & Greet is for airport pickups.",
  },
  {
    question: "Which executive journeys can I arrange between Dublin Airport and Northern Ireland?",
    answer:
      "Business Class can be selected on Belfast to Dublin Airport and Dublin Airport to Belfast journeys. Enter your journey in the quote above, with your travel date, pickup time, passengers and suitcases, to see the vehicles offered for it.",
  },
  {
    question: "Are Dublin tolls included?",
    answer:
      "Yes. Dublin tolls and terminal access are included in the fixed fare, as they are for the other vehicle options.",
  },
] as const;
