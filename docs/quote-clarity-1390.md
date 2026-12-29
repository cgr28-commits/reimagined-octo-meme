# Quotation clarity: return journey amounts and the meter estimate (issue #1390)

Owner request, 29 Dec 2026, with the refinement (15:12), the acceptance example (15:23) and the technical
clarification (16:12) posted on the issue. **Status: draft. Nothing is merged, published, switched on or sent.**

**What is connected in this draft:** the website quote card shows the two journey rows of a return under
"Amount payable" (section 12). If this were merged and published, that is the one thing a customer would see
differently. **What is not connected:** the meter estimate and the value message. No WhatsApp message, email or
call uses them, and each of those channels is a later, separate step that needs Colin's approval.

No price, percentage, eligibility rule, fee, availability rule, approval rule, checkout step, message template,
SEO element or home page element is changed.

**Second round, 29 Dec (evening).** Dot's independent review of the first commit is answered in section 11,
finding by finding. The choices in section 7 marked "recorded" come from the note posted on the pull request at
16:36 UK, which reports Colin's decisions made in his conversation with Dot. They are applied here as the
draft's settings; each is one setting and can be changed back in a line.

## 1. What is here

| File | What it does |
| --- | --- |
| `shared/return-leg-breakdown.ts` | The outbound and return amounts of a return quotation after the existing discount, in whole pennies, adding up to the amount already quoted. Refuses when it cannot be done truthfully. |
| `shared/ni-taxi-meter.ts` | The Northern Ireland maximum-meter tariff, which rate applies at any local date and time, and an estimate for a journey with a lower and a higher scenario. |
| `shared/quote-value-message.ts` | The wording: reassurance first, then the fixed price (with the two journey amounts), then the labelled estimate, then the benefits that apply. WhatsApp, email and phone forms. |
| `shared/quote-clarity.ts` | One function that turns what a quotation already knows into the three things above, so every channel states the same figures. |
| `src/components/QuoteClarity.tsx` | The rows and panels for the website and the owner tools. The two journey rows are shown by the website price breakdown; the value panel and the owner's note are not mounted on any page. |
| `src/lib/website-return-legs.ts` | Works out the two journey amounts for the website quote card from the quote service's own figures and the breakdown on screen. Fails closed. |
| `scripts/check-website-return-legs.ts` | 345 return journeys through the real calculator and the real breakdown component, 4,608 more across special dates, drive charges and vehicles, and every case where no rows may be shown. |
| `scripts/preview-website-return-legs.mjs` | Opens the real home page quote card in a browser at phone, tablet and desktop widths and checks the rows there, in Chromium and in the Safari engine. Every outside request is answered locally or refused. |
| `scripts/check-return-leg-breakdown.ts`, `check-ni-taxi-meter.ts`, `check-quote-value-message.ts`, `check-quote-clarity-render.ts` | The tests (section 8). |
| `scripts/build-quote-clarity-preview.tsx`, `scripts/lib/quote-clarity-scenarios.ts` | Build the preview pictures below from the real components with fictional data. |

`workers/addresses/shared/` holds the usual synced copies of the four shared files.

Four existing files are edited, for the website rows only (section 12): `src/components/QuoteCard.tsx`,
`src/components/QuoteFareTrust.tsx`, `src/lib/quick-quote-api.ts` and `src/lib/quote-display-fare.ts`.

## 2. Inventory: every existing quote path

"Journey amounts" means a reliable amount for the outbound journey and for the return journey.

