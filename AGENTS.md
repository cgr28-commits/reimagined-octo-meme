# AGENTS.md

## Hosting guardrails (read first — applies to every agent)
The live site is served by **GitHub Pages from this repo on a free GitHub plan**. On 28 Oct 2026
the site went down twice because of hosting changes. Never do, suggest or instruct any of these:

- **Do not make this repository private.** Free-plan GitHub Pages only works on public repos;
  going private unpublishes the site immediately. Keep secrets out of the repo instead (Cloudflare
  Worker secrets / GitHub Actions secrets) and rotate anything that was ever committed.
- **Do not change Settings → Pages → Source.** It must stay **GitHub Actions**
  (`deploy-pages.yml`). "Deploy from a branch" publishes the raw repo (README) as the homepage.
- **Do not delete or rename `CNAME` / `public/CNAME`** (`www.myairporttaxini.co.uk`).
- `site-watchdog.yml` checks the live site every 15 minutes, redeploys if it is broken and emails
  the owner. Do not disable it.

## GitHub collaboration and independent review

Use the pull request as the shared record for every development session in this repository.

- When starting or resuming work, read the relevant PR description, discussion, reviews and
  inline comments. Check recent merges and open PRs for overlap before editing.
- Keep the PR description current as work progresses. Summarise what changed, the commit
  tested, test results and gaps, unresolved risks, deployment and activation status, and
  decisions Colin needs to make. Distinguish staging results from live verification.
- Before asking Colin for final approval, check GitHub again for independent reviews from
  ChatGPT and other reviewers. Reply on GitHub to each point, in the original thread where
  possible. Link the fix and test evidence, or explain what remains open and why.
- If you cannot read or post reviews, tell Colin what is missing. Keep private customer
  details, credentials and sensitive logs out of GitHub.
- Only merge or deploy with Colin's explicit approval for that action. Flag automatic
  deployments triggered by merging. A review comment or passing check does not grant approval.
  Keep all existing hosting, SEO and other safeguards in force.

## CI minutes (owner instruction, 19 Dec 2026)

The heavy pull-request checks (the browser reviews, `check-scripts`, booking approval and events
checks) run only when a pull request is **ready for review**, and again on
every push after that. They don't run on drafts. While a PR is a draft, run the targeted checks
for what you changed locally. Before asking Colin to approve a merge, mark the PR ready for review
and wait for the full checks; a draft can't be merged anyway. The customer-data guard and the small
guard workflows still run on every draft push. To run `check-scripts` on a draft, use its "Run
workflow" button.

## Customer data (owner instruction, 19 Dec 2026 — applies to every agent)

This repository is public. Nothing that identifies a genuine customer may enter it, in any form.

- Never copy a name, home or pickup address, phone number, email address, booking reference, payment reference, or message text from a live booking, quotation, chat, call, email or dashboard into code, tests, fixtures, docs, screenshots, commit messages, branch names, or pull request, issue and comment text.
- All testing uses fictional customer information. Use the made-up people in `scripts/fixtures/fictional-customers.ts`. When a real case needs a regression test, rebuild its shape with those people and change every identifying value, including dates and times. Do not name a test or a comment after a customer.
- Screenshots and previews are made from fictional data only. Never put a screenshot of the live Owner Dashboard, inbox or chats into the repository or onto GitHub.
- Scripts and workflows that call the live Worker never print records to the log (GitHub Actions logs are public): counts and statuses only.
- Run `npm run guard:install` before the first commit in a session (it also runs on `npm install`). It turns on the commit and push hooks in `.githooks/`, which run `scripts/customer-data-guard.mjs`. `npm run guard:customer-data` must pass before every push. Before posting text to GitHub from a file, run `node scripts/customer-data-guard.mjs --text <file>`.
- Do not bypass the guard (`--no-verify`), and do not add a customer's detail to `scripts/customer-data-allowlist.json`. That list is for public places, service senders and the business's own details; explain every addition in the pull request.
- If a genuine customer detail turns up anywhere in the repository, on a branch or on GitHub: stop, do not copy it further, do not describe it on GitHub, and tell Colin privately. Do not rewrite shared Git history, contact GitHub, or contact anyone outside the business without his approval.

## Testing safety (owner instruction, 22 Dec 2026 — applies to every agent)

- Automated tests never contact a live or outside service, and previews never change production. The rules,
  the safeguards and how to write a safe test: [docs/testing-safety.md](./docs/testing-safety.md).
