# Watch-only quote monitoring

A sample of what Smart Journey would have said about website prices. It changes no price, booking or answer.
Code: `workers/addresses/src/quote-monitoring.ts`. Tests: `scripts/check-quote-monitoring.ts`.

## What it is, and what it isn't
One record for each journey a visitor prices with the public calculator: same pickup, drop-off, date, time, and one-way or
return with its return time. **Only the outward leg and the first vehicle priced are evaluated.** Repeats within 10 minutes
(the quote form asks again for each vehicle and passenger count) are skipped.

**It doesn't prove that every price was recorded, or that return legs and other vehicles are protected.** Don't use it on its own to
decide that enforcement is safe. The reservation checks are separate.

**Not recorded:** a signed-in owner's prices, and prices the Worker works out for itself (owner tools, saved quotes, phone
and WhatsApp, the Smart Quote comparison, the Social Media Centre). The server decides this. No field or header can switch
recording off for a visitor. A test made with the public form is recorded like a customer, so note its time privately.

**Kept for 14 days:** postcode districts or airport codes, trip date and time, price, and the decision. No street, full postcode,
booking reference or customer. The old list (`smart-ops:shadow-log`) is still shown. It holds up to 40 entries from before
16 December with full place names, and is never rewritten, cleared or added to.

## How a failure shows
| State | Meaning |
|---|---|
| `ok` | Records are being made. `complete` says whether anything is missing, unchecked or left out by a limit |
| `no_activity` | No price since watching began, so nothing is proved |
| `unconfirmed` | The website showed a price and no record has followed |
| `gap` | Records are missing. The owner is alerted once a day while it lasts |
| `unknown` | It couldn't be read. Bookings are still checked |
| `off` | Switched off |

The daily email says "all normal" only for `ok` and `complete`, or `off`.

- **Markers** find partial losses. One is written before the work and removed after it. Any left after 10 minutes has its own
  record looked up by key, at most 50 an hour. Only a record that really isn't there is "missing"; the rest are "not checked".
- **The website's "price shown" message** finds a total loss. It is a separate request that the enquiry never waits for.

**What it can miss.** The message is sent by the browser, so it isn't proof that a price was shown, and a reopened quote sends it too.
If all background work is lost, a price shown within 12 minutes after a good record stays hidden until the next price. So does a total
loss that ends before the next hourly check.

## Limits and cost
300 records a day for the whole account, and 60 an hour for each running copy of the Worker. Storage lists lag by up to a minute, so
a sudden burst can pass the daily figure slightly. After that a copy stops until midnight UTC and the totals say "at least".

One record: about 19 reads plus one for each nearby booking, 2 writes, 1 delete, 2 lists.

Live account, checked 17 December 2026: **Workers Paid, $5 a month.** Usage charges last billing month: $0.00.

| Per month | Included | Used last billing month | Most this can add, at 300 a day |
|---|---|---|---|
| Reads | 10 million | 3.85 million (39%) | about 0.25 million |
| Writes | 1 million | 30,000 (3%) | about 30,000 |
| Deletes | 1 million | 74 | about 9,000 |
| Lists | 1 million | 71,000 (7%) | about 20,000 |

Reads have been rising: the last 7 days would make about 7 million a month, and the last 24 hours, with releases and testing, about 10.8
million. If the allowance were already used up, this would add at most about $0.45 a month
([prices](https://developers.cloudflare.com/kv/platform/pricing/)). The code it replaces starts the same reads for every price with no
limit, so reads may well fall. Storage is under 5 MB of the 1 GB included. The account already has a $10 budget alert.

## Stopping it
Set `QUOTE_MONITORING_ENABLED = "0"` in `workers/addresses/wrangler.toml` and deploy (about 5 minutes). Recording, its storage use and
its alerts stop. Prices, bookings, reservations and the hourly booking checks carry on the same. Records expire by themselves.

After release, compare the KV figures in Cloudflare with this table after one day and after a week.
