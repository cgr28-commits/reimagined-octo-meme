# Concerts & Events: switches, journeys, emails and tour pages

**Status (8 Dec 2026):** Concerts & Events personalised requests were switched ON by the owner (the two Events
switches in section 1). Business Class, the two branded emails and every artist page stay off or draft until he
says otherwise. Rollback: section 7.

Everything here was **off on the live site** until the owner approved it. Merging the code changes
nothing a customer can see: with every switch off, all 251 existing pages build with the same
content as before.

## 1. Switches

Events and Business Class are separate. Either can be on without the other.

| Switch | Where | What it turns on |
|---|---|---|
| `NEXT_PUBLIC_EVENTS_REQUEST_PAGES=1` | website build (`deploy-pages.yml`) | The request version of `/events/`, the request form at `/events/transfer-request/`, published artist / tour pages, and their sitemap entries |
| `EVENT_REQUESTS_ENABLED = "1"` | live Worker (`workers/addresses/wrangler.toml`) | The Worker accepts new Concerts & Events requests |
| `NEXT_PUBLIC_BESPOKE_PUBLIC_PAGES=1` | website build | The Business Class request page `/business-class-request/` only |
| `EMAIL_CENTRE_LIVE_TYPES` + `event_quotation,event_confirmation` | live Worker | The branded quotation and booking confirmation emails that show both routes in full (see section 3) |
| `NEXT_PUBLIC_EVENT_TOUR_DRAFTS=1` | private preview build only | Draft tour pages render (noindex) so they can be reviewed. Never set for the live site |

With `NEXT_PUBLIC_EVENTS_REQUEST_PAGES` off, `/events/` is the existing page with its instant quote
tool, and the request and tour pages answer "Page not found".

With `EVENT_REQUESTS_ENABLED = "0"`, the Worker refuses new event requests. Business Class requests,
golf enquiries, existing quotations, payments and the dashboard carry on unchanged.

`scripts/check-belfast-events.ts` and `scripts/check-event-emails.ts` assert that the live settings
are off. Switching Events on is one small approved change that flips the switches and those two
assertions together.

## 2. Outbound and return journeys

A Concerts & Events booking with a journey to the event and a collection afterwards is **one
booking and one payment with two driver jobs**, the same shape as Golf Transfers:

- The main booking (journey 1) holds the payment. Journey 2 is its own job record
  (`<payment reference>-J02`, amount £0, "Included in MAT-…").
- Each journey appears in Jobs and the calendar on its own date and time. A collection at 00:45
  after a Saturday concert is a Sunday job.
- Each journey is assigned to a driver, accepted and progressed on its own.
- Repeated webhooks, page checks, retries and double clicks create nothing twice: one payment, one
  master booking, one job per journey, one confirmation email.
- Cancelling or refunding is done on the main booking and closes both journeys together. A journey
  job cannot be refunded on its own (it holds no money). A part refund that keeps the booking
  active is still possible on the main booking.
- One Google review request per booking, after the final journey.

One-way event bookings and Business Class bookings (including Business Class returns) are created
exactly as before.

Owner view: Owner Dashboard → More → Concerts & Events · Business Class → a request → "Journeys".

## 3. Customer emails

The existing quotation and confirmation emails are frozen while the email system is migrated
(`check:email-foundations`). They are not edited.

The full outbound and return routes are shown by two new Email Centre templates,
`event_quotation` and `event_confirmation` (`shared/event-emails-branded.ts`):

- Off (live today): the existing emails go out unchanged, through the existing sender.
- On: the branded email goes out once through the Email Centre, with the same once-only key, so
  the customer never gets both.
- A held email re-checks the quotation or booking before it is sent. An expired, replaced, paid,
  declined or cancelled quotation is never emailed late.

They follow the migration's own rules (central template, Email Centre routing, live-types switch),
so the migration's later bespoke stage can adopt them instead of rebuilding them.

## 4. Artist / tour landing pages

Owner Dashboard → More → Tour pages.

- Create a page from selected event listings or from the built-in template, edit every field
  (artist, name, address, SEO title, meta description, heading, introduction, venues, dates, FAQs),
  upload or replace the hero image, preview, publish and unpublish.
- One page holds many dates and venues.
- Status is always shown: **Draft** (never published), **Published**, **Unpublished** (was public,
  taken down).
