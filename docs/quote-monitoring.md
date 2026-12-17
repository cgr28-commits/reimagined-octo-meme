# Watch-only quote monitoring

Records what Smart Journey would have said about prices customers were shown. It changes no price, booking or answer.
Code: `workers/addresses/src/quote-monitoring.ts`. Tests: `scripts/check-quote-monitoring.ts`.

## What is recorded
One record for each trip a visitor prices with the public calculator. A trip is the same pickup, drop-off, date and time. The
quote form asks again for each vehicle and passenger count; repeats within 10 minutes are skipped, so the record holds
the first vehicle asked for.

**Not recorded:** a signed-in owner's prices, and prices the Worker works out for itself (owner tools, saved quotes, phone
and WhatsApp, the Smart Quote comparison). The server decides this. No field or header can switch recording off for a visitor.

**A test made with the public form is recorded like a customer.** Keep its time privately and allow for it when reading the
figures. A test that must leave nothing should be sent with the owner's sign-in.

**Kept for 14 days:** postcode districts or airport codes, trip date and time, price, and the decision. No street, full postcode,
booking reference or customer.
The old list (`smart-ops:shadow-log`) is still read. It holds up to 40 older entries with full place names, and is never
rewritten, cleared or added to.

## How a failure shows
| State | Meaning |
|---|---|
| `ok` | Public prices are being recorded |
| `no_activity` | No price has been shown since watching began, so nothing is proved |
| `unconfirmed` | A price was shown and no record has followed |
| `gap` | Prices were shown and not recorded. The owner is alerted once a day while it lasts |
| `unknown` | It couldn't be read. Bookings are still checked, and the daily email doesn't say "all normal" |

Two signs feed it:
- **A marker** written before the work and removed after it. One left for 10 minutes is a lost record. This finds partial losses.
- **The website's "price shown" message**, a separate request. It still arrives if all background work is being lost. It is the
  weaker sign: reopening a saved quote sends it too, so it alerts only after a day without any public record.

**What it can't see:** a total loss lasting under an hour or so that ends by itself, and a visitor whose browser blocks the message while
background work is also failing. Once a copy of the Worker reaches its hourly limit, the totals say "at least".

## Cost
Measured for one recorded trip: about 19 reads plus one for each booking within three days, 2 writes, 1 delete. The "price
shown" message adds at most one write every 5 minutes for each running copy of the Worker. The hourly check makes 3 list calls.

| | Reads | Writes | Deletes |
|---|---|---|---|
| 100 trips a day (assumed) | about 3,000 | 200 to 500 | 100 |
| A bot, for each running copy of the Worker, all day | about 43,000 | about 3,200 | 1,440 |
| Included, Workers Paid, [per month](https://developers.cloudflare.com/kv/platform/pricing/) | 10 million | 1 million | 1 million |
| Included, Workers Free, per day | 100,000 | 1,000 | 1,000 |

On the paid plan ordinary use stays inside what is included, and a bot would cost about $0.05 a day for each copy of the Worker at most.
**On the free plan a busy day could use up the daily writes that bookings also need, so check the plan before release.**
Today's code starts the same reads for every price with no limit, about eight times for one trip.
Storage is under 1 MB.
