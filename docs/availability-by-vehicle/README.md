# Availability by vehicle: previews

Pictures for the pull request "Availability page: one status for each vehicle" (owner brief of
26 Dec 2026). They show the real Availability page component and the real Home status card, with the
site's own stylesheet, drawn locally from invented rules and blocks on an invented date
(Wednesday 10 February 2027, 10:48). No picture shows a customer, a booking or a live setting, and
none was taken from the live Owner Dashboard.

Phones and tablets use the site's light design, laptops the dark one. The pictures are from Chrome. The same states are also checked in WebKit, Safari's engine, by
`scripts/availability-by-vehicle-safari-engine.mjs`. Safari on a real iPhone could not be tested here.

| Picture | What it shows |
| --- | --- |
| `1-before-and-after-phone.webp` | The fault and the fix on a phone: the 7-Seater blocked for the day while Saloon and Estate are open. Before, the page read "UNAVAILABLE UNTIL TOMORROW 00:00. Customers cannot book" and picked out "Available now", which cannot lift that block. After, it reads "PARTIALLY AVAILABLE", names the 7-Seater and shows the other three as available. |
| `2-phone-all-states.webp` | Every state on a phone (390 px): nothing blocked, 7-Seater blocked, "Rest of today" pressed, request only, three different restrictions at once, every vehicle blocked (to one time, and to different times), a vehicle switched off online, Business Class on request under a distance, and settings that could not be loaded. |
| `3-desktop-all-states.webp` | The same states on a laptop (1280 px). |
| `4-phone-page.webp` | The top of the Availability page on a phone in three states, with the quick controls under it. |
| `5-desktop-page.webp` | The top of the Availability page on a laptop. |
| `6-home-card-all-states.webp` | The Home status card ("Booking status") in every state. It now says the same as the Availability page. |

## The three colours

- **Green, "AVAILABLE NOW":** every vehicle is available.
- **Amber, "PARTIALLY AVAILABLE":** at least one vehicle is unavailable or on request only, and at
  least one can still be booked or requested. Each vehicle's row says which and until when.
- **Red, "UNAVAILABLE UNTIL …":** every vehicle offered online is blocked. The time is when the first of them
  comes back.

White means nothing is claimed: "CHECKING…" while loading, "STATUS NOT LOADED" if it fails.
"ONLINE STATUS NOT CONFIRMED" means the blocks are known but the switches in Fares & pricing could
not be read: each diary is described ("Not blocked"), and nothing is said about what customers can book.

"On request" beside a vehicle, and "Not offered online", come from the switches in Fares & pricing.
They say how the vehicle is sold, not whether a block is running. A vehicle that is not offered
online is left out of the headline.

The Availability page and the Jobs card share one loader (`src/lib/use-owner-availability-status.ts`),
and draw it with one component (`src/components/OwnerAvailabilitySummary.tsx`), so they show the same answer.

Each vehicle has its own row. Saloon and Estate always match, because they share the owner's own
diary: his availability rules, the quick controls and any unavailable period saved without a
vehicle. The 7-Seater and Business Class each have their own diary and follow only the blocks
saved for them in Fares & pricing ("Block 7-Seater only", "Block Executive only").

## Exceptions requiring your approval

A quick block or availability rule does not stop a short-notice Saloon or Estate request: the
website still sends it to the owner to approve. While that is possible the two vehicles read
"Instant bookings blocked" instead of "Unavailable", and an amber section under the vehicles lists
the pickup times. "Journey must finish by 12:00" means a saved block starts then, and the website
refuses a journey that would run into it. The times come from the website's own rule and the owner's
settings, to the minute. With nothing to list, the section is not there. It does not look at jobs
already in the diary.

## How the pictures are made

```bash
npx tsx scripts/availability-by-vehicle-harness.ts          # serves the real components, invented data
AVAILABILITY_OUT=/tmp/availability node scripts/availability-by-vehicle-screens.mjs
```

The second command also checks every state in the browser against what the working-out says it
should show (every word on both screens, the four rows, no clipped text, no sideways scrolling,
and that nothing outside the harness was contacted). The "before" picture comes from the same
harness pointed at a checkout of `main` (`AVAILABILITY_HARNESS_ROOT`).
