/**
 * Phone (Olivia) out-of-area rule — owner decision, 27 Dec 2026, phone only.
 *
 * A phone quote whose home, hotel or street end is in Fermanagh, Tyrone or the Derry / Mid-Ulster
 * west gets no price on the call: the drive out from our base is not in the fare, so the owner
 * prices these himself. Olivia takes the details and the owner rings back. Airport ends are never
 * checked (an airport is never "out of area"), and the website and WhatsApp are unchanged.
 *
 * Postcode districts: BT45–BT49 (Magherafelt, Maghera, Derry, Limavady, Dungiven),
 * BT70–BT82 (Dungannon, Coalisland, Enniskillen, Fivemiletown, Clogher, Augher, Omagh,
 * Cookstown, Castlederg, Strabane) and BT92–BT94 (Lisnaskea, Belleek, Kesh, Irvinestown).
 * BT51 is left out on purpose: it covers part of Coleraine, which the owner still prices.
 *
 * A postcode in the address decides on its own. Without one, the town names below decide, read
 * from the address parts that are not a street (so "Omagh Road, Ballygawley" still counts, and a
 * "Derry Road" elsewhere is not mistaken for Derry).
 */

import { isServedAirportLabel } from "./served-airports";

const OUT_OF_AREA_DISTRICTS = new Set<number>([
  45, 46, 47, 48, 49,
  70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82,
  92, 93, 94,
]);

const OUT_OF_AREA_TOWNS = [
  // Fermanagh
  "enniskillen", "lisnaskea", "belleek", "kesh", "irvinestown", "derrygonnelly", "lisbellaw",
  "brookeborough", "newtownbutler", "rosslea", "belcoo", "ederney", "ballinamallard",
  "maguiresbridge", "fermanagh",
  // Tyrone
  "omagh", "fintona", "carrickmore", "dungannon", "coalisland", "ballygawley", "aughnacloy",
  "fivemiletown", "clogher", "augher", "cookstown", "pomeroy", "stewartstown", "castlederg",
  "newtownstewart", "strabane", "sion mills", "tyrone",
  // Derry and Mid-Ulster west
  "derry", "londonderry", "derry~londonderry", "eglinton", "claudy", "limavady", "dungiven",
  "ballykelly", "greysteel", "magherafelt", "maghera", "bellaghy", "castledawson", "draperstown",
  "tobermore", "swatragh", "moneymore",
];

const TOWN_PATTERN = new RegExp(
  `(?:^|[^a-z~])(?:${OUT_OF_AREA_TOWNS.map((t) => t.replace(/[~]/g, "\\~")).join("|")})(?:$|[^a-z~])`,
  "i",
);

/** Address parts that name a street, not a town ("Omagh Road", "Derry Street"). */
const STREET_PART =
  /\b(road|rd|street|st|avenue|ave|lane|ln|drive|dr|park|close|crescent|way|terrace|gardens|place|court|hill|view|manor|grove|square)\b/i;

/**
 * BT district number written in the address ("BT74", "BT74 6AB", "BT741AA"), or null.
 * The district is followed by the inward code (digit + two letters), a space, or the end of
 * the word, so "BT741AA" is BT74 and "BT11AA" is BT1.
 */
export function btDistrict(address: string): number | null {
  const match = address.match(/\bBT\s?(\d{1,2})(?=\s?\d[A-Z]{2}\b|\b)/i);
  return match ? Number(match[1]) : null;
}

/** True when this home / hotel / street address is in the phone line's out-of-area west. */
export function isVoiceOutOfAreaAddress(address: string | null | undefined, postalCode?: string | null): boolean {
  const text = String(address ?? "").trim();
  // One of our served airports is never out of area (City of Derry Airport included). A hotel or
  // street that only has "Airport" in its name ("Airport Road, Enniskillen") is not exempt.
  if (isServedAirportLabel(text)) return false;
  const district = btDistrict(String(postalCode ?? "")) ?? btDistrict(text);
  if (district != null) return OUT_OF_AREA_DISTRICTS.has(district);
  return text
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part && !STREET_PART.test(part))
    .some((part) => TOWN_PATTERN.test(part));
}

/**
 * True when the journey's non-airport end (or either end of an address-to-address trip)
 * is out of area for phone prices.
 */
export function isVoiceOutOfAreaJourney(input: {
  pickupAddress: string;
  dropoffAddress: string;
  airportCode?: string | null;
  fromAirport?: boolean;
  pickupPostalCode?: string | null;
  dropoffPostalCode?: string | null;
}): boolean {
  const checkPickup = !input.airportCode || !input.fromAirport;
  const checkDropoff = !input.airportCode || Boolean(input.fromAirport);
  return (
    (checkPickup && isVoiceOutOfAreaAddress(input.pickupAddress, input.pickupPostalCode)) ||
    (checkDropoff && isVoiceOutOfAreaAddress(input.dropoffAddress, input.dropoffPostalCode))
  );
}

/** Spoken instead of a price. One question only: the name (the number comes next). */
export const VOICE_OUT_OF_AREA_SAY =
  "That journey is outside our usual area, so we'll work out the price for you personally and ring you back. Can I take your name?";

/** Reason shown in the owner's ring-back alert. */
export const VOICE_OUT_OF_AREA_REASON = "Out of area — no price given, please ring back with a price";