| Path | What a return shows today | Where the price comes from | Journey amounts available? | What showing them would need |
| --- | --- | --- | --- | --- |
| **Website quote results and price details** (`QuoteCard.tsx`, `QuoteFareTrust.tsx`) | "Return journey fare" (both journeys, before discount), "Return Booking Discount", airport charge for each journey, total saving, "Amount payable" | Worker `/quote/calculate` | **Yes.** The reply carries `outboundOneWayBeforeAccessGbp`, `returnOneWayBeforeAccessGbp`, `outboundFixedGbp` and `returnFixedGbp`. The quote card kept the first two and dropped the fixed-cost pair. | **Done in this draft (section 12):** the card keeps all four and the breakdown shows `ReturnJourneyAmounts` under "Amount payable" |
| **Checkout price breakdown** (`FinalPayableBreakdown`) | The same rows | The same | **Yes**, the same data | The same |
| **Quick Quote, calculator price** (owner tool). The WhatsApp assistant's quotations and Olivia's quotations are Quick Quotes too: all three call `createPricedQuickQuote` | "£X fixed return fare" in the reply or picture; the total on the booking page | The same calculator, through `priceWithMainQuoteTool` | **At pricing time only.** The record stores `quotedAmount`, `calculatedAmount` and the discount fields, not the figures for each journey | Store a small snapshot of the four figures on the record when it is priced (a new optional field) |
| **Quick Quote, owner-typed fare** (`pricingSource: "owner-manual"`) | The total | Colin types it | **No.** A total and nothing else | Total only, or optional owner-typed journey amounts with validation (section 5) |
| **"Send a price"** (`/owner/price`, website requests) | The total with a payment link | Colin types it | **No** | The same |
| **Personal Quote, fixed agreed amount** | The agreed amount, and "You save" against the standard fare when given | Colin | **No** | The same |
| **Personal Quote, live discount** | Priced again by the quote tool on the customer's page, then Colin's discount | Calculator | **Yes** on that page, as on the website. Colin's discount is shared between the journeys like the return discount | As the website |
| **Saved quote** ("Save my quote" email and page) | The total, and the held-price link | Snapshot: `totalAmount`, `returnSavingGbp`, `airportChargesGbp`. The fields `outboundAmount` and `returnAmount` exist, but nothing writes them | **No** | Keep the calculator's figures with the saved quote, or read them from its held Quick Quote once that stores them |
| **Address-to-address personalised quotation** | The quoted price and how long it is valid | Colin | **No** | Total only |
| **Business Class and Golf quotations** | Colin's prices | Colin | **No** (owner prices). Business Class is also outside the meter comparison | Total only |
| **Concerts & Events quotations; Down Royal instant price** | Each journey's own fare, then the return discount on the pair (`returnPairDiscountGbp`, `EventInstantPrice.tsx`) | Calculator, with Colin's control on quotations | **Yes**, before discount | The same helper would give the amounts after discount |
| **WhatsApp price objection** (`whatsapp-quote-bot.ts`) | "Too expensive", first time: the one-time 5% book-now offer. Any other objection: a value reply written by the assistant, with a fixed fallback | n/a | n/a | Decision 7 in section 7. Not changed here |
| **Olivia** (`voice-quote.ts`) | "The fixed price is X pounds for the return journey…" No handling of a price objection exists today | Quick Quote | As Quick Quote | A new spoken line and a prompt change in Fonio, with Colin's approval and no chargeable test calls |
| **Return offer after a one-way booking** | One journey | Calculator | Not a return quotation | Nothing |
| **Owner Dashboard job amounts** (`owner-dashboard-ops.ts`) | Colin only. Uses a stored split when there is one, otherwise halves the fare | Booking record | Internal only | Not changed. Noted because it halves, which is exactly what a customer must not be shown |

Existing meter logic: **none**. The words "no meter" appear in marketing copy only.

## 3. How the two journey amounts are worked out

From the calculator's own figures for each journey, never from half of the total:

1. Each journey's vehicle fare before discount is its `…OneWayBeforeAccessGbp` less its fixed costs. This already
   includes that journey's time-of-day pricing and any Estate supplement.
2. The total already quoted, less every fee that is never discounted, is what is left of the two vehicle fares
   after the discount and the whole-pound rounding. That amount is shared between the journeys in proportion to
   their vehicle fares, in whole pennies. An odd penny goes to the journey with the larger remainder, and to the
   outbound journey when they are equal.
3. Each journey then gets its own tolls, parking, airport access and (if bought) Meet & Greet back at full value.

The two amounts always add up to the amount payable, to the penny. The saving stated is the saving the
quotation already shows.

Example (fictional): £38 out and £42 back before discount, 5% return discount £4, £3 terminal access each way,
amount payable £82. Outbound £39.10, return £42.90.

**Nothing is shown** when the figures for each journey are missing (an owner-typed price, an older record), when
one is not a usable amount, or when they do not explain the quoted total to within the whole-pound rounding
(a Business Class minimum, a special price, a total Colin changed by hand). The quotation then says
"£X for both journeys".

**It fails closed** (review, 29 Dec). Every figure the split rests on has to be present: each journey's fare,
its fixed costs, its airport access charge and the discount rate. A missing one is "missing", never zero. An
older record that kept each journey's fare but not the tolls inside it would otherwise be split as if it had
none, with the tolls discounted like fare. A quotation that is not known to be a return gets no journey
amounts either. Fixed costs as large as the fare they sit in, or overstated by enough that the 5% no longer
explains the total, are refused.

Checked against the real calculator: 270 return journeys across the three airports, Saloon and Estate,
weekday and Saturday-night returns, with and without access charges and cross-border tolls. Every one adds up
to the amount the website would charge, and the saving equals the one the existing breakdown shows.

## 4. The meter estimate

**What it is.** The maximum a Class A or Class B taxi may show on its taximeter for the same journey, from the
published tariff. It is not our fare (Class C: agreed before travel), not a competitor's price and not a
promise. The fixed fare is never described as cheaper.

**Reference** (checked 29 Dec 2026; to be checked again before any activation and each January):

- The Taxis (Taximeters, Devices and Maximum Fares) Regulations (Northern Ireland) 2015, S.R. 2015/394:
  regulation 13 (maximum fare), regulation 14 (extra charges), regulation 10 (exemptions) and the Schedule.
  Part 1 of the Schedule as substituted by S.R. 2023/185 from 5 Dec 2023. legislation.gov.uk reports no
  outstanding changes. <https://www.legislation.gov.uk/nisr/2015/394/schedule/1>
- nidirect "Taxi fares": <https://www.nidirect.gov.uk/articles/taxi-fares>
- The fare card PDF named in the issue could not be opened by this session (the site refuses automated
  readers). Its first-mile and extra-mile figures are on the nidirect page and follow from the Schedule; both
  are tested.

