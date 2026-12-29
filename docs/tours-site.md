# Private Tours website (staging preview)

Staging only. Built into `tours/integration`; never merged to `main`, never deployed to production.

## What is here
- `/private-tours/` hub, six signature tours (`/private-tours/<slug>/`), attraction library, Smart Itinerary Builder (`/plan/`), cruise page, owner enquiries view (`/owner/`).
- The live `/tours` pages are untouched.
- Editorial Ivory design, CSS scoped under `.pt` (`src/app/private-tours/private-tours.css`).

## Engine (`workers/tours/src/engine`)
Plain ESM shared by the browser (instant fit checks) and the Worker (authoritative re-check of every enquiry from stop ids; client timings are never trusted).
- Provisional journey estimates: straight line x 1.3, tiered speeds, 5-minute stop overhead. Traffic and peak uplifts are unconfigured.
- Rules: max 4 guests, 4-hour minimum tour, 11-hour working day, opening hours, closed days, seasons, approved area combinations, cruise buffers (60 / 90 minutes, raise-only) plus the 30-minute traffic contingency.
- The driver routing anchor lives in `workers/tours/src/anchor.js` (server only). The browser engine uses the pick-up point as a neutral anchor, so driver positioning cannot be derived by customers.
- Google routing and automated payments are deliberately not part of this build.

## Worker routes (staging tours Worker)
Public (rate limited, validated, CORS limited to the staging Pages origin): `POST /enquiries`, `POST /itinerary/save`, `GET|DELETE /itinerary/saved/:token`.
Owner key required: `GET /owner/enquiries`, `POST /owner/enquiries/status`, `POST /owner/enquiries/delete`.
Emergency controls decide every enquiry through an internal-only Durable Object route; if controls are unreadable the enquiry goes to manual review (never fails open).

## Privacy
- Enquiries and saved plans are deleted after 30 days (alarm plus purge on every request).
- Saved plans hold stops, times and preferences only: no contact details, mobility needs or free text.
- Mobility preferences are stored only with explicit consent, only inside the owner-only enquiry record, never in a public response or analytics.
- Customers only ever receive a reference and a message. No driver data, working time or owner flags.
- Luggage limits are unset, so any luggage sends the enquiry to owner review.

## Attraction library (photos, search, itinerary)
- Search, filters, expandable details, add/remove with a clear "In your itinerary" state, and a floating My Itinerary button with the count. The selection is a per-visitor convenience in the browser (localStorage) and feeds the planner.
- Photographs: openly licensed (CC0, CC BY, CC BY-SA, public domain) from Wikimedia Commons, fetched and credited by `scripts/tours-attraction-photos.mjs` through the one-off `tours-attraction-photos` workflow. Credits (photographer, licence, source) live in `src/lib/private-tours-photo-credits.json` and show on each card's More info and in the page's credits list. Picks were reviewed by eye; override one with `pick` in `scripts/tours-attraction-photos.config.json`.
- The library never states opening hours, admission prices or accessibility. The engine's hours and walking levels are provisional placeholders used only for fit checks, and every message that depends on them says so; the owner confirms real data later.

## Production launch (enquiry-only), not yet deployed
Nothing here is live until the owner gives final approval. Enquiry-only: no payments, no automated availability, no Google routing; every enquiry is a request for a personal quote that the owner approves by hand.
- Site switch: `src/lib/private-tours-launch.json` (`{ "live": false, "apiUrl": "" }`). Committed as `live: false`, the pages are noindex with the staging banner and no API. A reviewed pull request sets `live: true` and the production Worker address; that makes the pages indexable, adds them to the sitemap, links them from `/tours`, and sends enquiries to the production Worker. Revert that file to go back.
- Worker: `workers/tours/wrangler.production.toml` (`reimagined-octo-meme-tours`, production account, own Durable Objects only, live-site origins only). Deployed only by the manual workflow `deploy-tours-production.yml` (type `DEPLOY TOURS WORKER`, environment `tours-production`). Production serves enquiries, saved plans, the owner view and the emergency controls; the settings editor stays staging-only.
- Owner email: one short email per enquiry (reference, date, guests, link) when `RESEND_API_KEY` and `TOURS_NOTIFY_EMAIL` are set. It never contains customer details.
- Privacy: new "Private Tours enquiries" section in the privacy policy; enquiries and saved plans are deleted after 30 days.

## Separate start and finish, and airport tours (#1383)
- The planner has "Start from" and "Finish at" (default: same as pick-up). Both ends go through the fit check, suggestions, "still fits" ideas, saved plans, the enquiry, the Worker's re-check, the owner list and the owner email.
- Airports are Belfast International and Belfast City only. Dublin is not offered in the planner: it is by request only (owner, 29 Dec 2026), through the message form on `/tours/` (`/tours/#message` opens it). No Dublin zone, price or promise.
- Provisional airport rules, approved by the owner 29 Dec 2026 (`RULES` in `engine/itinerary.js`): 45 minutes from landing to the start, and at the airport 2 hours before a departure plus the 30-minute traffic margin. A plan that breaks a known flight time is blocked. Every airport tour, and every different finish, goes to owner review.
- Flight details can be left for later; the enquiry is then flagged "flight details missing". Enquiries from an older page without the new fields are still accepted.
- A cruise day always finishes at Belfast Harbour. Any other finish is blocked, in the browser and in the Worker.
- Saved plans now also hold the finish area and clock times (flights, all-aboard). They never hold a flight number, ship name or address, and the all-aboard time must be confirmed again on reopening. Older saved plans finish at their pick-up point.
- Two addresses in the same area count as a different finish (`separateFinish`), in saved plans too. Changing an airport clears the flight for that end.
- Browser check: `scripts/check-private-tours-browser.mjs` (Chrome and Safari's engine, `private-tours-review.yml`).
- **Release order:** deploy the tours Worker first, then the website. An older Worker ignores the finish address and flight details, so the owner would not see them.
