/**
 * Accommodation Partner Programme (owner brief, 28 Dec 2026) — the rules, with no storage and no network.
 *
 * Guests of an approved hotel, guest house, B&B or let get 10% off an eligible standard online transfer fare when
 * they arrive through that partner's own booking link. Every decision here is made again by the Worker at payment
 * (workers/addresses/src/accommodation-partners.ts); the browser only shows the result.
 */

export const PARTNER_DISCOUNT_RATE = 0.1;
export const PARTNER_DISCOUNT_LABEL = "Accommodation guest discount";
export const PARTNER_PAGE_PATH = "/accommodation-partners/";
export const PARTNER_LISTING_PATH = "/places-to-stay/";
/** Where a partner's dedicated link lands. The link's key sits after the #, so it is never sent to a web server or logged. */
export const PARTNER_BOOKING_PATH = "/guest-booking/";
export const PARTNER_SITE = "https://www.myairporttaxini.co.uk";
/** The resolved pickup or drop-off must be this close to the approved property. */
export const PARTNER_MATCH_METRES = 250;

export const ACCOMMODATION_TYPES = [
  "Hotel",
  "Guest house",
  "Bed & breakfast",
  "Serviced apartment",
  "Self-catering",
  "Hostel",
  "Other accommodation",
] as const;
export type AccommodationType = (typeof ACCOMMODATION_TYPES)[number];

/**
 * applied → approved (link made, not working yet) → active ⇄ suspended → revoked (link destroyed).
 * Only "active" ever discounts a fare.
 */
export type PartnerStatus = "applied" | "approved" | "active" | "suspended" | "revoked" | "declined";

export type PartnerLocation = {
  /** The label the booking form uses when it is pre-filled for the guest. */
  label: string;
  formattedAddress: string;
  placeName: string | null;
  placeId: string;
  lat: number;
  lng: number;
  postcode: string;
  countryCode: string | null;
  streetNumber: string | null;
  route: string | null;
  locality: string | null;
  administrativeArea: string | null;
};

export type PartnerApplication = {
  businessName: string;
  accommodationType: AccommodationType;
  address: string;
  website: string;
  contactName: string;
  email: string;
  phone: string;
  description: string;
  agreedToFeature: true;
};

export type PartnerWebsiteCheck = {
  at: string;
  method: "automatic" | "owner";
  /** The page that was read, or the page the owner says he looked at. */
  page: string;
  /** A working link to our website was found. Needed before a discount can be switched on. */
  siteLinkFound: boolean;
  /** This partner's own booking link was found as well. */
  bookingLinkFound: boolean;
  note: string;
};

export type Partner = PartnerApplication & {
  id: string;
  status: PartnerStatus;
  createdAt: string;
  updatedAt: string;
  photoId: string | null;
  location: PartnerLocation | null;
  /** The owner looked at the located address and confirmed it is the property. */
  addressConfirmed: boolean;
  /** The dedicated link's key. Made only when the owner approves; destroyed when revoked. */
  token: string | null;
  websiteCheck: PartnerWebsiteCheck | null;
  /** Shown on the public Places to stay page. */
  listed: boolean;
  log: Array<{ at: string; what: string }>;
};

export type PartnerSettings = {
  /** Master switch. Off = no partner link discounts anything, whatever its own status. */
  discountsLive: boolean;
  /** Use the same excluded travel dates as promo codes (Christmas, Easter, big concerts and so on). */
  useExcludedDates: boolean;
  updatedAt: string | null;
};
export const DEFAULT_PARTNER_SETTINGS: PartnerSettings = { discountsLive: false, useExcludedDates: true, updatedAt: null };

export type PartnerRejectReason =
  | "unavailable"
  | "not_live"
  | "address"
  | "vehicle"
  | "date"
  | "not_combinable"
  | "not_eligible_booking";

export const PARTNER_REJECT_MESSAGE: Record<PartnerRejectReason, string> = {
  unavailable: "This guest booking link is no longer available. You can still book at our standard fare.",
  not_live: "This guest booking link isn’t active yet. You can still book at our standard fare.",
  address: "The guest discount applies to transfers to or from the accommodation that gave you this link.",
  vehicle: "The guest discount applies to standard Saloon and Estate fares.",
  date: "The guest discount isn’t available on one of your travel dates. Our standard fare applies.",
  not_combinable: "The guest discount can’t be combined with another offer.",
  not_eligible_booking: "The guest discount applies to standard online bookings only.",
};

