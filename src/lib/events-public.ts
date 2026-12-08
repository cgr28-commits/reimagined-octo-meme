/**
 * Concerts & Events switch for the website (owner decision, 8 Dec 2026).
 *
 * OFF unless the site is built with NEXT_PUBLIC_EVENTS_REQUEST_PAGES=1. It controls ONLY the
 * Concerts & Events request service:
 *  - the request form page (/events/transfer-request/);
 *  - artist / tour landing pages (/events/<slug>/) and their owner preview;
 *  - the "Request a Personalised Quote" buttons on /events/ (they open WhatsApp while this is off);
 *  - the sitemap entries for those pages.
 *
 * It is separate from Business Class on purpose. NEXT_PUBLIC_BESPOKE_PUBLIC_PAGES
 * (BESPOKE_PUBLIC_PAGES_ENABLED in bespoke-public.ts) now controls the Business Class request page
 * (/business-class-request/) only; nothing for Events reads it any more, so switching Events on
 * never switches a Business Class page on, and the other way round. (The header comment in
 * bespoke-public.ts predates this split; that file is pinned by the golf isolation guard, so it is
 * left byte-for-byte as it was.)
 *
 * The Worker has the matching switch for new event requests: EVENT_REQUESTS_ENABLED.
 * The /events/ listing page itself is separate again (EVENTS_HUB_PUBLIC_ENABLED) and stays on.
 */
export const EVENTS_REQUEST_PAGES_ENABLED = process.env.NEXT_PUBLIC_EVENTS_REQUEST_PAGES === "1";
