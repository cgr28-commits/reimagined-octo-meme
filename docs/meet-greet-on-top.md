# Meet & Greet is charged on top of the standard quoted fare

Owner instruction, 25 Dec 2026:

> The £15 upgrade should be additional to the standard quoted fare at all three airports. Existing
> airport access, parking and toll charges must remain applicable. The Meet & Greet price must remain
> dashboard-configurable.

## What it replaced

PR #1247 (19 Dec 2026) recorded the rule at the time as "Meet & Greet replaces terminal access and is
never charged on top of it". With the owner switch **Always include Belfast airport access charges**
on (the live setting), the standard fare carries the Terminal Access charge, and choosing Meet & Greet
removed it. The button read "+£15" and the amount to pay rose by £10 at Belfast International and £11
at Belfast City. Dublin was already charged the new way.

## The rule now

| | Standard fare | With Meet & Greet |
|---|---|---|
| Switch on (the live setting) | vehicle fare + Terminal Access for every Belfast visit | the same + the dashboard Meet & Greet price for that pickup |
| Switch off | vehicle fare; Terminal Access only if the customer chooses it | unchanged: the dashboard Meet & Greet price over the free pickup |
| Dublin | vehicle fare + airport charges | unchanged: the same + the dashboard Meet & Greet price |
| Business Class | Meet & Greet and terminal access are part of its fare | unchanged |

- The emailed Meet & Greet offer is the dashboard price while the switch is on. With the switch off
  the 19 Dec credit for Terminal Access the customer chose and paid for is unchanged. An offer already
  emailed keeps the amount it was sent with.
- A booking is stored with both amounts on the visit (`expressFeeGbp` and `meetGreetFeeGbp`).
  Confirmation emails, the owner alert and the dashboard show a line for each. Bookings made before
  the change have no terminal charge on a Meet & Greet visit and read as before.

## Two rules, one calculator

`quoteAirportAccessCharges` in `shared/meet-greet.ts` works every airport access amount out, for the
website, the Worker's payment handler, saved quotes and the owner's quote tools. It knows two rules
for a paid Meet & Greet pickup while the switch is on:

| Rule | A Meet & Greet pickup costs |
|---|---|
| `"on-top"` (25 Dec 2026) | the standard fare plus the dashboard Meet & Greet price |
| `"replaces-terminal-access"` (19 Dec 2026) | the standard fare, less that pickup's Terminal Access charge, plus the dashboard Meet & Greet price |

Both prices are read from the owner dashboard settings; no amount is written into either rule.

`MEET_GREET_PRICING_RULE` is the rule a price follows when none is named: what the website shows, and
what saved quotes and the owner's quote tools work out. It is `"on-top"`.

## Why it went live in two steps

The website totals the fare in the customer's browser, and the Worker works the amount out again
before taking payment and refuses a request whose amount differs. The website and the Worker are
published by two separate jobs that finish in either order, and a customer can have a page open
across a release. If the rule had simply changed in both at once, a Meet & Greet payment at a Belfast
airport would have been refused whenever the page and the Worker were on different sides of the
change.

So the paying page says which rule its total follows. A page that totals "on-top" sends
`meetGreetPricing: "on-top-of-terminal-access-v1"` (`MEET_GREET_PRICING_ON_TOP`) with its payment
request; a page that sends nothing totalled the earlier way. The website sets the marker from
`MEET_GREET_PRICING_RULE` and names no rule of its own, so its total and its marker cannot disagree.
The payment handler (`workers/addresses/src/index.ts`) names the rule from that marker every time and
works the amount out by it. The marker selects a rule, never an amount: each page can only be charged
the amount its own rule gives, and a request for the other rule's amount is refused as any wrong
amount is.

- **Step 1:** the Worker learned both rules. No price changed.
- **Step 2:** `MEET_GREET_PRICING_RULE` became `"on-top"`. From that one line the website totals
  Meet & Greet on top and sends the marker, and saved quotes and the owner's quote tools follow. The
  checkout shows the airport access charge and Meet & Greet on their own lines, and the emailed offer
  is the dashboard price.

Because the Worker from step 1 accepts both, step 2 can go live, and be put back, in either order
without a payment being refused. A page that was open before step 2 is charged the price it showed.

Once step 2 has been live long enough for open pages to have gone, the earlier rule can be removed
from `shared/meet-greet.ts` and the payment handler.

## Not decided

With the switch off, Meet & Greet still takes the place of a Terminal Access charge the customer had
chosen. That is not the live setting and was left as it is. If the switch is ever turned off again,
Colin should say whether the Terminal Access charge should apply to a Meet & Greet pickup there too.

## Checks

- `scripts/check-meet-greet-on-top.ts`: both rules against dashboard prices that are not the built-in
  ones, the rule for new prices, 56 quote → payment → booking → email cases through the real handlers
  (a page of each kind is charged what it shows and refused the other amount), stored-booking lines,
  the emailed offer, the wiring and the wording.
- `scripts/check-booking-meet-greet-browser.mjs`: in a browser, with the switch on and dashboard
  prices that are not the built-in ones, Yes adds the whole Meet & Greet price to the standard fare,
  the access charge keeps its own line, and the payment request carries the marker.
- `scripts/check-terminal-access-always-included.ts`: its Meet & Greet assertions hold the 25 Dec
  rule.