| Rate | Applies | Initial fare | Covers | Then 20p for each |
| --- | --- | --- | --- | --- |
| 1 | Monday to Friday, 06:00 to 20:00 | £3.20 | 791.9 yards or 3 min 13 s | 189 yards or 46 s |
| 2 | Monday to Thursday, 20:00 to 06:00 | £4.00 | 800.5 yards or 3 min 14 s | 173.3 yards or 42 s |
| 3 | Friday 20:00 to Monday 06:00, and specified days | £5.00 | 810 yards or 3 min 16 s | 173.3 yards or 42 s |
| 4 | 24 Dec 14:00 to 27 Dec 06:00; 31 Dec 20:00 to 1 Jan 24:00 | £5.80 | 822.1 yards or 2 min 58 s | 97.1 yards or 21 s |

"Or part thereof" in every case. The card's "first mile" (£4.40, £5.20, £6.20, £7.80) and "each extra mile"
figures follow from these. A very short journey costs the initial fare, not the first-mile figure.

**Rules built in**

- **Which rate.** From each journey's own pickup date and time in UK local time, including clock changes. A
  period includes its first minute and excludes its last: 06:00 is the day rate, 20:00 the night rate.
- **Rate 4 only inside its published hours.** Christmas Eve before 2pm and New Year's Eve before 8pm use the
  ordinary rate for that moment.
- **Specified days** (Rate 3 from 8pm the day before to 6am the day after): St Patrick's Day, Good Friday,
  Easter Monday, May Day, the Spring Bank Holiday, 12 July and the Summer Bank Holiday.
- **Other bank holidays** (New Year's Day's own following morning; substitute days such as Monday 28 Dec 2026)
  are covered by the Schedule only as days "designated by Royal Proclamation". Whether a given substitute day
  counts is **not verified**, so the estimate covers both the ordinary rate and Rate 3 and never assumes the
  higher one.
- **A journey that reaches a change of rate** (for example 7.40pm on a Thursday) covers both rates: the lower
  scenario at the lower rate, the higher at the higher. The Regulations as read do not say which rate a
  taximeter uses when the change comes mid-journey, and this needs no assumption about it.
- **Airport collections** can start up to our 60-minute waiting allowance after the landing time, so that hour
  is included when deciding which rates the journey could fall under.
