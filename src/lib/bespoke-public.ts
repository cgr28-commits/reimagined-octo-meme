/**
 * Public Event / Business Class request pages: OFF unless the site is built with
 * NEXT_PUBLIC_BESPOKE_PUBLIC_PAGES=1 (the isolated preview build sets it).
 * When off, the pages return 404, are not in the sitemap and are not linked.
 * The Worker has its own switch (BESPOKE_QUOTES_ENABLED); both must be on.
 */
import { MINIBUS_MAX_PASSENGERS } from "../../shared/passenger-limits";

export const BESPOKE_PUBLIC_PAGES_ENABLED = process.env.NEXT_PUBLIC_BESPOKE_PUBLIC_PAGES === "1";

/**
 * The Events page on its own (owner approved going live, 15 Nov 2026). Its buttons go to the
 * instant quote tool and WhatsApp. The request forms stay behind BESPOKE_PUBLIC_PAGES_ENABLED
 * until Cloudflare Turnstile is set up for the live site.
 */
export const EVENTS_HUB_PUBLIC_ENABLED = true;

/**
 * The Business Class & Executive Transfers page (/business-class/) on its own (owner approved
 * going live, 15 Nov 2026). Its enquiry form sends online only when Turnstile is configured
 * (TURNSTILE_SITE_KEY below + the Worker's BESPOKE_QUOTES_ENABLED); until then it opens a
 * ready-written email to the bookings inbox.
 */
export const BUSINESS_CLASS_PAGE_PUBLIC_ENABLED = true;

export const EVENTS_HUB_PATH = "/events/";
export const FOO_FIGHTERS_EVENT_ID = "foo-fighters-at-croke-park-2027-09-18";
export const FOO_FIGHTERS_TRANSFER_PATH = "/events/foo-fighters-croke-park-taxi/";
export const EVENT_TRANSFER_REQUEST_PATH = "/events/transfer-request/";
export const BUSINESS_CLASS_REQUEST_PATH = "/business-class-request/";

/** Cloudflare Turnstile site key (public by design). Empty → online requests stay disabled. */
export const TURNSTILE_SITE_KEY = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY?.trim() ?? "";
/** Must match BESPOKE_TURNSTILE_ACTION in the Worker. */
export const BESPOKE_TURNSTILE_ACTION = "bespoke_quote_request";

/** Public form ceiling for event groups: our largest vehicle is the 8-seater (subject to availability). */
export const EVENT_REQUEST_MAX_PASSENGERS = MINIBUS_MAX_PASSENGERS;
export const GROUP_VEHICLE_FROM_PASSENGERS = 5;
