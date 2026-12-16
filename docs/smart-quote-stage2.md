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

The line-by-line explanation is the existing owner-only `buildOwnerFareBreakdown`. If it disagrees with the
calculator (some airport-to-airport journeys), the card shows the calculator's own totals instead.

## Safeguards

- **Off by default.** `OWNER_FARE_RECOMMENDATIONS = "0"`: the routes answer 404 and the cards show nothing new.
- **Owner key, header only.** No customer, driver or public route returns any of it.
- **Read-only pricing.** The calculator runs on a view of storage that ignores writes, so it can't add to the Smart
  Ops log or anything else.
- **One private write.** A saved price goes to `owner-fare-decision:<source>:<reference>` with the settings version,
  fares, difference, reason and history. It holds no customer details and nothing else reads it.
- **Never overwritten.** If the journey or the fare changes later, the owner's price stays and the card says so.
- **Paid, closed and at-checkout enquiries are not priced.**
- **Gaps stop the fare:** missing vehicle, luggage, passengers, dates or times; past pickups; a return before the
  outbound; too many passengers; extra stops (the calculator can't price them); a route or a drive from home that
  can't be measured. One failed journey means no total.

## Event surcharges: what the investigation found

No pricing rule was changed. Both are existing behaviour, reproduced in `scripts/check-fare-recommendation.ts`.

**1. After midnight.** A listed event's collection rate covers 00:00 to 23:59 on the event date. It runs past midnight
only if the listing has an end time earlier than its start time. Most listings have no end time, so a 00:30
collection gets the normal rate. The card now flags it.

| Option | Effect | Code change |
|---|---|---|
| A. Special date rule in the dashboard: from the venue, until 03:00 next day | That event only | None |
| B. Add an end time to the event listing | That event only; also changes what the listing shows | None |
| C. Extend every listed event's window to 03:00 | All events | Yes, a pricing rule change |

**2. Ordinary journeys from a listed venue.** The rate applies to any collection from the venue's name that day, at any
hour, whatever the journey is for. A well-known address can therefore be charged the event rate for an airport run. The
card flags it, adds no event wording, and leaves the fare as the website has it.

| Option | Effect | Code change |
|---|---|---|
| A. Special date rule at 0% from that place, on that date | Back to the normal rate there | None |
| B. A "no collection rate" tick on the event listing | Owner decides per event | Yes |
| C. Apply the rate only from some hours before the event ends | All events | Yes, a pricing rule change |

**3. Related.** When the drive from home can't be measured, the website calculator leaves the drive-to-pickup charge out
so the booking isn't blocked. The card refuses to show a fare when it can prove that happened, and otherwise notes it.
The website is unchanged.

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

## Known limits

- Saved prices use key-value storage. Two devices saving within about a minute of each other could conflict; the
  history keeps the later save. Nothing acts on this price yet. Stage 3 should move it into the quotation record.
- A long golf trip makes several address and route lookups. If any fails, the card asks to try again.
- Golf addresses, and others typed rather than picked, must be ticked as checked.
