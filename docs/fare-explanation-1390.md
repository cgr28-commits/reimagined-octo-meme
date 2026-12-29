# The fare explanation in WhatsApp, email and Olivia (issue #1390)

Owner instruction, 29 Dec 2026. Uses the helpers that went live with #1392 (`docs/quote-clarity-1390.md`).
**Status: draft. Nothing is merged, deployed, switched on or sent. Every switch is off by default.**

## 1. Owner decisions, 29 Dec 2026, 21:29

1. **The meter figure is left out when our fare is higher.** This replaces the earlier choice to show it either way.
2. **"Your collection is guaranteed" stays**, said only of a confirmed booking.
3. **Belfast and Dublin, both ways, get a labelled illustration with its own setting**: Off, If lower (the default, as
   decision 1) or Always. Relayed by Dot (comments 8200241894, 8201524335 and 8201676479); it replaces "do not invent
   cross-border figures" for this route only. It and the Northern Ireland box do not affect each other.

Why the first was asked. With real calculator runs, our fixed fare is
**above** the legal maximum meter fare on most short journeys, and holiday fares widen the gap.

Made-up addresses to Belfast International, Saloon, one way. Code default prices, not the live dashboard's.
Holiday rows use the owner's rule of 18 Dec (double on the four dates).

| From | When | Fixed fare | Meter estimate |
| --- | --- | --- | --- |
| Lisburn | Weekday 9:30am | £46 | £30–£38 |
| Belfast | Weekday 9:30am | £47 | £32–£39 |
| Bangor | Weekday 9:30am | £65 | £55–£63 |
| Newry | Weekday 9:30am | £87 | £84–£91 |
| Lisburn | Christmas Eve 10am (ordinary rate until 2pm) | £92 | £30–£38 |
| Lisburn | Christmas Day 10am | £92 | £59–£76 |
| Belfast | New Year's Day 10am | £94 | £61–£78 |
| Newry | New Year's Day 10am | £174 | £163–£180 |

The owner panel has the box **Leave the meter figure out when your fare is higher**, ticked by default. Those customers
get the fixed price and the four points, and nothing is said about a meter. With the prices above, few journeys
would carry the figure: longer ordinary ones such as Newry, and fewer once the drive-to-pickup charge or holiday fares apply.

## 2. What each channel does when its switch is on

