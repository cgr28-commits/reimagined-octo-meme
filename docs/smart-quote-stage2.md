# Smart Quote & Approval Centre: Stage 2

Private recommended fares on the owner's enquiry cards. Owner approved building this as a **draft** on
16 Dec 2026. Merging, deploying and switching it on each need his separate approval.

This repository is public: no live fares, owner-only settings, customer details or booking references here.

## What it does

1. The owner opens an enquiry. The card asks the Worker for a recommended fare.
2. The Worker reads the stored enquiry and lists anything missing. With a gap there is no fare.
3. Each journey is priced by the live website calculator with the live dashboard settings.
4. The card shows the fare, every charge, surcharge and discount behind it, and anything to check.
5. The owner approves the fare or types his own. That is saved privately. **Nothing is sent.**

| Enquiry | Where the card shows | Can save a price? |
|---|---|---|
| Concerts & Events, Business Class | Event & Business Class request | Yes |
| Golf | Golf enquiry | Yes |
| Website requests (7-seater, long distance, request-only) | Website requests, on a tap | Yes |
| Personal quotes | A2A Quotes, on a tap | Yes |
| Short notice | Requests, on a tap | No. Comparison only: the card is held for the price shown to the customer |
| Phone, WhatsApp, owner-created | Quick Quote (already uses the same calculator and breakdown) | Unchanged |

## One source of prices

`workers/addresses/src/owner-fare-recommendation.ts` contains no fares, rates or fees. It calls:

1. `priceWithMainQuoteTool`: the website's own `/quote/calculate` handler, in process;
2. `quoteAirportAccessCharges`: Express and Meet & Greet, from the dashboard fees;
3. `composeWebsiteFareBreakdown`: Business Class minimum and whole-pound rounding, as at checkout.

The calculator prices with **the same copy of the settings** the rest of the card uses, passed to it in process, not its own
10-second copy. The whole copy (settings, listed events, any offer) is read afresh and compared when pricing ends. A
difference, or a failed read, means no fare. The public quote route passes nothing and behaves exactly as before.

The line-by-line explanation is the existing owner-only `buildOwnerFareBreakdown`. If it disagrees with the
calculator (some airport-to-airport journeys), the card shows the calculator's own totals instead.

## Safeguards

- **Off by default.** `OWNER_FARE_RECOMMENDATIONS = "0"`: the routes answer 404 and the cards show nothing new.
- **A separate owner key, header only.** With no owner key set up, the driver key stands in for it elsewhere; not here.
  No customer, driver or public route returns any of it.
- **Read-only pricing.** The calculator runs on a view of storage that ignores writes, so it can't add to the Smart
  Ops log or anything else.
- **One private record.** A saved price is its own durable record (`fare-decision:<source>:<reference>`, in the existing
  `BespokeQuoteCoordinator` class, so no migration). Version check and save are one locked step: of two devices saving at
  once, one wins and the other is told. No customer details; removed 400 days after the last change.
- **Saved against a revision.** The server makes a digest of the details, the owner's choices, all the settings, every
  charge and every warning. Saving needs the digest he was shown, and it is worked out again then.
- **Never overwritten, never shown as current when it isn't.** If the details, the fare, or anything behind an unchanged
  fare moves, or there is no fare now, his price stays and the card asks him to check it.
- **What "current" means:** worked out again with today's settings, the details, fare, charges, rates and checks are all the
  same. It does not mean the settings are untouched. The approved revision is kept with the price, and if he has edited
  his settings since, the card says so beside it.
- **Read again before saving.** The enquiry is loaded once more just before the save; a change or a payment stops it. A
  change in the last instant can still slip past, because the enquiry and the private price are separate records. Nothing
  uses this price yet, and the next opening would show it. **Stage 3 must check and save in the quotation's own record.**
- **Old choices don't hide new details.** If the customer's details change, his earlier vehicle, passenger and luggage
  choices are cleared, not reused.
- **Goes when switched off.** An open dashboard asks again on focus and every half minute, and takes the cards down.
- **Paid, closed and at-checkout enquiries are not priced.**
- **Gaps stop the fare:** missing vehicle, luggage, passengers, dates or times; past pickups; a return before the
  outbound; too many passengers; extra stops (the calculator can't price them); a route or a drive from home that
  can't be measured. One failed journey means no total.
- **Drive from home:** the existing resolver's own answer is used (charged, really zero, exempt, switched off, failed).
  A failure means no fare. The base, miles and addresses never leave the server.
- **Offers:** a live offer switches the return discount off. If that can't be confirmed, a return gets no fare. The website
  keeps the discount in that case, unchanged.
- **Linked quotes:** airport access, child seats and luggage notes are taken from a request's linked quote only if addresses,
  dates, times, passengers, luggage and vehicle all match. Otherwise nothing is copied and the card asks him to check.
- **Put to the owner, with a tick:** airport access the customer never chose, a group vehicle request, a different vehicle
  or party size from the one requested, golf bags, child seats and anything else the customer wrote.
- **Reasons only for what was charged.** A higher rate is explained only on a leg where the calculator's own per-leg fares
  prove it was added, and only when exactly one rule explains it. Any event or venue rate, listed or typed by hand, is
  questioned and gets no wording unless it is clearly the customer's own event (same name, or their venue that day or night). Changing the price hides the suggested wording.

## Pricing questions for the owner

Event rates after midnight, ordinary journeys from listed venues, the drive-to-pickup charge and golf discounts are
existing rules. None was changed. Findings and options: [`smart-quote-pricing-decisions.md`](./smart-quote-pricing-decisions.md).

## Prepared for later stages (not built)

Design only. No code, route, email or customer page for any of this exists in Stage 2.

**Declining (Stage 4).** Reuse each queue's existing decline (`owner_decline`, short-notice decline with its card-hold
release). Add one editable message, previewed first and sent once through the Email Centre, and a separate private
reason that the message builder cannot receive.