- Publishing and unpublishing each need a second confirmation. Nothing else can publish a page:
  approving an event listing never creates or publishes a page.
- A draft is never public: no page on the live site, noindex on the preview, not in the sitemap.

### Website rebuilds

The site is static, so a published page appears after the website is rebuilt.

- Publishing and unpublishing ask GitHub to rebuild the website automatically.
- The page shows what happened: rebuild in progress, live on the website, could not be started,
  failed, or not finished after 20 minutes. "Check the website" looks at the live page itself.
- "Retry website rebuild" asks again. A retry never changes what is published.
- Saving edits to a published page does not rebuild by itself; press "Update the website".
- If the Worker cannot be reached while the website is being built, the build keeps the pages the
  live site already had. A published page does not vanish, and a draft never appears.

### The rebuild token (needed only for automatic rebuilds)

`GITHUB_REBUILD_TOKEN` is a secret on the **live Worker** (Cloudflare dashboard → Workers & Pages →
the live Worker → Settings → Variables and Secrets → Add → Secret). Never put it in chat, email, a
commit or a document.

Minimum GitHub permissions:

- Token type: **fine-grained personal access token**
- Repository access: **Only select repositories** → this one repository
- Repository permissions: **Actions: Read and write**. Nothing else. (GitHub adds
  "Metadata: Read-only" by itself.)
- Set an expiry. When it expires the dashboard says so and Retry works again after a new token is
  saved.

What that token can do: start, cancel and re-run this repository's workflows, and read their
status. The workflows only deploy what is already on `main`. It cannot read or change code,
secrets, settings or branch protection, and it cannot approve a protected environment.

Without the token nothing breaks: the dashboard says automatic rebuilds are not set up, and the
page appears after the next normal website deploy.

## 5. Artwork

The built-in hero is AI-generated artwork supplied by the owner: a generic country performer seen
from behind. It is not a photograph of any artist, and no artist image rights are claimed. Every
tour page carries the notice that the service is independent and not affiliated with or endorsed by
the artist, promoter, venues or ticket sellers. An uploaded hero needs the owner's confirmation
that he may use it commercially and that it does not show the artist's likeness or imply an
official partnership.

## 6. Checks

`npm run check:events-release` runs the Events checks (switches, request legs, journeys, emails,
tour pages). It is part of `npm run check:golf-release`, the gate the website, Worker and preview
deploys already run.

## 7. Rolling back, and what happens to bookings already paid

Switching Events off stops **new** Events requests. It never stops anything already in progress.

| Step | Effect | Not affected |
|---|---|---|
| `EVENT_REQUESTS_ENABLED = "0"` (Worker) | New Events requests are refused (404) | Existing quotations, customer payment links, the Stripe webhook, the scheduled Stripe check, the owner's Retry buttons, refunds, the dashboard, driver jobs, Business Class, Golf, airport bookings |
| `NEXT_PUBLIC_EVENTS_REQUEST_PAGES` off (site) | `/events/` returns to the existing page; request and tour pages say "Page not found" | The customer's quotation page (`/quotation/`) and the dashboard do not use this switch, so a customer who already has a quotation can still pay it |
| Remove the two types from `EMAIL_CENTRE_LIVE_TYPES` | Quotation and confirmation emails go back to the existing templates | Everything else |

Tested in `check:event-journeys` section 5b: with Events off, a paid request whose second driver job
failed to create stays visible in the dashboard with both journeys, the customer's quotation page
still opens, the scheduled Stripe check finishes the booking (one payment, two jobs, one
confirmation email, no duplicate calendar entry), and running it again changes nothing.

Recovery of a paid booking that did not finish: (1) the scheduled Stripe check, which runs once an hour, retries it for
at least the next 26 hours; (2) the owner is emailed once; (3) the dashboard shows
"Paid, but the driver jobs are not all created yet" with **Retry creating the jobs now**; (4) the
customer returning to the quotation page also retries it. Every retry only creates what is missing.

Full revert: revert the merge commit on `main`. Do not change the Pages source, `CNAME` or the
repository's visibility.

## 8. Controlled production verification (before relying on it for real customers)

Done once, by the owner with Claude watching the results, at a quiet time, with Events switched
on. Everything uses clearly labelled test records and the owner's own inbox and card. No real
customer is involved. Stop at the first failure, switch Events off (section 7) and report it.

