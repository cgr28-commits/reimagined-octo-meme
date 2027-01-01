# Architecture

## Where it should live

**Approved 15 December 2026: its own small Cloudflare Worker, not the public website.** The sign-in cookie stays out of reach of page scripts, the website's advertising scripts never share an address with passenger details, and the Worker can send the no-index, no-store and security headers that GitHub Pages cannot.

```
Glasses ── HttpOnly cookie ──> matni-glasses-staging ── private link ──> matni-glasses-reader-staging ──> booking store
                               app, pairing, settings,                   no public address                 (staging copy,
                               who sees what                             read only, strips contact         invented bookings)
                               holds no bookings or keys                 details
```

- **Two Workers, so a fault in the public one cannot reach the booking store.** The reader has no web address.
- **The reader cannot write.** It wraps the store so any save or delete throws, and it reuses the booking system's own read functions. The booking Worker was not changed.
- **The owner key is not used.** The existing owner list would have needed it, and can also change bookings.
- **Nothing links to it.** No sitemap or `robots.txt` entry on the website.

## How refreshing avoids reading every booking

The glasses read a prepared summary held in memory. The store is read only when that summary is too old:

| | Covers | Read at most | Reads each time (staging) |
| --- | --- | --- | --- |
| Journeys | Today and tomorrow | Every 2 minutes, and only while glasses are asking | About 17 |
| Money | This month and tomorrow, plus unpaid requests for the next 60 days | Every 30 minutes | About 99 |

Any number of glasses share one read. With nobody wearing them, nothing is read. If a read fails, the last summary is shown with its real time, and the glasses say it is out of date.

A change made in the dashboard therefore reaches the glasses within about 3 minutes. Faster would need the booking Worker to signal a change, which means changing live code.

## Decisions

| Topic | Decision | Why |
| --- | --- | --- |
| Who sees what | The server leaves out what a person may not see (`src/core/snapshot.ts`). Drivers go through the driver portal's own whitelist first. | Hiding on screen is not security |
| Numbers | Uses the dashboard's functions from `shared/` for journeys, fares, completion days and amounts owed. Tests compare totals with `buildOwnerOperationalMetrics`. | One set of figures |
| Failed loads | Reported as failed, never £0.00 | Existing owner rule |
| Revenue | "Revenue from completed journeys, before costs" | Never described as profit |
| Pairing | Glasses show an 8-character code for 5 minutes. The owner enters it in the dashboard. A separate long secret stays on the device. | No key in an address, nothing to type |
| Sessions | 30 days at most, ended after 72 hours unused. Only hashes stored. Checked on every request. | Lost glasses |
| Session storage | Durable Object, **not KV** | KV can take up to a minute to show a removal everywhere |
| On the glasses | Nothing saved. Details hide after a minute without input, and whenever the app is hidden. | Lost glasses, people nearby |
| Status changes | `WRITE_ACTIONS_RELEASED = false` on the server. The owner's Read only switch cannot override it. | Stage 6 needs approval |
| Accidental pinches | A step opens a second page with "No, not yet" selected. A held or doubled pinch counts once. A retry reuses its key. | No duplicate messages |

## Found while building

- **Why not the dashboard's list.** One full list can need close to 1,000 reads (PR #1196). At one refresh a minute for 16 hours, even 300 reads a time would be about 8.6 million a month, on top of today's use.
- **Airport times.** The booking system stores one time for an airport collection: the flight's booked arrival. The glasses say "booked arrival" and no longer show a separate collection time.
- **Unpaid requests.** The dashboard finds them by reading every request ever stored. The glasses use the daily lists instead, so a request missing from its day's list would not be counted.
- **Year totals are slow.** `buildOwnerOperationalMetrics` took about half a second here for 17 invented bookings because it walks every day of the year. The glasses add up the same completed journeys directly: about 2 ms, same totals. The dashboard itself was not touched.
- **"On the way".** On the phone this step can also share live location. Glasses cannot share location once the app closes, so if live tracking is used, that step should stay on the phone.
- **Arrived and Completed.** Any location evidence captured by the phone with these steps would be missing when pressed on the glasses. Decide this before Stage 6.
- **Wi-Fi invitation.** It already follows "Customer collected" automatically for the eligible driver. The glasses show that, and do not add a second button that could send it twice.

## Overlapping work

| PR | Effect here |
| --- | --- |
| #1195 Unsuccessful pickup | Changes `shared/tracking.ts`, `shared/owner-dashboard-ops.ts` and the driver portal. Merge it before Stage 4, then rerun these tests. |
| #1196 Booking lookup | Stage 4 should build on whichever version is approved. |
| #1198, #1200, #1201 | Same booking and refund records. No file in common. |
| #1169 Flighty calendar | Separate. The glasses show the flight number only. |

## Stages

| Stage | State |
| --- | --- |
| 4 Read-only connection | **Built on staging with invented bookings.** Before real bookings: owner approval, a production reader linked to the live store, and the Glasses section added to the Owner Dashboard, switched off. That section waits for #1195, which changes the same dashboard files. On staging a test page stands in for it. |
| 5 Alerts and Smart Journey | Needs approval. Alerts are sent today and not kept, so a short list of recent ones must be stored. On staging only "No driver assigned" is live. |
| 6 Driver steps | Needs approval, driver by driver. There is no code path to change a booking today. |
| 7 Real glasses | Needs a pair and the checklist in the test report |

## Running cost

Read from the Cloudflare dashboard on 15 December 2026. **Both accounts are already on the $5 a month Workers plan, and usage charges this month are $0.00. The glasses need no new subscription.**

| Live account, December so far | Used | Included a month | Added by one pair, estimated |
| --- | --- | --- | --- |
| Requests | 99,540 | 10 million | 29,000 |
| Processing time | 1.6 million ms | 30 million ms | Under 0.3 million ms |
| Shared-memory requests (Durable Objects) | 25,400 | 1 million | 29,000 |
| Store reads | 3.2 million | 10 million | About 0.4 to 1.4 million |

The estimate is one refresh a minute for 16 hours a day, every day: 480 journey reads and 32 money reads a day. The lower store-read figure uses today's staging sizes; the higher one allows for 60 reads per journey refresh and 500 per money refresh. Extra pairs add requests, not store reads.

**Projected extra cost: $0 a month for one to five pairs.** Store reads are the figure to watch: at today's rate the live account will use about 6.4 million of its 10 million this month. If it ever went over, Cloudflare charges $0.50 per extra million.

The glasses are a one-off purchase from £749 a pair.