| Channel | When | What |
| --- | --- | --- |
| WhatsApp | "Too expensive" (the existing 5% offer's trigger) | One message, Book now button: the four points, the existing offer sentence word for word, journey amounts of a return, the estimate |
| WhatsApp | "Any discount?", "cheaper elsewhere" where the assistant's rules answer | The same at the quotation's own price, no offer |
| WhatsApp | First quotation, Christmas Eve, Christmas Day, New Year's Eve, New Year's Day | Today's quotation unchanged, then one note with its own Book now button |
| "Quote saved" email | Those four dates, when the price is held | A section under the Book now button |
| Olivia | Those four dates | Added before the booking question |
| Olivia | Caller says it is dear | `priceObjectionSay` in the Get Quote reply. Needs the prompt line in section 6 |
| Owner Quick Quote | Those four dates, WhatsApp fully on | The same note in the copyable reply |

- **Once per quotation.** A second objection gets today's reply.
- **Short layout** (owner, 22:25, relayed in comment 8201900000): the fixed fare, the meter figure, one line with the customer's own date, time, rate and waiting, then the reassurance. The hypothetical bank-holiday line and the miles are no longer shown. With the 5% offer, its own sentence stands in for the fixed-fare line.
- **WhatsApp limit.** A message with a button holds 1,024 characters. The longest here is under 900.
- **The four points:** 24/7 service, guaranteed collection once the booking is confirmed, driver details normally 24 hours before pickup, a fare that does not rise with traffic.
- **Business Class, owner-typed prices:** no metered figure. **Across the border:** Belfast and Dublin only, see section 3.
- **Not included:** the website's own quote page. The email gaps are listed below.

### When a quotation may be explained

`workers/addresses/src/fare-explanation-eligibility.ts` is asked at every entry point before any price, comparison or
Book now button is written. It reads the checks the payment step already makes, through the payment step's strict
store, and adds no rule of its own.

| Quotation | Result |
| --- | --- |
| Instant: open, in date, diary free by the payment step's checks | Explained |
| The owner's own Quick Quote (he set the price and link) | Explained, even at a request-only time. Not on a closed day |
| Short notice, request-only time, or a clash he confirms first (card hold) | Not explained. Today's message |
| Paid, cancelled, expired, or a time limit that cannot be read | Not explained |
| Special price that ended, was re-priced or cannot be verified (Empty Run) | Not explained |
| No date chosen yet, or the diary, settings or bookings cannot be read | Not explained |

On WhatsApp a later objection must also match the chat: same link, amount, addresses, times, passengers and bags as
the quotation last sent. The "Quote saved" email needs the held price's amount and times to match the email.
Storage can be up to about a minute behind a change, as at the payment step, which checks again before any charge.

**Chats that do not ask for a date** (no evening, night or weekend surcharge switched on) are therefore not explained.

### Sending

Each form is tried once. A server error (5xx), 408 or no answer may mean it arrived: nothing else is sent. Only a
4xx refusal goes on to the text form, then to today's reply. The once-per-quotation mark is stored before sending and
removed only when WhatsApp certainly took nothing. The festive note is sent only after an accepted quotation.

### Email coverage, and what is missing

Covered: the "Quote saved" email only. Not covered: owner-priced request quotation emails, Olivia's emailed booking
link, the owner's own copy of quote emails (requested 29 Dec, 22:13; a separate small draft), and price objections that arrive by email (#1396). An owner-typed price keeps no route figures, so no meter
figure could be given there without guessing. These would be a separate change; approval and payment rules stay as they are.

## 3. Belfast and Dublin

> Your fixed fare: £238
>
> Illustrative NI meter fare: £200–£208
> Based on the NI maximum meter tariff for Mon 18 Jan at 09:30: Rate 1 (weekday daytime), 0–30 minutes' waiting. Tolls
> and airport charges are not included (they are in your fixed fare). This applies Northern Ireland rates to the whole
> route as an example. It is not an actual Irish or cross-border fare.

- **Which journeys:** each end is a Belfast city address (BT1 to BT17, or "Belfast" named as the city), Belfast International, Belfast City Airport, a Dublin city address (Eircode D01 to D24 and D6W, or "Dublin" named as the city) or Dublin Airport, and the calculator measured 130 to 230 km. Lisburn, Newry, Swords, Dundalk, Cork and unclear addresses get no figure.
- **The figure:** the rate at the booked local time, including the bank-holiday and Christmas rates. A return adds the two journeys, each at its own rate. No toll or airport charge is added. 
- **In practice.** Belfast City Hall to Dublin Airport, Saloon, code default prices, not live. The reverse is £5 more.

| When | Illustration | Fare, default holiday surcharge | Fare, holiday fares doubled |
| --- | --- | --- | --- |
| Weekday 9:30am | £200–£208 | £233, above | n/a |
| Christmas Eve 9am | £200–£208 | £279, above | £462, above |
| Christmas Eve 3pm | £390–£407 | £279, **below** | £462, above |
| Christmas Day 10am | £390–£407 | £279, **below** | £462, above |
| New Year's Eve 9am | £200–£208 | £348, above | £462, above |
| New Year's Eve 9pm | £390–£407 | £348, **below** | £462, above |
| New Year's Day 9am | £390–£407 | £348, **below** | £462, above |

  On "If lower" the illustration is shown only where the fare is not above it. The owner expects to be lower on the four
  dates: that holds in Rate 4 hours without doubled fares, and not with them. Check live fares before go-live.

## 4. Out-of-area pickups

"Our service is based in Belfast. For pickups outside the Belfast area, your fixed quote takes into account any
necessary travel to reach you." Said only when the drive-to-pickup charge really changed the fare: the calculator
prices the journey again without it and compares. The quotation keeps yes or no, never the amount, miles or base.
Never said for a Smart Journey price, a fixed corridor fare, a one-way airport collection, or when both ends are out
of area. No message says a driver is coming from Belfast, because nothing at quotation time establishes that.
The comparison uses the passenger's own road distance only.

## 5. Follow-up audit (report only, nothing changed)

| Follow-up | Timing | Consent and limits | State |
| --- | --- | --- | --- |
| WhatsApp quotation reminder | 60 minutes after the customer's last message, once per quotation | 24-hour window; stopped by opt-out, payment, expiry, a newer quotation, an owner pause or a new message | Live |
| "Your transfer quote is waiting" email | About an hour after contact details are added, once per quote | Marketing consent and unsubscribe link; skipped if booked, paying or under 3 hours away | Live |
| Saved-quote reminder emails, first and final | 24 hours and day 5 | n/a | Off in code. The email promises no follow-ups |
| Dropped-call WhatsApp | A minute after the call | One per number in 24 hours; paid template | Live. Not a quotation follow-up |
| "Your booking isn't finished yet" email | About 10 minutes after an unpaid checkout | Once per checkout | Existing. Not a quotation follow-up |

**There is no second quotation follow-up on any channel, so there is no final one to replace.** The one that fits is
the single WhatsApp reminder: the explanation could replace its "What's included" list with no extra message and no
consent change. Recommendation: not yet. Those customers have not raised price, and on short journeys the figure
counts against us. See how the objection reply performs first. A new third message is not recommended: it would fall
outside the 24-hour window (paid template) or need marketing consent.

## 6. Olivia: proposed prompt line (not live, do not paste before go-live)

Under "Quotation — step 3: Get Quote", after "ok is true":

> - If the caller says the price is too high, too dear or cheaper elsewhere: if Get Quote returned priceObjectionSay, speak it word for word, once, then offer the booking link. If it isn't there, say "I understand. It's a fixed price for the whole car, and it won't go up because of traffic." Never offer a discount, never name another company, and never work out or guess any other figure.

`docs/fonio-receptionist-prompt.md` matches the live assistant, so it is unchanged here. Calls are charged, so she says the figure in
one sentence and the reassurance in one more: at most 75 words in the checks, plus one sentence for an out-of-area pickup.

## 7. Previews

Built by `scripts/build-fare-explanation-preview.tsx` from the real channel code with made-up customers. Chrome only:
not checked in Safari, on a real iPhone, or in WhatsApp itself.

| "Too expensive", return from Newry | Not chosen: fare above the estimate, figure shown | As it will go: figure left out |
| --- | --- | --- |
| ![1](fare-explanation-1390/1-objection-out-of-area-return-phone-390.png) | ![2](fare-explanation-1390/2-objection-fare-above-estimate-phone-390.png) | ![3](fare-explanation-1390/3-objection-estimate-left-out-phone-390.png) |

| New Year's Day | Christmas Eve morning | Belfast to Dublin, as it will go |
| --- | --- | --- |
| ![4](fare-explanation-1390/4-new-years-day-quotation-phone-390.png) | ![5](fare-explanation-1390/5-christmas-eve-morning-quotation-phone-390.png) | ![6](fare-explanation-1390/6-dublin-as-it-will-go-phone-390.png) |

| Belfast to Dublin, set to Always | Dublin to Belfast, set to Always | Olivia, Dublin, set to Always |
| --- | --- | --- |
| ![6a](fare-explanation-1390/6a-belfast-to-dublin-phone-390.png) | ![6b](fare-explanation-1390/6b-dublin-to-belfast-phone-390.png) | ![7a](fare-explanation-1390/7a-olivia-dublin-phone-390.png) |

| Olivia | "Quote saved" email | Owner switches |
| --- | --- | --- |
| ![7](fare-explanation-1390/7-olivia-phone-390.png) | ![8](fare-explanation-1390/8-quote-saved-email-phone-390.png) | ![9](fare-explanation-1390/9-owner-switches-phone-390.png) |

## 8. How it is built

| File | Role |
| --- | --- |
| `shared/fare-explanation.ts` | Stored quotation to explanation, and each channel's wording |
| `shared/fare-explanation-settings.ts`, `workers/addresses/src/fare-explanation.ts` | Switches, change record, figures kept with a quotation |
| `workers/addresses/src/fare-explanation-eligibility.ts` | May this quotation be explained now |
| `src/components/OwnerFareExplanation.tsx` | WhatsApp Message Centre, Fare explanation |
| `workers/addresses/src/quote-handlers.ts` | One internal yes/no signal: is the drive in the fare. No price changes and nothing in the public reply |
| `scripts/check-fare-explanation.ts` | 27 groups through the real handlers |

While any switch is on, a calculator-priced Quick Quote keeps an internal `fareParts` record. It is never sent to the
browser. Settings that cannot be read count as off.

## 9. Risks

- **"Guaranteed".** Dot's review asked that it not contradict the Terms, which let us cancel a confirmed booking with a full refund and exclude delays outside our control. The owner was told this and kept the wording. Whether the Terms should change is a separate question.
- **Existing sending rule, not changed here.** Today's quotation message treats a 5xx answer as a refusal and may send its text form as well. Only the new messages use the stricter rule.
- The tariff is statutory and can change. Checked 29 Dec 2026; check again before go-live and each January.
- Merging starts the Worker deployment and the website publish. With the switches off, messages do not change.
- WhatsApp's and the mail apps' own rendering has not been seen.