**Setup:** the two Events switches on (Worker `EVENT_REQUESTS_ENABLED`, site
`NEXT_PUBLIC_EVENTS_REQUEST_PAGES`). Business Class stays off. No artist page is published.

**Stage 1 — request, acknowledgement and owner alert (no cost)**

1. Submit a request at `/events/transfer-request/` as "TEST Do Not Action", using an alias that
   reaches the owner's inbox (for example `colinrice876+eventtest@gmail.com`), with an outward
   journey and a collection after midnight.
2. Check: the acknowledgement email arrives in the alias inbox; the owner alert arrives at
   `bookings@`; the request appears in Owner Dashboard → Event & Business Class with both journeys.
3. If an email is missing, check Owner Dashboard → Email Centre for its status before retrying.

**Stage 2 — quotation, payment, jobs, calendar (a real card payment, refunded afterwards)**

4. Issue a quotation for the smallest amount the dashboard allows; open the link from the email on
   the iPhone and pay it with the owner's own card. Stripe keeps its small fee on a refunded payment.
5. Check: the booking is confirmed; the dashboard shows two journeys, each with a driver job, the
   second dated the next day; Jobs shows both; the owner's Google Calendar has two entries (the
   dashboard says "in the calendar" for each); one confirmation email arrives showing both routes.
6. If a calendar entry is missing, press **Retry calendar** (it never duplicates).
7. Cancel from the main booking (journey 1): both journeys close together and one refund is made.

The calendar entries are only written after payment, so Stage 2 is the only way to prove the live
calendar connection. Skip Stage 2 only if the owner accepts the calendar being checked on the first
real booking instead; the dashboard and the Retry calendar button make a miss visible and fixable.

**After go-live:** watch the first three real requests the same way (alert received, emails sent,
jobs and calendar present).

## 9. Down Royal Boxing Day 2026: price and payment on the form

Owner approval 22 Dec 2026, for this one event (`INSTANT_EVENTS` in `shared/event-instant-booking.ts`). Every other event
stays a personalised quotation.

**Switches (both on since the owner's go-live, 22 Dec 2026).** `EVENT_INSTANT_BOOKING` in `workers/addresses/wrangler.toml` (`"1"` = on) and
`NEXT_PUBLIC_EVENT_INSTANT_BOOKING="1"` in the site build (`.github/workflows/deploy-pages.yml`). With either off the
form takes a personalised request, as before. Turning the Worker switch off stops new prices and payments at once;
bookings already paid are not affected.

**Price.** The website's calculator, one way for each journey, in each car, with the owner's live settings and festive
pricing. Booking both ways takes the website's return discount (5%) off the two vehicle fares together, whether or not the
addresses match, never off tolls (owner, 22 Dec 2026). No Smart Journey fare, Empty Run fare or promo code. The server works the price out again when the customer
presses "Book and pay" and refuses if it differs from the one shown.

**Availability.** One driver: his Saloon, Estate and Business Class bookings, his own journeys (OTS, phone, personal) and
payment pages other customers have open are one diary, with driving time between jobs, 20 minutes of race traffic and 10
minutes of waiting on each racecourse journey, and the reservation ledger's margins. Checked for the price, before payment and again once the time is
held. A taken time offers up to four others at the full fare.

**Sent as a personalised request instead:** airport journeys, 5 to 7 passengers, times inside the notice period or set to
"request only", addresses or roads that can't be measured, a job in the diary that can't be placed on the map, unreadable
prices or diary.

**7-Seater full on 26 December.** Owner Dashboard → availability → block the 7-Seater only, "No availability", 26 Dec 2026
00:00 to 27 Dec 2026 00:00. Do this only after this change is live: before it, that block also stops Smart Journey fares
for the owner's own car.

**Waiting (owner approval 22 Dec 2026).** A strict maximum of 10 minutes from the agreed pickup time, or from the driver's
arrival if later (`shared/race-day-waiting.ts`: one wording for the form, quotation page, emails, Terms and Cancellation
Policy). The form sends the version it showed and the server keeps it on the booking (`waitingPolicy`). A booking without it
was made earlier and keeps the standard terms: never add it afterwards. 10 minutes is also held at each pickup, on top of
the race traffic, and allowed at his other address pickups that day when these journeys are checked. Airport collections
keep the airport rules. Other times offered are at most 2 hours later than asked for the journey there, 3 hours for the
journey home.

**Test:** `npm run check:event-instant-booking`.
