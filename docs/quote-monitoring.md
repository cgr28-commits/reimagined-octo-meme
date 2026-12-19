# Watch-only quote monitoring

A sample of what Smart Journey would have said about website prices. It changes no price, booking or answer.
Code: `workers/addresses/src/quote-monitoring.ts`. Tests: `scripts/check-quote-monitoring.ts`.

## What it is, and what it isn't
One record for each journey a visitor prices with the public calculator: same pickup, drop-off, date, time, and one-way or
return with its return time. **Only the outward leg and the first vehicle priced are evaluated.** The quote form asks again for each
vehicle and passenger count, often from several running copies of the Worker at once. They all make the same code for the journey,
so it has one record in each ten minutes of the clock. The code is an HMAC-SHA-256 of the full journey under a key derived from the
Worker's own signing secret, cut to 128 bits: two different journeys can't share a record in practice, even with no postcode, and
without the key the code can't be worked back to an address or tested against a guess. No address is stored. If the secret were
ever missing, nothing is combined: every price is its own sample, and the totals say repeats are counted separately.
**Count records as samples of journeys priced**, not customers and not every journey.

**It doesn't prove that every price was recorded, or that return legs and other vehicles are protected.** Don't use it on its own to
decide that enforcement is safe. The reservation checks are separate.

**Not recorded:** a signed-in owner's prices, and prices the Worker works out for itself (owner tools, saved quotes, phone
and WhatsApp, the Smart Quote comparison, the Social Media Centre). The server decides this. No field or header can switch
recording off for a visitor. A test made with the public form is recorded like a customer, so note its time privately.

**Smart Return** is compared only on a like-for-like fare: a one-way Saloon price whose own breakdown (journey fare plus airport
costs) adds up, with no toll allowance, special price, or festive, special-date or event rate in it (Smart Journey
discounts never apply to those). Ordinary evening, night and weekend rates are compared. Its figures are then whole prices, comparable with the price shown.
A return (whose price covers the whole trip), an Estate (whose supplement Smart Return adds itself) and anything else say
"Smart Return not evaluated", with no money. **None of this is evidence for approving a discount.**

**Kept for 14 days:** postcode districts or airport codes, trip date and time, vehicle, price and what it covers, and the decision. No street, full postcode,
booking reference or customer. The old list (`smart-ops:shadow-log`) is still shown. It holds up to 40 entries from before
16 December with full place names, and is never rewritten, cleared or added to.

## How a failure shows
| State | Meaning |
|---|---|
| `ok` | Recording is working. It doesn't mean every journey was sampled. `nothingMissing` says whether a started sample is missing, unchecked or left out by a limit |
| `no_activity` | No price since the watch began, so nothing is proved |
| `unconfirmed` | The website showed a price and no record has followed |
| `gap` | Records are missing. The owner is alerted once a day while it lasts |
| `unknown` | It couldn't be read. Bookings are still checked |
| `off` | Switched off |

The daily email says "all normal" only for `ok` with nothing missing, or `off`, and its quote line always ends "Samples only: this does
not show that every journey was covered."

**When the watch starts.** At the first thing seen after switching on (a record, an unfinished marker or a "price shown" message),
or at the first hourly check if nothing came before it. Prices in the first hour count. A marker carries its own time, so one in the
middle of a ten-minute window isn't missed. Switching off closes the watch at the next hourly check. Switching on again starts a new
watch: nothing from before is counted or alerted on again.

- **Markers** find partial losses. One is written before the work and removed after it. Any left after 20 minutes has its own
  record looked up by key, at most 50 an hour. Only a record that really isn't there is "missing"; the rest are "not checked".
- **The website's "price shown" message** finds a total loss. It is a separate request that the enquiry never waits for.

**What it can miss.** The message is sent by the browser, so it isn't proof that a price was shown, and a reopened quote sends it too.
If all background work is lost, a price shown within 12 minutes after a good record stays hidden until the next price. So does a total
loss that ends before the next hourly check.

## Limits and cost
300 trips a day for the whole account, and 60 an hour for each running copy of the Worker. Storage lists lag by up to a minute, so
a sudden burst can pass the daily figure slightly. After that a copy stops until midnight UTC and the totals say "at least".

One evaluation: about 19 reads plus one for each nearby booking, 2 writes, 1 delete, 2 lists. Copies of the Worker asked at the same moment
each do that work, so one use of the quote form can cost about 8 evaluations. Once the record can be seen, usually within a minute, a
repeat costs 1 write, 1 delete and 2 lists.

The account is on Cloudflare's paid Workers plan, checked 17 December 2026. Its usage is inside every monthly allowance, with no usage
charges last billing month. The owner has the exact figures privately.

| Per month | Included in the plan | 300 trips a day, one evaluation each | 300 trips a day, eight each |
|---|---|---|---|
| Reads | 10 million | about 0.2 million | about 1.6 million |
| Writes | 1 million | about 18,000 | about 144,000 |
| Deletes | 1 million | about 9,000 | about 72,000 |
| Lists | 1 million | about 18,000 | about 144,000 |

Reads are the only allowance with a realistic chance of being reached, because of everything else the site does. If every allowance were
already used up, the last column would cost about $2.60 a month ([prices](https://developers.cloudflare.com/kv/platform/pricing/)). The code
it replaces starts the same reads for every price with no limit. **None of this is a hard spending cap**: a bot asking for new trips through many copies at once could pass 300 before the lists catch up,
though each copy still stops at 60 an hour. The calculator itself has the same exposure today. Storage is a few MB of the 1 GB included. The account has a budget alert.

## Stopping it
Set `QUOTE_MONITORING_ENABLED = "0"` in `workers/addresses/wrangler.toml` and deploy (about 5 minutes). Recording and its alerts stop.
What still touches storage: the hourly check reads one small note (and writes it once, to close the watch), and the owner's dashboard
still reads the records he opens until they expire, 14 days later. Prices, bookings, reservations, enforcement, customer offers,
Smart Quote and the drive-charge counter carry on exactly the same.

**Day one after release:** check the KV reads, writes, deletes and lists in Cloudflare, and this feature's health in the daily email.
If usage is well above the table, or health is anything but `ok` or `no_activity`, switch it off as above. Compare again after a week.
