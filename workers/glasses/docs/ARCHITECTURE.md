# Architecture

## Where it should live

**Recommended for Stage 4: its own small Cloudflare Worker that serves both the app at `/glasses/` and its API.** Not GitHub Pages, and not the public website's address, because:

- the sign-in cookie can then be HttpOnly and same-site, out of reach of any page script;
- the website's advertising and analytics scripts never share an address with passenger details;
- GitHub Pages cannot send the no-index, no-store and security headers this needs (see `public/_headers`);
- the live booking Worker is not redeployed to change the glasses.

No link, sitemap entry or `robots.txt` line points to it. A `robots.txt` line would advertise the address and would also stop search engines seeing the no-index instruction.

```
Glasses ── HttpOnly cookie ──> Glasses Worker ── private service call ──> existing booking Worker
                                │  pairing, sessions, settings             │  bookings, jobs, money
                                └─ picks fields per person                 └─ existing rules and messages
```

## Decisions

| Topic | Decision | Why |
| --- | --- | --- |
| Who sees what | The server leaves out what a person may not see (`src/core/snapshot.ts`). Drivers go through the driver portal's own whitelist first. | Hiding on screen is not security |
| Numbers | Uses the dashboard's functions from `shared/` for journeys, fares, completion days and amounts owed. Tests compare totals with `buildOwnerOperationalMetrics`. | One set of figures |
| Failed loads | Reported as failed, never £0.00 | Existing owner rule |
| Revenue | "Revenue from completed journeys, before costs" | Never described as profit |
| Pairing | Glasses show an 8-character code for 5 minutes. The owner enters it in the dashboard. A separate long secret stays on the device. | No key in an address, nothing to type |
| Sessions | 30 days at most, ended after 72 hours unused. Only hashes stored. Checked on every request. | Lost glasses |
| Session storage | Durable Object or D1, **not KV** | KV can take up to a minute to show a removal everywhere |
| On the glasses | Nothing saved. Details hide after a minute without input, and whenever the app is hidden. | Lost glasses, people nearby |
| Status changes | `WRITE_ACTIONS_RELEASED = false` on the server. The owner's Read only switch cannot override it. | Stage 6 needs approval |
| Accidental pinches | A step opens a second page with "No, not yet" selected. A held or doubled pinch counts once. A retry reuses its key. | No duplicate messages |

## Found while building

- **Refresh cost.** A glasses refresh must not rebuild the dashboard's booking list. PR #1196 documents that list reaching Cloudflare's per-request limit. Stage 4 should keep one prepared summary, rebuilt when a booking changes, and read that.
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

## Stages still to approve

| Stage | What I would need from the owner |
| --- | --- |
| 4 Read-only connection | Approval to build on the isolated staging account with invented bookings, then separate approval for real ones. The Glasses settings section goes in the dashboard here, switched off. |
| 5 Alerts and Smart Journey | Which alerts matter. A short list of recent alerts has to be stored, because today they are sent and not kept. Smart Journey stays display only. |
| 6 Driver steps | Approval to unlock changes, driver by driver |
| 7 Real glasses | A pair to test, Developer Mode, and the checklist in the test report |

## Running cost

**No new subscription in this design.** At one update a minute for 16 hours, one pair makes about 960 requests a day. Cloudflare's free plan allows 100,000 a day for the whole account and does not charge for the app's own files. The free plan also limits each request to 10 ms of processing, another reason to keep a prepared summary. Your current plan and daily use were not checked, so confirm the headroom in Stage 4. WhatsApp owner alerts, if ever chosen, could carry Meta message charges. The glasses are a one-off purchase from £749 a pair.