- Run one check with `npm run test:safe -- scripts/check-<name>.ts`. A "TEST SAFETY" failure means a real call was
  not mocked: mock it. Never remove or bypass the guard, or add an exception, without Colin's approval.
- Every pull request job that runs checks uses `scripts/ci/test-shell.sh` as its shell and holds no secrets.
  `scripts/check-test-safety.ts` enforces this.
- Never give a preview or test a live payment, email, messaging or advertising key, or live storage it can change.

## Test dates for standard fares (owner instruction, 20 Dec 2026)

A test that expects standard (non-premium) fares must take its trip date from
`standardFareTestDate()` in `scripts/lib/standard-fare-date.ts`, never a fixed "N days ahead".
It skips Christmas, New Year, St Patrick's Day and every other bank holiday, weekends and any
special-date pricing, using the real pricing rules. Never weaken a test's expected fares to get a
pass; if a date-dependent test fails, fix how it picks its date.

## SEO stability freeze (owner decision, 26 Nov 2026)
**Exceptions the owner authorised (6 Dec 2026):** the Golf Transfers project (master implementation plan,
including its page, enquiry tool, SEO and internal links as agreed) and the site-wide emerald colour change
(visual only). Everything else stays frozen, including decision 32, until the owner lifts the freeze.

**Golf course pages (owner, 28 Dec 2026):** "I've decided to build the new golf course pages now instead of waiting for
the 7 January SEO review. The freeze is lifted for these pages only." Three new pages, also used as Google Ads landing
pages: `/golf-transfers-northern-ireland/royal-portrush/`, `/golf-transfers-northern-ireland/royal-county-down/` and
`/golf-transfers-northern-ireland/lough-erne-resort/` (`src/lib/golf-course-pages.ts`, `src/components/golf/GolfCoursePage.tsx`),
plus links to them from the Golf Transfers page and back. The Golf Transfers page keeps its URL, SEO title, H1, meta
description and all ten courses. Rules for these pages: approximate road distances, never driving times; course facts
checked against the course's own website, anything else listed as unverified; the golf enquiry tool only, never the
instant airport quote; no prices, no luggage, golf bag or vehicle size promises, no fleet wording; licensed photographs
only, otherwise the plain placeholder. The Royal County Down and Lough Erne Resort photographs are from Northern
Ireland's Content Pool (owner's account, downloaded 28 Dec 2026): tourism promotion only, credit shown under the
photograph, and a licence of one year from the download, so they must be renewed or removed by 27 Dec 2027 (the dates
are in `hero.licence`; the page falls back to the placeholder after the last day and the check then fails). Do not add
other Content Pool material without the owner's say. `scripts/check-golf-course-pages.ts` enforces this. Nothing goes live without the
owner's approval of the preview. The wider freeze and the 7 January review stay in place for everything else.