- **Lower and higher scenario.** No extra waiting, and 30 minutes of it on each journey (recorded decision; the
  issue's own example of 15 remains a setting). Stationary time and distance feed one counter, so time is not
  counted twice. What the choice does to the range, for the fictional examples:

  | Example | Fixed fare | 0 to 15 minutes | 0 to 30 minutes |
  | --- | --- | --- | --- |
  | Lisburn ⇄ Belfast International, weekday return | £82 | around £74–£82 | around £74–£90 |
  | Bangor ⇄ Belfast City, weekday out, Sunday back | £69 | around £56–£64 | around £56–£72 |
  | Newry → Belfast International, New Year's Day | £186 | around £181–£190 | around £181–£199 |
  | Bangor → Belfast City, Christmas Eve morning | £31 | around £25–£29 | around £25–£33 |

  The lower end does not move. The longer allowance raises the top of the range only, and the wording states it.
- **Charges** (review, 29 Dec). The estimate is the meter fare alone. Our own tolls and airport allowance is our
  pricing, not what a metered taxi is charged, so it is **never** added. The wording says what is left out:
  "tolls and airport charges excluded, though your fixed fare includes them", or "tolls, airport and parking
  charges excluded" when our fare has none or that is not known. The only charge that can be added is one a
  metered taxi would pass on at cost (regulation 14(2)(b)), given with a label and the published source it was
  checked against; none is supplied anywhere yet. The meter's £1 for each passenger after the fourth
  (regulation 14(2)(a)) is included and said. Meet & Greet is not part of the comparison.
- **The bank-holiday rate (Rate 3) as an illustration** (review, 29 Dec). The estimate itself always uses the rate
  that applies. The illustration puts Rate 3 on **every** journey of the quotation, so its total is on one basis,
  and names the journey it does not apply to: "It does not apply at your journey times", or "It does not apply to
  your outbound journey as booked" when the return really is at the weekend rate. It is not given when Rate 3
  already applies to everything, when any journey is in or reaches Rate 4 (a lower rate would understate that
  journey, and the line would only pad a festive quotation), when a bank holiday's treatment is unverified and
  nothing is certainly hypothetical, or across the border.
- **Limits** (review, 29 Dec). A route longer than 300 miles or 600 minutes, a delay above 120 minutes, a
  collection allowance above 180, a passenger count that is not a whole number from 1, and anything that is not
  a number are refused before any counting. The minute-by-minute check of which rates a journey could fall
  under is therefore at most 900 steps.
- **Distance** is the passenger's journey by road from the existing quote, never empty running.
- **Rounding.** Both ends are rounded *down* to whole pounds, so the estimate is never overstated.

**When no figure is given**

| Case | Why |
| --- | --- |
| No route distance, no driving time, or no date and time | Nothing reliable to work from |
| Request-only journeys | No price is shown at all until Colin approves a quotation |
| Business Class | Executive services are exempt from the meter, so there is nothing like-for-like |
| A journey that starts in the Republic of Ireland | Its taxis have their own tariff, in euro. Not estimated |
| A journey from Northern Ireland into the Republic | Neither the NI tariff's application across the border nor like-for-like tolls can be established (clarification, 29 Dec) |
| A place that cannot safely be put in Northern Ireland or the Republic | No guess is made |
| More than 8 passengers | Outside a taxi's capacity |
| A distance, time, delay, passenger count or charge that is not a usable figure | Refused, never guessed |
| A return whose road back is not given and not verified as the same road in reverse | The outbound distance is never assumed for the return. No half estimate is shown for the other journey |
| A quotation waiting for Colin's approval, or expired | Nothing is shown at all: no price, no comparison, no booking line |

The per-journey amounts and the reassurance never depend on the estimate: they are sent whether or not a
figure can be given.

**Cross-border journeys have no figure by default.** A labelled illustration exists in the code for a journey
that starts in Northern Ireland ("For illustration only: if the Northern Ireland maximum meter tariff applied to
the whole journey…", with the limit stated in the same paragraph: not confirmed to apply across the border, so
not a competing fare). It is switched off and is not in the previews; it would only be used by Colin's explicit
choice, and the recorded decision is not to use it (section 7, point 5).

**The 98-mile fixture from the issue is a regression test.** By the Schedule's increments a synthetic 98 miles
at Rate 4 is exactly £359.40 for the distance (£5.80 + 20p × 1,768), the figure given in the clarification.
Thirty minutes stationary adds 86 increments, £17.20: £376.60. Inside Northern Ireland that is shown as
"around £359–£376". The card-based approximation in the issue (£357.00) is within £3 of the statutory figure.
The example's £4 toll is its own fictional input, not a verified toll, so it is not added to any estimate: the
switched-off illustration for that journey is "around £359–£376" as well.

## 5. The value message

Order, in every channel: **reassurance, the fixed price, the estimate (when one can be supported), what the
fare covers and the benefits that apply.**

> Book with confidence. Once your booking is confirmed, your driver is arranged for your agreed pickup, day or
> night. We normally send your driver's contact details 24 hours before pickup, and your agreed fare stays fixed
> regardless of traffic.

- Inside 24 hours of pickup the middle sentence becomes "We send your driver's contact details as soon as your
  driver is assigned".
- **Two lengths.** The reply to a price objection is brief: the benefits already listed in the quotation above it
  are one sentence, not a list. A first quotation on a festive date keeps every applicable benefit.
- **The estimate follows the structure in the issue**: "For comparison, based on [distance] at [rate], an
  indicative Northern Ireland Class A/B maximum-meter fare is around £[low]–£[high] (assumes 0–30 minutes of
  extra waiting; [charges]). It is an estimate, not a quote, and actual metered fares vary."
- **A fair comparison whichever is higher** (recorded decision). The estimate is given when our fixed fare is
  above it, on a reply and on a first festive quotation alike. Nothing says or implies that the fixed fare is
  cheaper. Leaving it out is a setting a caller would have to choose.
- **The amount shown is the amount passed in**: the existing approved amount, after any offer the existing
  rules have already applied. The existing one-time 5% offer is not read, repeated or changed.
- **No booking line unless it is true.** "You can book online 24/7 with your booking link" is written only when
  the customer already holds a link that books this quotation. A quotation waiting for approval, or expired,
  produces no message at all.
- The benefits come from `shared/quote-benefits.ts`, the one source every channel already uses: terminal
  access, Dublin parking and tolls, flight monitoring and waiting only where they apply to this journey, and
  free cancellation only while the 24-hour window is open. No Wi-Fi or charging claim, no claim about every
  vehicle. No discount, no deadline and no "book now" pressure is added.
- **When it is used:** as the reply to a customer who says the price is expensive; and with the first quotation
  when a journey date is Christmas Eve, Christmas Day, New Year's Eve or New Year's Day (no extra follow-up
  message is created). It uses whatever permission the existing quotation already needs.
- **An owner-typed return price** shows "£X for both journeys". Journey amounts Colin chooses to type are shown
  only when both are real amounts that add up to the price exactly; otherwise he sees why not and the customer
  still sees only the total.

**The brief reply, for the fictional Lisburn return** (1,161 characters; the first version was 1,354):

> I understand. Book with confidence. Once your booking is confirmed, your driver is arranged for your agreed
> pickup, day or night. We normally send your driver's contact details 24 hours before pickup, and your agreed
> fare stays fixed regardless of traffic.
>
> Your fixed return fare is **£82**, including your 5% return discount (a saving of £4). Outbound £39.10; return
> £42.90.
>
> For comparison, based on 17.6 miles each way at Rate 1 out and Rate 2 back, an indicative Northern Ireland
> Class A/B maximum-meter fare is around £74–£90 for both journeys (assumes 0–30 minutes of extra waiting on each
> journey; tolls and airport charges excluded, though your fixed fare includes them). It is an estimate, not a
> quote, and actual metered fares vary.
>
> Illustration only: the weekend and bank-holiday rate (Rate 3) on both journeys would give around £80–£97. It
> does not apply at your journey times.
>
> Our agreed fare covers the whole private vehicle and the charges already in your quote, with flight
> monitoring, up to 60 minutes' waiting on your airport collection and free cancellation up to 24 hours before
> collection.
>
> You can book online 24/7 with your booking link.

Where the length goes: the reassurance is 242 characters, the price 114, the estimate 302 with its 62-character
limit sentence, the bank-holiday line 146, what the fare covers 220 and the booking line 48. Without the
bank-holiday line the reply is 1,013; with no estimate to give it is 646. Shorter than this needs one of those
parts dropped.

**Spoken (Olivia).** Written from the same facts, not cut down from the text, so a spoken figure always comes
with its rate, the waiting assumption, what is left out and its limits: "For comparison, the legal maximum
meter fare for a taxi in Northern Ireland would be around 74 to 90 pounds for both journeys. That is at the
weekday daytime rate out and the weekday night rate back. It allows for up to 30 minutes of extra waiting on
each journey and leaves out tolls and airport charges, which our fixed fare includes. It's only an estimate of
the maximum, not a quote, and real metered fares vary." The hypothetical bank-holiday line is left to the
written channels: a call carries one estimate.

## 6. Previews (fictional data)

Built by `npx tsx scripts/build-quote-clarity-preview.tsx --screenshots docs/quote-clarity-1390` from the real
components and the site's own stylesheet. The site's web fonts are not loaded in these standalone pages, so the
typeface is the computer's own. Chrome only: not checked in Safari or on a real iPhone. The rows have not been
seen inside the live quote card; that is part of connecting them.

**Inside the real quote card** (the home page, a fictional return from Belfast City Hall to Belfast
International: £50 out on a Wednesday, £55 back on a Saturday night, 5% return discount, £100 payable).

| Phone | Tablet | Desktop |
| --- | --- | --- |
| ![Phone](quote-clarity-1390/4-website-quote-card-phone-390.png) | ![Tablet](quote-clarity-1390/4-website-quote-card-tablet-820.png) | ![Desktop](quote-clarity-1390/4-website-quote-card-desktop-1440.png) |
| ![Phone](quote-clarity-1390/4-website-quote-breakdown-phone-390.png) | ![Tablet](quote-clarity-1390/4-website-quote-breakdown-tablet-820.png) | ![Desktop](quote-clarity-1390/4-website-quote-breakdown-desktop-1440.png) |

Taken from the site running locally, with the quote reply worked out by the real calculator and every outside
request refused. Chrome only, and the site's own web fonts could not be fetched in this workspace, so the
typeface is the computer's own. **Not checked in Safari or on a real iPhone.**

**Website price details on the navy design** (a mock around the real breakdown component). Everything above
"Your two journeys" is today's breakdown, unchanged.

| Phone | Tablet | Desktop |
| --- | --- | --- |
| ![Phone](quote-clarity-1390/1-return-journey-amounts-phone-390.png) | ![Tablet](quote-clarity-1390/1-return-journey-amounts-tablet-820.png) | ![Desktop](quote-clarity-1390/1-return-journey-amounts-desktop-1440.png) |

**Owner tools: what the customer will see.**

| Phone | Tablet | Desktop |
| --- | --- | --- |
| ![Phone](quote-clarity-1390/2-owner-tools-phone-390.png) | ![Tablet](quote-clarity-1390/2-owner-tools-tablet-820.png) | ![Desktop](quote-clarity-1390/2-owner-tools-desktop-1440.png) |

**The value message** (sample wording in mocks; nothing is sent).

| WhatsApp, price objection | WhatsApp, fixed fare above the estimate | WhatsApp, weekday out and weekend back |
| --- | --- | --- |
| ![1](quote-clarity-1390/3-value-message-whatsapp-price-objection-phone-390.png) | ![2](quote-clarity-1390/3-value-message-whatsapp-fixed-fare-above-the-estimate-phone-390.png) | ![3](quote-clarity-1390/3-value-message-whatsapp-weekday-out-and-weekend-back-phone-390.png) |

| WhatsApp, cross-border: no figure | WhatsApp, with the first quotation |
| --- | --- |
| ![4](quote-clarity-1390/3-value-message-whatsapp-cross-border-no-figure-phone-390.png) | ![5](quote-clarity-1390/3-value-message-whatsapp-with-the-first-quotation-phone-390.png) |

| Website quote on a festive date | Email quotation | Phone, price objection | Phone, with the first quotation |
| --- | --- | --- | --- |
| ![6](quote-clarity-1390/3-value-message-website-quote-on-a-festive-date-phone-390.png) | ![7](quote-clarity-1390/3-value-message-email-quotation-phone-390.png) | ![8](quote-clarity-1390/3-value-message-phone-price-objection-phone-390.png) | ![9](quote-clarity-1390/3-value-message-phone-with-the-first-quotation-phone-390.png) |

All nine on one page: [desktop](quote-clarity-1390/3-value-message-desktop-1440.png).

## 7. Decisions

**Recorded** from the note on the pull request (29 Dec, 16:36 UK), which reports Colin's choices made with Dot.
Applied as this draft's settings. Colin: say so if any of these is not what you chose.

1. **Show the two return prices.** Amounts to the penny (£39.10 and £42.90 for an £82 total), because that is
   what adds up.
2. **Driver details:** keep "We normally send your driver's contact details 24 hours before pickup", with the
   short-notice form inside 24 hours.
3. **A fair comparison whichever is higher:** the estimate is given when the fixed fare is above it, especially
   on a first festive quotation. Nothing claims the fixed fare is cheaper.
4. **0 to 30 minutes** of extra waiting.
5. **No unsupported cross-border figure.** The Belfast to Dublin example goes out with the reassurance and the
   fixed price only.
6. **The bank-holiday rate as a clearly labelled illustration**, beside the estimate at the rate that applies.
7. **The existing 5% offer is kept** exactly as it works today: no change to its triggers or eligibility.
8. **Concise replies.**
9. **Owner-typed totals** show the total only, unless journey amounts are separately supplied and validated.
10. **Substitute bank holidays:** no external contact; the uncertainty is handled by covering both rates.
11. **Order of work:** the website, then WhatsApp and email quoting, then Olivia.

**Still Colin's to decide**

- The look and wording of the two journey rows ("Your two journeys · after your 5% return discount"), once they
  are shown inside the real quote card.
- How short the reply should be. With everything he asked for it is about 1,160 characters (section 5). The
  bank-holiday line costs 146 of those.
- Where the reply sits beside the existing 5% offer in a WhatsApp conversation. The offer rule is untouched;
  the integrated draft will show the two together for approval.
- Go-live for each channel, separately.

## 8. What connecting each channel needs (each a separate approval)

| Step | Code | Settings, templates and deployments |
| --- | --- | --- |
| Website price details rows (**done in this draft**, section 12) | Two extra figures kept in the quote card, `ReturnJourneyAmounts` shown under the breakdown, from the exact figures the quote service returns. Open drafts #1301, #1319 and #1364 edit the same files in other places | Website build only. Still to do before go-live: the full browser suite (it runs when the pull request leaves draft), Safari's engine and a real iPhone. The rows appear once merged and published, so that is a go-live decision |
| Quick Quote, WhatsApp quotation, Olivia | A snapshot of the four figures stored on the Quick Quote when it is priced, behind settings that start off. To be coordinated with #1393 (WhatsApp assistant addresses), which works in the same handler | Worker deployment. No Meta template: replies in the customer's own conversation are free-form. The quotation's text is limited to 1,024 characters, so a festive-date comparison would go as one text bubble directly under the quotation in the same reply. Olivia needs a prompt change pasted into Fonio by Colin; no chargeable test calls |
| Price-objection reply | The assistant is given the finished wording; it never works out a figure. The existing one-time 5% offer keeps working exactly as it does | Worker deployment. Colin sees the reply and the offer together before it is switched on |
| Quotation and saved-quote emails | A section in the existing branded template | Colin's approval of the rendered email. No new sender, no new template type |
| Owner-typed journey amounts | Two optional boxes in Quick Quote and "Send a price", stored with the quote | Worker and website |

**Automatic deployment to flag:** merging any change under `shared/` starts the "Deploy Worker" workflow (its
path filter covers `shared/**`). The new modules are not imported by the Worker, so the deployed code would not
change in behaviour, but a deployment would still run. Merging also starts the usual GitHub Pages build.

## 9. Tests

All four run behind the test safety guard, with fictional customers and no outside call.

- `check-return-leg-breakdown.ts` (14 groups): equal and different journeys, tolls and access kept in full,
  odd-penny allocation, no discount, an extra owner discount, Meet & Greet on one journey, missing and
  inconsistent figures, **missing fixed-cost, access and discount figures (older records), wrong or overstated
  fixed costs, a quotation not known to be a return**, pence-preserved totals, owner-typed amounts, and 270
  journeys through the real calculator.
- `check-ni-taxi-meter.ts` (24 groups): the tariff against the Schedule, the fare card's figures, short journeys,
  waiting time without double counting, a higher rate never cheaper, every boundary of the ordinary week,
  Rate 4's hours, named and unverified special days, rate changes mid-journey, journeys after midnight, airport
  collections, both clock changes, every "no figure" case, **figures that are not usable and the limits,
  our own allowance never added and a verified charge only with its source, Rate 3 on every journey for mixed
  weekend and weekday returns, no illustration for mixed festive and ordinary returns or a Rate 4 quotation,
  the fixed fare placed like for like**, cross-border (no figure by default), mixed-date returns, rounding, the
  98-mile fixture (£359.40) and the owner's example.
- `check-quote-value-message.ts` (24 groups): order in every channel, each price wording, **older and incomplete
  records, the amount after an existing offer, charges wording, the estimate given when the fixed fare is above
  it (reply and first festive quotation), a return route that is not assumed and an asymmetric road back,
  unapproved and expired quotations, the booking line, the illustration naming the journey it does not apply
  to, the reply's length, and the spoken version always carrying rate, waiting, scope and limits**, no "cheaper"
  and no unsupported promise, request-only, Business Class, the four festive dates, cross-border quotations
  with no figure, benefits by journey, short notice, WhatsApp, email and phone forms, Northern Ireland or
  Republic, and that no live code uses the new modules.
- `check-quote-clarity-render.ts` (8 groups): the components as rendered HTML, the scenarios' own consistency,
  and that the journey rows are mounted in one place only and the estimate and value panel nowhere.
- `check-website-return-legs.ts` (10 groups; the two added on 29 Dec are described at the end of section 12): 336 airport returns and 9 address-to-address returns through the
  real calculator, the breakdown composed as the quote card composes it and rendered with the real component:
  the rows add up to the "Amount payable" on screen every time. Then every case that must show no rows: a
  one-way, a provisional price, a reply without the fixed-cost figures, figures for another fare, a Business
  Class minimum, an airport charge that is not split, the wrong discount rate, an extra line such as Meet &
  Greet. Also a promo code on a return, a fare that keeps its pence, and the exact four places in the quote
  card that pass the rows.
- `preview-website-return-legs.mjs` (a browser run; since 29 Dec part of "Homepage booking review" in Chromium
  and the Safari engine): the real home page at 390, 820 and 1440 pixels. Rows on screen, adding up to the
  amount beside them, nothing overflowing or cut off, every line at 4.5:1 contrast or better in the colour
  actually painted, and no rows on a one-way.

## 10. Gaps and risks

- Only the website rows are connected, and only in this draft: there is no staging or live verification to
  report. They were seen in the real quote card running locally (section 6), in Chrome, with the computer's
  own typeface. Not in Safari, not on a real iPhone, and the pull request's own browser suite has not run
  because it is a draft.
- The rows are on the home page return breakdown (phone and desktop), the price card and the expanded
  breakdown. They are not on the checkout breakdown, whose total can include Meet & Greet, and not on a guide
  price. The browser run covered the home page boxes; the other two places use the same component and the same
  figures and are covered by the source and component checks.
- Three open drafts edit the same quote card files (#1301, #1319, #1364). Their changes and this one do not
  touch the same lines today, but whichever merges later has to re-run the checks on the combined file.
  #1364 adds an owner-controlled guest discount to the breakdown: until the rows are taught about it, a quote
  carrying that discount will simply show no rows, because the figures will not explain the total.
- The tariff is statutory and can change. `NI_TAXI_METER_REFERENCE` records the version and the date checked.
- Not established: how the NI meter applies to a journey that leaves Northern Ireland; which rate applies when
  the tariff changes mid-journey; how substitute bank holidays are treated. Cross-border journeys therefore get
  no figure, and the other two are covered by range.
- What a metered taxi would actually be charged at an airport or a toll is not verified for any journey, so
  no such charge is in any estimate and the wording says they are excluded. Because our fare includes them, the
  estimate is the lower of the two on that point, and the fare is placed against it only after the same charges
  are taken out of ours.
- A wrong fixed-cost figure that changes the expected total by less than the whole-pound rounding (under 50p,
  which is a fee error of under £10) cannot be told from rounding. The two amounts still add up to the amount
  quoted exactly; the split between them could then be out by pennies. The calculator's own figures do not have
  this problem, and records without them are refused.
- The reply is brief only as far as its required parts allow: about 1,160 characters with everything.
- The estimate uses the quote's road distance and normal driving time, not a taximeter's own measurement.
- The preview pictures use fictional fares chosen to show each case. Where a real fixed fare sits against the
  estimate depends on the journey, the date and the current dashboard pricing. With the estimate now given
  whichever is higher, customers on shorter weekday journeys will often see an estimate below the fixed fare.
- On main, `workers/addresses/shared/quote-confidence-inclusions.ts` differs from `shared/`. Not caused by this
  work and not touched here; the Worker build syncs the folder itself.

## 11. Independent review (Dot, 29 Dec) and what changed

| Finding | Checked against the first commit | Change |
| --- | --- | --- |
| A supportable estimate must not be suppressed because the fixed fare is higher | Confirmed: left out by default | Given whichever is higher, on replies and first festive quotations. Leaving it out is an explicit setting. Tested for both triggers |
| No unsupported cross-border figure | Already the default | Unchanged. The example's fictional £4 toll is no longer added to the switched-off illustration |
| Mixed returns: the Rate 3 total added Rate 3 on one journey to the other journey's real tariff and called it Rate 3 | Confirmed, in `buildNiMeterComparison` | Rate 3 is worked out for every journey on the same basis and the illustration is the sum of those, or nothing. It names the journey it does not apply to. Tested: weekday and weekend, festive and ordinary, Rate 4 only, unverified bank holiday |
| No hypothetical bank-holiday line on a Rate 4 quotation | It could not appear on a single Rate 4 journey, but could on a mixed one | Never when any journey is in or reaches Rate 4 |
| Fees must be like for like and verified, not the owner's allowance | Confirmed: our fixed and access components were added to both sides and described as "the same" | Never added. Stated as excluded. Only a charge with a label and a published source can be added; none is supplied yet |
| The return distance defaulted to the outbound one | Confirmed, in `buildQuoteClarity` | Not assumed. The return needs its own route or an explicit flag that it is the verified reverse; otherwise no estimate |
| Missing fixed-fee split read as zero in old quotes | Confirmed | Fails closed: missing is missing. Same for access charges, the discount rate and a quotation not known to be a return |
| Cap route duration and delay before the minute scan; reject invalid values | Confirmed: no upper limit, and a non-number delay broke the result | Limits and validation before any counting; refusals are immediate. Tested with 1e12 minutes, NaN, infinity, negatives and text |
| The spoken version dropped the waiting and charges assumptions and the tariff | Confirmed: it kept only the first sentence with its brackets removed | Written from the facts; always carries rate, waiting, scope and limits, or no number |
| No booking link or guarantee for unapproved or expired quotes | Confirmed: the booking line was always written | Written only when the customer holds a link that books it. Unapproved and expired quotations produce nothing |
| The reply was 1,354 characters and repeated the benefits | Confirmed | Brief form: 1,161 characters with everything, 1,013 without the illustration, 646 with no estimate. Benefits are one sentence. The owner's requirement that reassurance comes before the comparison is kept |
| The existing 5% offer must work as it does; show the approved amount after any offer | Nothing here reads or changes it | Documented and tested: the amount passed in is the amount shown |
| 0 to 30 minutes | Was 0 to 15, from the issue's own example | 30, with 15 still available as a setting. Section 4 shows both |
| Total only for owner-typed totals | Already so | Unchanged |

## 12. The website quote card (integrated draft, 29 Dec evening)

Colin's go-ahead for this step is recorded in Dot's notes on the pull request (16:36 and 17:42 UK). It is a
draft only: nothing is merged or published.

**What a customer would see.** On a return quote, under "Amount payable":

> **Your two journeys** · after your 5% return discount
> Outbound £47.62
> Return £52.38
> Together £100, the amount payable.

**Where the figures come from.** The quote service's reply already holds, for each journey, its fare before
airport access and the fixed costs inside it. The quote card kept the two fares and dropped the two fixed-cost
figures; it now keeps all four. `src/lib/website-return-legs.ts` hands them, with the breakdown already on
screen, to the same `shared/return-leg-breakdown.ts` as everything else. No price is worked out in the page:
the total, the discount and every existing row are exactly as before, and the checkout does not read the rows.

**It shows nothing unless it is right.** No rows when the quote is a one-way; when only a provisional price is
on screen and the quote service has not replied; when any of the four figures is missing; when the figures do
not explain the amount payable to within its whole-pound rounding (a Business Class minimum, a special price,
figures for another vehicle); or when the total beside them is not the one they add up to (an extra line such
as Meet & Greet). The breakdown is then exactly today's breakdown.

**Changes to existing files** (48 added lines, none removed)

| File | Change |
| --- | --- |
| `src/lib/quick-quote-api.ts` | The reply's `outboundFixedGbp` and `returnFixedGbp` are kept instead of dropped |
| `src/lib/quote-display-fare.ts` | Two optional fields on the stored fare parts |
| `src/components/QuoteCard.tsx` | The two figures stored with the fare in both places a reply is stored; one memo that works the rows out; the rows passed to the breakdown in four places |
| `src/components/QuoteFareTrust.tsx` | An optional `returnJourneyLegs` on `PromotionalPriceBreakdown`, shown only when the two amounts equal the Amount payable on screen |

**One thing found by looking at it.** On the desktop home page the note "after your 5% return discount" came
out pale grey on the white breakdown box: the site recolours `p`, `dt` and `dd` on its light quote surfaces,
and the note was a `span`. It is a `p` now, the browser run measures contrast on every line, and a component
check holds the markup.


### Release checks on the website rows (29 Dec, 18:40 onwards)

The pull request was frozen at the website rows on 29 Dec: the meter comparison in messages, the out-of-area
wording, WhatsApp, email and Olivia continue in a separate dependent draft. The commit after `681ccfe` adds
tests only. No file under `src/`, `shared/` or `workers/` differs from `681ccfe`.

**The cases asked for before release** are now in `scripts/check-website-return-legs.ts`, beside the 345:
4,608 more returns through the real calculator and the breakdown as the quote card builds it.

| Varied | Values |
| --- | --- |
| Distance | 1.5, 6, 18, 98 and 160 miles to or from an airport; 5, 54.4 and 150 miles address to address |
| Dates | A weekday; Sunday early and late; New Year's Eve with New Year's Day at 01:30; New Year's Eve with 2 January; Christmas Eve with 27 December; St Patrick's Day |
| Drive-to-pickup charge | £0, £14, £31 (the quote service adds it to each journey for pickups away from Belfast) |
| Vehicle | Saloon, Estate, Business Class, 7-seater |
| Airport charges and tolls | The same both ways and on one journey only; tolls 0/0 and 4/14 |

- Whenever rows are shown they add up to the Amount payable to the penny, each is that journey's own fare less
  its share of the discount plus its own fees (never more than 51p from it, the whole-pound rounding of the
  total), fees stay on their own journey, and the saving is the one the breakdown prints.
- 305 of the 4,608 are without rows, every one a Business Class return at its minimum fare. Saloon, Estate and
  7-seater returns always reconcile in this sweep (on the website the 7-seater is request-only, so it has no
  breakdown and no rows).
- **Smart Journey:** the card asks for a Smart Journey fare on a one-way quote only, so the two never meet; a
  saving line on a breakdown would in any case change its total and withhold the rows.
- **Personal quotes, request-only and enquiry journeys, a price awaiting confirmation, a test charge:** the card
  builds no website breakdown for them, so there is nothing for rows to hang from.
- A one-off run of the same assertions over 29,304 returns (more distances, dates, airport-charge patterns and the
  Derry corridor fare) found the same: 27,179 with rows, all correct; 2,125 without, all Business Class at its
  minimum.

**Safari engine.** The Safari-engine runs that existed did not display the rows: their mock quote reply has no
per-journey figures, so the rows were correctly withheld. `scripts/preview-website-return-legs.mjs` now runs in
"Homepage booking review" in Chromium and in the Safari engine (WebKit) at 390, 820 and 1440 pixels, and its
pictures are kept with that run's artifacts. Its contrast test reads the colour the browser paints
(`-webkit-text-fill-color` when one is set) over the backgrounds actually behind each line, through a canvas so
every colour notation compares alike. Safari on a real iPhone has not been tested.

**What merging sets off.** A website publish (every push to main) and a deploy of the production Worker, because
files are added under `shared/` and `workers/addresses/shared/`. The Worker imports none of them, so its code is
unchanged. Merging needs Colin's explicit approval.