/* ------------------------------------------------------------------ text */

const NO_CONTACT = "Please give us someone to contact.";
const clean = (v: unknown, max: number) =>
  String(v ?? "").normalize("NFC").replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
export const comparable = (v: string) =>
  v.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/&/g, " and ").replace(/['’]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
const compact = (v: string) => comparable(v).replace(/ /g, "");

/** A public web address, or "" when it isn't one. Adds https:// when the person left it out. */
export function cleanWebsite(value: unknown): string {
  const raw = String(value ?? "").trim();
  if (!raw || raw.length > 300 || /\s/.test(raw)) return "";
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`);
    return publicWebHost(url) ? url.href : "";
  } catch {
    return "";
  }
}

/** Only ordinary public websites: never an IP address, a bare machine name, a port or a sign-in inside the address. */
export function publicWebHost(url: URL): boolean {
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  if (url.username || url.password || url.port) return false;
  const host = url.hostname.toLowerCase();
  if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(host)) return false;
  return !/(?:^|\.)(?:localhost|local|internal|intranet|lan|home|corp|test|invalid|example|onion|arpa)$/.test(host);
}

export type ApplicationErrors = Partial<Record<keyof PartnerApplication, string>>;

/** The same check runs in the form and again in the Worker. */
export function cleanApplication(input: unknown): { ok: true; value: PartnerApplication } | { ok: false; errors: ApplicationErrors } {
  const b = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const errors: ApplicationErrors = {};
  const businessName = clean(b.businessName, 90);
  const address = clean(b.address, 220);
  const contactName = clean(b.contactName, 80);
  const email = String(b.email ?? "").trim().slice(0, 160);
  const phone = clean(b.phone, 30);
  const description = clean(b.description, 600);
  const website = cleanWebsite(b.website);
  const accommodationType = ACCOMMODATION_TYPES.find((t) => t === b.accommodationType);
  if (businessName.length < 2) errors.businessName = "Enter your business name.";
  if (!accommodationType) errors.accommodationType = "Choose your accommodation type.";
  if (address.length < 8) errors.address = "Enter your full address, including the postcode.";
  if (!website) errors.website = "Enter your website address, for example www.yourhotel.co.uk.";
  if (!/^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]{2,}$/.test(email)) errors.email = "Enter a valid email address.";
  if (phone.replace(/\D/g, "").length < 9) errors.phone = "Enter a valid telephone number.";
  if (description.length < 20) errors.description = "Tell us a little about your accommodation (at least 20 characters).";
  if (b.agreedToFeature !== true) errors.agreedToFeature = "Please confirm that you’ll feature My Airport Taxi NI on your website.";
  if (contactName.length < 2) errors.contactName = NO_CONTACT;
  if (Object.keys(errors).length || !accommodationType) return { ok: false, errors };
  return { ok: true, value: { businessName, accommodationType, address, website, contactName, email, phone, description, agreedToFeature: true } };
}

/* ------------------------------------------------------------------ the dedicated link */

export const PARTNER_TOKEN = /^[A-Za-z0-9_-]{32}$/;
/** 192 random bits: it can't be guessed or worked out from another partner's link. */
export function newPartnerToken(): string {
  let s = "";
  for (const b of crypto.getRandomValues(new Uint8Array(24))) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_");
}
export const partnerBookingLink = (token: string) => `${PARTNER_SITE}${PARTNER_BOOKING_PATH}#${token}`;

/** What still stops this partner's discount being switched on. Empty = ready. */
export function activationBlockers(p: Partner): string[] {
  const out: string[] = [];
  if (!["approved", "suspended", "active"].includes(p.status) || !p.token) out.push("Approve the application first.");
  if (!p.location || !p.addressConfirmed) out.push("Confirm the property’s address.");
  if (!p.websiteCheck?.siteLinkFound) out.push("Check that their website links to ours.");
  return out;
}
export const partnerDiscountWorks = (p: Partner | null | undefined, s: PartnerSettings): boolean =>
  Boolean(p && s.discountsLive && p.status === "active" && activationBlockers(p).length === 0);

/* ------------------------------------------------------------------ address matching */

export function metresBetween(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 12_742_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Does the written address (the one the driver goes to) name this property? A neighbour on the same postcode doesn't. */
export function addressNamesPartner(label: string, partner: Pick<Partner, "businessName" | "location">): boolean {
  const loc = partner.location;
  const text = comparable(label);
  if (!loc || !text) return false;
  if (text === comparable(loc.label)) return true;
  if (!loc.postcode || !compact(label).includes(compact(loc.postcode))) return false;
  const padded = ` ${text} `;
  const names = [partner.businessName, loc.placeName ?? ""].map(comparable).filter((n) => n.length >= 4);
  if (names.some((n) => padded.includes(` ${n} `))) return true;
  const street = loc.streetNumber && loc.route ? comparable(`${loc.streetNumber} ${loc.route}`) : "";
  return Boolean(street) && padded.includes(` ${street} `);
}

/**
 * Both must agree for the same end of the journey: the written address, and the place it resolves to on the map.
 * Writing the hotel's name over another place's map reference (or the reverse) therefore gets no discount.
 */
export function journeyMatchesPartner(
  partner: Pick<Partner, "businessName" | "location">,
  ends: Array<{ label: string; point: { lat: number; lng: number } | null | undefined }>,
): boolean {
  const loc = partner.location;
  if (!loc) return false;
  return ends.some((e) => addressNamesPartner(e.label, partner) && Boolean(e.point) && metresBetween(e.point!, loc) <= PARTNER_MATCH_METRES);
}

/* ------------------------------------------------------------------ their website */

/** Read a partner's page and look for real links (not text, comments or scripts) to our website and to their own booking link. */
export function findPartnerLinks(html: string, token: string | null): { siteLinkFound: boolean; bookingLinkFound: boolean } {
  const body = html.replace(/<!--[\s\S]*?(?:-->|$)/g, " ").replace(/<(script|style|template|noscript)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, " ");
  let siteLinkFound = false;
  let bookingLinkFound = false;
  for (const m of body.matchAll(/<a\b[^>]*?\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    const href = (m[1] ?? m[2] ?? m[3] ?? "").replace(/&amp;/g, "&").trim();
    let url: URL;
    try {
      url = new URL(href, "https://relative.invalid/");
    } catch {
      continue;
    }
    if (!/^https?:$/.test(url.protocol) || !/^(?:www\.)?myairporttaxini\.co\.uk$/i.test(url.hostname)) continue;
    siteLinkFound = true;
    if (token && url.pathname.replace(/\/*$/, "/") === PARTNER_BOOKING_PATH && url.hash === `#${token}`) bookingLinkFound = true;
  }
  return { siteLinkFound, bookingLinkFound };
}

/* ------------------------------------------------------------------ records */

/** A quotation priced through a partner's link. No guest names, contact details or home addresses are kept. */
export type PartnerQuote = {
  key: string;
  partnerId: string;
  at: string;
  route: string;
  tripDate: string;
  vehicle: string;
  returnJourney: boolean;
  standardGbp: number;
  discountGbp: number;
  totalGbp: number;
};
export type PartnerBooking = {
  paymentReference: string;
  bookingReference: string;
  partnerId: string;
  at: string;
  tripDate: string;
  standardGbp: number;
  discountGbp: number;
  totalGbp: number;
};
export type PartnerTotals = { quotations: number; bookings: number; discountsGbp: number; revenueGbp: number };

/** What may be shown publicly. Never the booking link, contact details or anything about its status. */
export type PublicPartnerListing = {
  id: string;
  name: string;
  type: AccommodationType;
  location: string;
  description: string;
  website: string;
  photoId: string | null;
};
export function publicListing(p: Partner): PublicPartnerListing | null {
  if (!p.listed || !["approved", "active", "suspended"].includes(p.status)) return null;
  return {
    id: p.id,
    name: p.businessName,
    type: p.accommodationType,
    location: p.location?.locality || p.location?.administrativeArea || "Northern Ireland",
    description: p.description,
    website: p.website,
    photoId: p.photoId,
  };
}

/** The guest-link fields the Worker put on a booking, for its saved record. Nothing on any other booking. */
export type PartnerBookingFields = { accommodationPartnerId?: string; accommodationPartnerName?: string; partnerDiscountRate?: number; partnerDiscountSavingGbp?: number };
export function partnerBookingRecordFields(booking: object): PartnerBookingFields {
  const b = booking as PartnerBookingFields;
  const id = b.accommodationPartnerId?.trim();
  if (!id || !Number.isFinite(b.partnerDiscountSavingGbp)) return {};
  return { accommodationPartnerId: id, accommodationPartnerName: b.accommodationPartnerName, partnerDiscountRate: b.partnerDiscountRate, partnerDiscountSavingGbp: Math.round(Number(b.partnerDiscountSavingGbp) * 100) / 100 };
}
