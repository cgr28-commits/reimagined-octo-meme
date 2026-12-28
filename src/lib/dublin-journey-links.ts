/**
 * The four Belfast ⇄ Dublin pages each serve one journey. These links sit under the quote
 * introduction so a visitor on the wrong page reaches the right one in a tap
 * (owner, 17 Dec 2026; they were lower down the page before).
 */
const TO_AIRPORT = "/transfers/belfast-to-dublin-airport/";
const FROM_AIRPORT = "/transfers/dublin-airport-to-belfast/";
const TO_CITY = "/transfers/belfast-to-dublin-city/";
const FROM_CITY = "/transfers/dublin-to-belfast/";

export type JourneyLink = {
  href: string;
  label: string;
  /** Phones: keeps both links on one row above the calculator. */
  shortLabel?: string;
};

export const DUBLIN_JOURNEY_LINKS: Record<string, readonly JourneyLink[] | undefined> = {
  "belfast-to-dublin-airport": [
    { href: TO_CITY, label: "Travelling to Dublin city centre instead?", shortLabel: "To Dublin city centre?" },
    { href: FROM_AIRPORT, label: "Arriving at Dublin Airport?" },
  ],
  "dublin-airport-to-belfast": [
    { href: FROM_CITY, label: "Travelling from Dublin city centre?", shortLabel: "From Dublin city centre?" },
    { href: TO_AIRPORT, label: "Flying from Dublin Airport?" },
  ],
  "belfast-to-dublin-city": [
    { href: TO_AIRPORT, label: "Flying from Dublin Airport?" },
    { href: FROM_CITY, label: "Travelling from Dublin city centre?", shortLabel: "From Dublin city centre?" },
  ],
  "dublin-to-belfast": [
    { href: FROM_AIRPORT, label: "Arriving at Dublin Airport?" },
    { href: TO_CITY, label: "Travelling to Dublin city centre?", shortLabel: "To Dublin city centre?" },
  ],
};

/**
 * Footer, every page: one plain link to each of the four pages, named for the journey it serves
 * (owner, 26 Dec 2026). Search Console showed about 30 internal links to each airport page and four
 * or fewer to each city page, against about 170 to every town page. The wording is the journey
 * itself, so "airport" searches and "city" searches each have one page that says so.
 */
export const DUBLIN_FOOTER_LINKS: readonly JourneyLink[] = [
  { href: TO_AIRPORT, label: "Belfast to Dublin Airport" },
  { href: FROM_AIRPORT, label: "Dublin Airport to Belfast" },
  { href: TO_CITY, label: "Belfast to Dublin city" },
  { href: FROM_CITY, label: "Dublin city to Belfast" },
];