**Alternative dates, times and vehicles (Stage 4).**
- Alternatives are a list on the one quotation record, each priced by `recommendFare` with its own snapshot.
- They live in the record's Durable Object, so accepting one closes the rest in the same step.
- Payment links for earlier offers are closed before a new one opens, as #1207 does for quotations.
- Airport collections need two stored times first: flight landing (never changed) and agreed meeting time (later
  only). Until then they stay paused, as today. Airport departures: earlier only.
- A higher fare never uses an existing card authorisation. The customer agrees and authorises again.
- Diary checks read the Smart Journey enquiry check and the reservation ledger. They wait for #1213.

**Explaining higher fares (Stage 5).** `src/lib/premium-explanation.ts` already names the rule that set each journey's
rate and suggests the owner's wording, shown to him only. Rules it keeps:
- the normal evening, night and weekend rate is never explained;
- a rule that lost to a higher one is never mentioned;
- if no rule explains the rate, it says nothing;
- no percentage; no wording for a price the owner raised himself.

Stage 5 would make the wording editable and add it to the quotation as its own field, never through the owner's notes.

## Rollback

Set `OWNER_FARE_RECOMMENDATIONS` to `"0"`. Saved prices stay in storage, unread. Reverting the change leaves nothing
behind in any enquiry, quotation, booking or setting.

## Map lookups

Measured with the made-up world, from cold. Repeats within 10 minutes cost nothing.

| Card | Address lookups | Road routes |
|---|---|---|
| Address to airport | 1 | 2 |
| Address to address | 2 | 3 |
| Six-journey golf trip | 10 | 9 |

About the same as one website quote per journey. Event, Business Class and golf cards price when opened; lists wait for a
tap. Address lookups use the existing Google key, so they count towards its usage. An open dashboard with a card on it
also makes one small status request every half minute.

## Proving the fares before switch-on

`OWNER_FARE_RECOMMENDATIONS` has three positions: `"0"` off, `"check"`, `"1"` on. At `"check"` the feature is still off: no
enquiry is read, no card is shown and nothing can be saved. One owner-only panel appears under Enquiries, "Check recommended
fares against the website". It prices 15 trips between public places on the live server, including a return, a fixed Derry
fare, an airport minimum fare and the last concert night at 01:00 (that one drops off once the night has passed).

The server works out both sides. The recommended fare goes through the feature's own code. The website's price goes through
`handleQuoteCalculateRequest`, the public calculator, with no owner key. The panel then turns that answer into the amount
payable with `buildOpenWebsiteFareBreakdown`, the quote card's own function, with free airport access.

**Match** needs all of these: the same final price and the same price before rounding, to the penny; a real mileage on both
sides, and the same one; the vehicle and journey type asked for; a route measured afresh on both sides; and, where a trip is there to
test a rule, that rule used. Anything else is **Failed**: a refusal, no answer, a server error, another vehicle, a missing mileage.
Only Business Class and the 7-seater can be **Not compared**, and only when the website says it needs a personal quote. Those
fares are never called verified. The check passes only when nothing failed and every saloon and estate trip matched, so a
trip can't drop out of the count.

**Routes.** The website remembers a route for 10 minutes, and a drive from home for longer. The check reads neither and fills
neither: each side looks up its own addresses, route and drive from home. Customers' quotes use both as before. Both sides still
use the same map services and the same calculator code, so this proves the feature agrees with the website. It
doesn't prove the maps or the owner's price settings are right.

**Records.** The check makes no quote log, no Smart Journey shadow record and no drive-charge count, and its storage is read-only.
That is switched by an in-process option (`withQuoteInternals`). Nothing in a public request can set it.

Each position is a separate owner decision. Going from `"0"` to `"check"` and to `"1"` are one-line changes, each undone the same way.

Before that, on 17 Dec 2026, the feature's code was run privately with the owner's live settings. Every address and route it
asked for was answered by the live address search and the public road router. 35 of 35 trips matched the live website on
price and mileage.

## Before it is ever switched on

1. Owner approval to merge and, separately, to switch on. Merging to `main` deploys the Worker and the website.
2. A run on isolated staging with the real flag and real owner and driver keys, using made-up enquiries of every kind.
3. A look at it on the owner's own iPhone.
4. The comparison above on the live server, at `"check"`, showing "Check passed".
5. #1213 and #1216 checked again on whatever `main` is by then.

## Known limits

- Settings are read from key-value storage, which can serve a copy up to about a minute old in another location. The
  website has the same limit, so "today's settings" is not a promise of the very latest edit. The revision still protects a save made against an older copy once the new one is visible.
- Request forms that don't save an airport access choice leave it unknown. The card asks; the forms are unchanged.
- A long golf trip makes several lookups. If any fails, the card asks to try again.
- Safari's engine is tested with iPhone profiles in GitHub, not on a real iPhone. The cards were also
  looked at in WebKit (`docs/smart-quote-stage2/webkit-cards.png`).