**Private transfer wording (owner, 21 Dec 2026):** a limited exception for four supporting-wording changes
only. Body copy, no H1, title, meta description, URL, canonical, structured data, internal link, FAQ, town page
or Belfast International change, and no keyword stuffing. The wider freeze and the 7 January review stay in place
for every other proposal.
- S1 homepage intro (`HOMEPAGE_INTRO` for tablets and the phone/desktop sentence "…private airport transfers across
  Northern Ireland and Ireland." in `src/components/HeroSlideshow.tsx`).
- S3a `/airports/belfast-city/` intro (also shown on its `/airports/` card): one sentence that every transfer is private.
- S4 `/airport-transfer-prices/` header: the price covers the whole vehicle, not each passenger.
- S5 `/events/` intro (`EVENTS_HUB_INTRO` and `EVENTS_HUB_INSTANT_INTRO`): the vehicle is reserved for the group.
Exact before/after wording and the live date are recorded in the pull request, so the change can be measured in
Search Console. Quote-result wording C1/C2 (PR #1290) is a separate conversion change, not part of this exception.
- **S1 update (owner go-live, 23 Dec 2026, PR #1309):** the homepage intro on phones, tablets and desktop now reads
  "Pre-booked private transfers to Belfast International, George Best Belfast City and Dublin Airport, across Northern
  Ireland and Ireland." Only that line changed. Homepage Search Console comparisons start from its live date.

**Airport pickup wording (owner, 25 Dec 2026):** a limited exception to correct statements that stopped being true
when Belfast airport access became part of every fare. Owner: "All collections now are from the paid locations not
long stay" and, asked about the pages under the freeze, "Regardless of freeze I want it all corrected". Five passages
only: two paragraphs of the Belfast International page's own section (`src/app/airports/[slug]/page.tsx`) and three
FAQ answers in `src/lib/location-pages.ts` (two for Belfast International, one for Belfast City, the last also shown
on `/airport-transfer-prices/`). Each loses the claim that a free Long Stay or free-area pickup can be chosen in the
quote. No title, meta description, H1, H2, URL, canonical, internal link or FAQ question changes; the FAQ answers also
appear in those pages' FAQ structured data. Exact before/after wording and the live date are recorded in the pull
request (#1328), so the change can be measured in Search Console. These pages are static and do not follow the
dashboard switch "Always include Belfast airport access charges": if the owner turns it off, a free pickup is offered
again and these passages need his review. The wider freeze and the 7 January review stay in place for every other
proposal.

**Newcastle and Bangor headings (owner, 30 Dec 2026):** a limited exception so customers do not take these towns for
Newcastle in England or Bangor in Wales. The two town pages and their seven airport route pages say "Newcastle, Co. Down" or
"Bangor, Co. Down" in the H1 (`src/lib/town-heading-names.ts`), and the Bangor town page's title gains "Co Down", as
Newcastle's already has. Nothing else: no route page title, meta description, URL, canonical, link, breadcrumb, structured
data or body text changes. Exact before/after wording and the live date are recorded in the pull request, so the change can
be measured in Search Console. The wider freeze and the 7 January review stay in place for every other proposal.

**Home page starting prices (owner, 30 Dec 2026, PR #1422):** a limited exception to the freeze and to the "no public
'from £' price" rule, for the home page photograph only. The prices (`src/components/HeroStartingPrices.tsx`) are worked out
live by the Worker (`/pricing/starting-fares`) from the owner's pricing settings; none is ever written into a page, and with
no reliable price the photograph stays alone. No title, meta description, H1, URL, link or structured data changes, and
`scripts/check-no-public-from-prices.ts` is unchanged: a fixed public price anywhere is still not allowed.

**Airport page starting prices (owner, 31 Dec 2026, PR #1424):** the same limited exception, extended to exactly eleven more
pages and no others: `/airports/` belfast-international, belfast-city, dublin and city-of-derry; and `/transfers/`
belfast-to-belfast-international, belfast-to-belfast-city, belfast-to-dublin-airport, belfast-to-city-of-derry,
dublin-airport-to-belfast, dublin-to-belfast and belfast-to-dublin-city. They show the home page's three-airport photograph in
place of their own, the live prices for the page's own journey and, there and on the home page, the approved benefits
(`src/lib/journey-benefits.ts`). No title, meta description, H1, URL, canonical, link or structured data changes. Everything
else in the freeze stands. The owner accepted that this interrupts the Belfast ⇄ Dublin measurement that began on 27 Dec 2026:
compare those four pages only from the day this went live.

**Vehicle names, 8-Seater Minibus and request starting prices (owner, 30 Dec 2026, #1395):** a limited exception. Asked
about the two 7-seater pages under the freeze, the owner answered "change regardless of SEO". He confirmed the exact
wording list recorded on pull request #1429 on 30 Dec 2026. It is a narrow exception: nothing else in the freeze changes.
- Names: Saloon (Sedan), Estate (Station Wagon), Business Class (Executive Sedan) and 8-Seater Minibus
  (Minivan). `shared/vehicle-display.ts` is the one source; stored vehicle identifiers never change.
- 7-seater wording becomes 8-seater wherever it appears, including the titles, meta descriptions, H1s, links and FAQs of
  `/transfers/7-seater-airport-transfers-belfast/`, `/transfers/belfast-to-dublin-airport-7-seater/` and the pages that
  mention the vehicle. The page addresses do not change: this host cannot redirect them.
- The minibus carries up to eight passengers, not counting the driver. Eight is always a request, never an instant price.
- "From" prices for the request-only vehicles on the quote screen only, beside the total once that vehicle is chosen and never on
  its card (`shared/request-starting-prices.ts`): Business Class is the dashboard's minimum fare, read live; the 8-seater is the owner's £70. `scripts/check-no-public-from-prices.ts`
  is unchanged. No other page's SEO may change, and the 7 January review stays in place.
- **The customer chooses the vehicle (owner, 31 Dec 2026, #1454).** Nothing is preselected on any quote page, and no total,
  offer, Continue, Save or payment appears until a vehicle is chosen. A choice that still fits is kept; one that no longer fits
  is asked for again, never swapped. Do not bring back an automatic choice.
- **No price until a vehicle is chosen (owner, 1 Jan 2027):** "I don’t think the site should show a price unless the customer
  selects a vehicle. Once selected the price appears on the right hand side." No vehicle card ever shows a price. The chosen
  vehicle's fare, offer and breakdown are in the right-hand panel on desktop and the bottom bar on phones and tablets.
- Every vehicle card carries a "Luggage guide", described as a guide and not a guarantee. Saloon is 2 standard 23kg suitcases +
  3 small bags; Estate is 4 large suitcases + 3 small bags and Business Class is 2 large suitcases + 3 small bags (owner, 1 Jan 2027).
  The 8-seater says space is confirmed on request. The quote form counts suitcases only, so the fit rules are unchanged.
- "Your own vehicle. Your party only." is removed from the quote screen (owner, #1448).

**No prices in the animations (owner, 31 Dec 2026):** "I need the prices removed from all the animations as a priority". The
home page and the eleven pages above show the photograph and benefits only (`src/components/HeroBenefits.tsx`): no price, no
discount, and no request for one. `HeroStartingPrices` and the Worker's prices stay, unused, for a dashboard switch he may
want later; do not put them back without his approval. No title, meta description, H1, URL, link or structured data changes.

**Moving benefits above every quote tool (owner, 31 Dec 2026 and 1 Jan 2027, #1436):** "I want all my pages that have a quote
tool, except concert and events to have the animations bar above the quote tool." `HeroSlideshow` gives every page it draws one
(`src/components/HeroBenefits.tsx`, words in `src/lib/hero-benefits.ts`), except concerts and events, and a saved quote. Never
add one there, or a second to a page. Over a page's own photograph it lies on that photograph; a page without one gets a navy
bar and no new picture. `/airports/` and `/airport-transfers-northern-ireland/` show the home page's three-airport picture.
- His wording: "Pre-booked for peace of mind" (was "Guaranteed collection"), "Driver tracking" (always with a visible line that
  the driver shares it) and "Fixed Price". The last two are also the headings beside and under the quote tool.
- The Google slide shows the live rating and count (`useGoogleReviewSummary`), never written in; with no rating there is no slide.
- Presentation only: no title, meta description, H1, URL, canonical, link or structured data changes, and the slides' words
  are not in the pages' own HTML. Everything else in the freeze stands.

**Belfast ⇄ Dublin route pages (owner, 26 Dec 2026):** a limited exception for one release on the four Belfast ⇄ Dublin
pages (`/transfers/belfast-to-dublin-airport/`, `/transfers/dublin-airport-to-belfast/`, `/transfers/belfast-to-dublin-city/`,
`/transfers/dublin-to-belfast/`). Asked whether to lift the freeze for this one release and build the fixes as a draft pull
request, with nothing going live until he says so, the owner answered "Yes, build the draft". No title, meta description, H1,
existing H2, URL or canonical changes. Three things only:
- Internal links: a "Belfast ⇄ Dublin transfers" row in the footer of every page, one link to each of the four pages
  (`DUBLIN_FOOTER_LINKS` in `src/lib/dublin-journey-links.ts`). The Dublin Airport → Belfast page's closing links now name
  the Dublin city → Belfast page first.
- One direction per page: the arrivals page's booking advice and summary line, and the departures page's Business Class note,
  read for their own direction. The Belfast → Dublin city page no longer presents itself as both directions (eyebrow, intro,
  first highlight, its "Dublin city to Belfast" paragraph with a link to that page, and one FAQ answer).
- Private transfer, coach or train: a short factual section on the two airport pages (`comparison` in the route content: no
  operator names, fares or timetables) and one comparison question in the FAQs of the two airport pages and the
  Dublin → Belfast page. Those questions and the changed FAQ answer also appear in the pages' FAQ structured data.
  The owner chose the wording Dot's review recommended (26 Dec 2026): the comparison says how each is priced (a coach per
  person, a private transfer for the whole vehicle) and makes no claim about which costs more or less.
`scripts/check-dublin-route-structure.ts` holds the unchanged titles, meta descriptions and H1s and the new structure. Exact
before/after wording and the live date are recorded in pull request #1345, so the change can be measured in Search Console.
The plan the owner sent with his decision: one controlled release, independent review and testing before publication, then
four weeks without SEO changes to these four pages so the result can be measured. Site-wide template wording, policy
statements and every other page's content are unchanged, apart from the one correction below. The wider freeze and the
7 January review stay in place for every other proposal, and #1116 stays on hold.

**Dublin Airport collection wording, in the same release (owner, 27 Dec 2026; approach decided by Dot at the owner's
request):** every Dublin Airport passenger is met in Arrivals (owner, Oct 2026, confirmed 27 Dec 2026: "Dublin airport met
in arrivals"), which the booking emails already say. Two website passages said otherwise. Pull request #1345 corrects them
in a separate factual commit, and nothing else:
- The last sentence of the route pages' "Vehicles, luggage and airport access" paragraph, on the 32 Dublin Airport route
  pages only: "At Dublin Airport, Saloon, Estate and 7 Seater passengers are met by their driver in Arrivals at Terminal 1
  or Terminal 2." Every other airport's route pages keep "use the agreed airport pickup point".
- One passage of the Dublin Airport guide (`/airports/dublin/`), which keeps its warning not to go to the public taxi rank.
Only Business Class and the paid Meet & Greet add the name board. No title, meta description, H1, H2, URL, canonical, FAQ
or structured data changes come with this correction. Not included, and each needs its own decision: the home page's
"Business Class Meet & Greet" card, because its text also generates the WhatsApp assistant's knowledge
(`shared/whatsapp-knowledge.ts`, Worker code); and the out-of-date example emails in `public/email-previews/`.

**Home page links to the Dublin city pages (owner, 1 Jan 2027):** Google was showing the home page, not the route pages,
for "belfast to dublin taxi" and "dublin to belfast taxi". Asked about the freeze, the owner said "Can you make the changes
regardless of SEO freeze" and chose "Homepage links only" over also changing the home page heading or title, or waiting
until 24 January. One sentence only, in the home page's "Popular Belfast Airport Transfers" section
(`src/components/PopularBelfastTransfers.tsx`): "Travelling between Belfast and Dublin city? See our Belfast to Dublin
taxi and Dublin to Belfast taxi pages for door-to-door transfers to and from your Dublin hotel, home or office." The home
page title, meta description, H1, design and quote form are unchanged, and the four route pages themselves are not
touched. The wider freeze and the 7 January review stay in place for every other proposal.

**Concerts & Events (owner, 7–8 Dec 2026):** the freeze is lifted only for (1) the artist / tour landing
pages the owner publishes himself from Owner Dashboard → Tour pages, and (2) the `/events/` meta description
used while the Events request pages are switched on (its title and H1 do not change). Both are off until the
owner switches Events on, and a draft page is never public. No other page's SEO may change. Switches,
journeys, emails and the rebuild token are described in `docs/events-activation-and-publishing.md`.

**Concerts & Events product decisions (owner, 8 Dec 2026 — every session must follow these):**
- Concerts & Events is **personalised quotation only**. Removing the Events instant quote calculator was
  intentional: **do not restore it**. The homepage and airport instant quote calculators stay unchanged.
- **One exception (owner, 22 Dec 2026): Down Royal, Boxing Day 2026.** The existing form can show a price and take card
  payment for the Saloon (default) and Estate. It is **on** (owner go-live, 22 Dec 2026)
  (`EVENT_INSTANT_BOOKING` on the Worker and `NEXT_PUBLIC_EVENT_INSTANT_BOOKING` in the site build). No discounts on
  these bookings; both cars are one driver and one diary; the 7-Seater stays request-only and follows the owner's
  "Block 7-Seater only" dates; Business Class stays a request. Do not add another event without his approval. See
  `docs/events-activation-and-publishing.md` section 9.
- The request form keeps Address / Hotel / Airport options, separate outbound and return journey details,
  and collections after midnight. Prices are set manually by the owner in the Owner Dashboard.
- Individual SEO landing pages only for events the owner specifically selects and approves. Keep the
  existing Garth Brooks landing page and the automatic website rebuild.
- Only one Claude session changes this repository at a time; check open PRs and recent merges first.

The SEO stability period began on **26 November 2026**. It stays active until the owner explicitly
authorises its removal after the SEO review on 7 January 2027.
- **7 January 2027 is a review checkpoint, not an expiry date.** Do not treat the freeze as lifted
  on or after that date unless the owner has said so.
- During the stability period, every coding agent works in **read-only SEO monitoring and
  recommendation mode**. That means no changes to SEO titles, meta descriptions, H1s, internal
  linking, structured data or landing pages, and no SEO branches, commits, PRs, merges or deploys.
  The only exception is a specific change the owner explicitly approves.
- SEO changes that were approved earlier but never merged (for example older `seo/*` branches) must
  not go ahead without fresh owner approval.

Why: Search Console showed the Belfast International page losing ground after its title was
rewritten five times in three weeks (29 Oct–20 Nov 2026). Frequent title churn stops Google
settling on a page. The pages below are the ones the Phase 2 SEO change (PR #1072) set.

| Page | Frozen title | Frozen H1 | Source |
| --- | --- | --- | --- |
| Homepage `/` | Airport Taxi Belfast, NI & Ireland \| My Airport Taxi NI | Belfast & Dublin Airport Transfers | `HOMEPAGE_SEO_TITLE` in `src/lib/data.ts`; H1 in `src/components/HeroSlideshow.tsx` |
| `/airports/belfast-international/` | Belfast International Airport Taxi (BFS) \| Fixed Fares | Belfast International Airport Taxi & Transfers | `src/lib/location-pages.ts` |
| `/airports/belfast-city/` | Belfast City Airport Taxi (George Best BHD) \| Fixed Fares | Belfast City Airport Taxi & Transfers | `src/lib/location-pages.ts` |
| `/belfast-grand-central-station-taxi/` | Belfast Grand Central Station Taxi \| Pre-Booked, Fixed Fare | Belfast Grand Central Station Taxi Transfers | `src/app/belfast-grand-central-station-taxi/page.tsx` |
| `/locations/lisburn-airport-taxis/`, `/locations/newry-airport-taxis/`, `/locations/craigavon-airport-taxis/`, `/locations/coleraine-airport-taxis/` | as live on 26 Nov 2026 | as live on 26 Nov 2026 | `src/lib/town-hubs-*.ts` |

- Page targeting: the Belfast International page targets "Belfast International Airport /
  Aldergrove / BFS" taxi and transfer searches. The homepage keeps the generic "Belfast airport
  taxi" searches. Do not put "Belfast Airport Taxi" at the start of the BFS title.
- Internal links: keep useful airport links from every relevant town page, with natural anchor text
  that fits the sentence. Don't add a second contextual link to the same airport in the same block.
  Don't randomise anchors or set keyword ratios.
- Don't make further SEO changes because of short-term ranking moves. Present the Search Console
  evidence and get owner approval first.
- Snippet claims must match the real service: say "book online 24/7", never 24/7 drivers. The 5% return
  discount applies to the journey fare. The 100% refund needs cancellation 24+ hours before pickup.

## Visual quality (standing acceptance requirement)
Every feature must be **functionally correct, visually balanced, mobile-first, consistent with
premium branding, and professionally presented**. Typography, line breaks, spacing, alignment and
readability must be deliberately reviewed. Passing technical tests alone does **not** constitute
completion.

- Inspect the **rendered** UI (not only DOM/CSS dumps). Capture mobile screenshots where the work
  is visual, then look at those images for awkward wrapping, orphans, poor contrast, clipped text,
  uneven spacing, misaligned icons/buttons, or unbalanced headings — and fix what you find.
- Prefer responsive sizing, `max-width`, line-height and `text-wrap: balance` / intentional structure
  over brittle hardcoded `<br>` that break at other widths. On very narrow screens, graceful wrap is
  fine; never clip or force horizontal scroll for copy.
- Brand palette (owner decision, 6 Dec 2026 — permanent, replaces the bright green `#45D704` of 30 Nov 2026):
  deep navy `#071C38`, emerald green `#2FBF4A`, white `#FFFFFF`. One emerald throughout the whole site
  (homepage Design 3, airport pages, the quote calculator, Golf Transfers, Business Class, Events, forms,
  buttons, icons, customer emails). The token is `--color-emerald` in `src/app/globals.css` (Tailwind
  `emerald`), and `BRAND_EMERALD` in `shared/business-email.ts` for emails. Never reintroduce `#45D704`.
  - Text on emerald buttons is navy `#071C38` (about 6.9:1). Never white text on emerald (about 2.4:1).
  - Emerald is not a text colour on white: use the darker greens for small text on white (`#16803C`,
    `#18700A`), button depth and hover (`--color-emerald-dark` `#1F9A36`).
  - Do not recolour functional warning, error or status colours, or third-party brand colours such as
    WhatsApp's own green `#25D366`. The raster logo files keep their own artwork colours.
  Cormorant for display headings; clean sans for supporting copy. Keep effects restrained.
- Watch Safari/WebKit specifically for `-webkit-text-fill-color` inheritance (a fill set on a dark
  parent can make navy labels invisible on white buttons even when `color` is correct).
- If Safari on a real iPhone cannot be tested in the environment, say so — do not claim Safari
  verification from Chromium-only tooling.
- Scope visual refactors to the surfaces in the request; do not make broad site-wide CSS changes
  without identifying their effects.

## Desktop quote layout (permanent design requirement — owner, 1 Dec 2026)
Every public page with the instant quote calculator uses the **shared two-column desktop layout**
on screens 1200px and wider: the page's own heading, intro and benefits on the left (~55%), the
existing calculator on the right (~45%), over the page's own imagery. This is a standing
requirement for existing and future pages; no page may go back to the old desktop quote layout.

- **Build quote pages on `HeroSlideshow`.** It marks its section `data-desktop-split` and
  `src/app/desktop-home-twocolumn.css` (imported in `src/app/layout.tsx`) lays it out. New hub,
  airport, town, route, event and campaign pages inherit the layout automatically. Keep each page's
  own imagery, headings, wording and quote configuration (journey props, page type, passenger limits).
- **A page that builds its own hero** must mark its wrapper `data-desktop-split-page="<name>"` and
  add matching 1200px+ rules: EMERGE Belfast (`EmergeBelfastPageClient`, rules in
  `desktop-home-twocolumn.css`) and Business Class (`/business-class/`, rules in `business-class.css`;
  it keeps its **executive enquiry form**, never the instant quote calculator).
- **Phones and tablets are not affected.** All layout rules are inside `@media (min-width: 1200px)`.
  When quote results or checkout show, the calculator goes full width (first step only is split).
- **Exempt (not landing pages, noindex):** the owner Quick Quote tool, the return-offer booking step
  (`/book/`), `/book-quote/`, checkout and payment pages. They keep their own layout.
- **Regression guard:** `npm run check:desktop-quote-layout` (`scripts/check-desktop-quote-layout.ts`)
  runs before every GitHub Pages build (live and preview) and fails if a calculator is placed outside
  the shared layout, the marker or stylesheet is removed, or the legacy `LocationQuoteSection`
  wrapper is used again. Do not weaken or skip it; add a new exemption only with owner approval.
- Layout only: this requirement never changes pricing, booking, checkout, SEO content or tracking,
  and the SEO stability freeze above still applies.

## Cursor Cloud specific instructions

### What this repo is
`My Airport Taxi NI` — a Next.js 15 / React 19 marketing + booking site for a Northern Ireland
airport-transfer taxi service. It is a **static-export** site (deployed to GitHub Pages) with an
optional **Cloudflare Worker** backend under `workers/addresses` (address lookup, bookings, quotes,
tracking, etc.). Shared worker logic lives in `shared/` and is synced into the worker at build time.

Dependencies are installed by the startup update script (`npm install` for the root app and for
`workers/addresses`). No secrets are required for local development: when
`NEXT_PUBLIC_ADDRESSES_API_URL` / `NEXT_PUBLIC_BOOKINGS_API_URL` are unset, the frontend calls the
live production Worker, so the whole site renders and the quote/booking flow works out of the box.

### Running the frontend
`npm run dev` works — it serves the site with hot reload at http://localhost:3000. Use this for
day-to-day development.

Historical note: an earlier revision had a circular import between `src/lib/data.ts` and
`src/lib/paths.ts` that made `npm run dev` 500 on every page with
`ReferenceError: Cannot access 'BASE_PATH' before initialization`. That is **fixed** on `main`:
`paths.ts` no longer imports from `data.ts` (it uses a local `CANONICAL_SITE_ORIGIN` constant), so
it is a leaf module and the cycle is gone.

Cache gotcha: do **not** run `GITHUB_PAGES=true npm run build` and `npm run dev` against the same
`.next` directory. The production export and the dev server share `.next`, and mixing them causes
transient `Cannot find module './####.js'` chunk 404s in dev (not a code bug). If you hit that, run
`rm -rf .next` and then `npm run dev`.

The site also builds as a static export (how it deploys to GitHub Pages), which you can serve for a
production-like check:

```bash
GITHUB_PAGES=true npm run build   # static export -> ./out
npx serve out -l 3000             # optional: serve the exported site
```

### Cloudflare Worker (optional for most UI work)
The frontend defaults to the deployed production Worker, so you only need the Worker locally to test
bookings/addresses/tracking against your own backend.

- Run locally: `npm run dev:addresses` (wrangler dev on port 8787; uses `wrangler.local.toml` demo config).
- To point the frontend at the local worker, set `NEXT_PUBLIC_ADDRESSES_API_URL=http://localhost:8787/addresses`
  and `NEXT_PUBLIC_BOOKINGS_API_URL=http://localhost:8787/bookings` at build time.

### Lint / typecheck / build commands
- Frontend lint: `npm run lint` (warnings only; exits 0).
- Frontend build (static export): `GITHUB_PAGES=true npm run build`.
- Worker typecheck + dry-run deploy: `npm --prefix workers/addresses run build` (runs `tsc --noEmit`
  then `wrangler deploy --dry-run`; it also syncs `shared/` into the worker).

### Notes
- Node 22 is present and works; CI pins Node 20. Both build the export successfully.
- The `SITE_OFFLINE` flag in `src/lib/data.ts` gates the whole public site behind a holding page when
  `enabled: true`. It is currently `false` (full site shows). If a future run sees only a holding
  page, check that flag.

### Fonio phone receptionist (natural business name)
When changing Fonio prompt copy, spoken `say` strings, or related docs
(`docs/fonio-receptionist-prompt.md`, `docs/fonio-tool-config.md`, `/voice/*`):

- Use the business name **once** in the opening greeting only, spoken as **My Airport Taxi**
  (e.g. “Good morning, My Airport Taxi. How can we help?”). Never say “NI” out loud — callers
  hear it as “AI” (owner decision, 15 Nov 2026). Written SMS/WhatsApp/email keep “My Airport Taxi NI”.
- After the greeting, speak as **we / us / our**. Do not repeat the full name when asking
  questions, quoting, confirming, sending links or ending calls.
- Only repeat the full name if the caller asks who they are speaking to, or clarification is
  genuinely needed.
- Avoid robotic closings such as “Thank you for choosing My Airport Taxi NI”.
- Prefer short warm phrases (“No problem at all”, “Certainly”, “That’s grand”, “We can check
  that for you”) without overusing them.
- Do **not** ask “Is there anything else I can help you with?” after every answer; offer further
  help only when the topic is finished or the caller seems unsure.
- Never introduce as an AI unless asked directly (then answer truthfully).
- SMS/WhatsApp bodies may still prefix **My Airport Taxi NI:** so the sender is clear in text —
  that does not apply to spoken phone turns.
- Phone booking links use the existing website `/book-quote` → Stripe Checkout path. Never collect
  card details on the call; never say paid until backend Stripe verification updates the booking.
  Do not rebuild payment code for Fonio — reuse the working Stripe integration.
- Never promise a driver has been assigned because Stripe payment succeeded — confirm only booking
  status verified by Booking Lookup; driver details follow closer to pickup.
- Distinguish SMS/WhatsApp link statuses accurately: `generated` (prepared, not sent), `accepted`
  (accepted for sending — may say “we've sent the link”), `delivered` (handset delivery only when
  the tool returns it). Prefer `sayAfterSmsAccepted` after a successful Fonio SMS send.
- When Get Quote returns `ok=false`, do not quote a fare — follow `askNext` / missing / error fields.
- Inbound greeting is Europe/London local time and must be spoken once only.
- Do **not** deploy or paste changes into the live Fonio assistant without explicit approval.
  Review copies live in `docs/fonio-receptionist-prompt.md`.
- In every Fonio-related reply to the user, end with **one copyable** block: the full current
  receptionist prompt from `docs/fonio-receptionist-prompt.md` inside a single ` ```text ` fence
  (for ChatGPT / Fonio paste). Do not ask them to open the file for the prompt text.
