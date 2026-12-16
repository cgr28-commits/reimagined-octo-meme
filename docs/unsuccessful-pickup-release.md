# Unsuccessful pickups: go-live and rollback plan

Nothing here has been done on the live system. Each step needs the owner's "go live" first.

## What will change

- Live database `matni-drivers`: five new tables and one new column on an existing table (`driver_jobs.closed_as`), in `0007` and `0008`. They are applied together. No existing row or table is rewritten.
- `0006_christmas_video_stats.sql` will show as waiting too. Its table already exists on the live database (the Worker made it), and the file only creates it if missing, so it changes nothing. It is simply recorded as done.
- Merging deploys the Worker and the website.

## Before

1. Check no other session is changing the repo, and that `main` has not moved since the last rehearsal.
2. Check the dashboard's refund status says payments are configured. The refund engine still needs the old SumUp settings to be present, although Stripe does the work.
3. Fingerprint the live database (reads only, prints counts and hashes):
   `cd workers/addresses && node ../../scripts/d1-snapshot.mjs take /tmp/before.json matni-drivers`
4. Note the restore point: `npx wrangler d1 time-travel info matni-drivers`

## Stripe test mode

The Stripe test key sits in the protected GitHub environment `staging`. On 15 Dec 2026 the owner authorised adding this one branch to its allowed list, for testing only. The required reviewer stays in place: the owner approves each run himself. The branch is removed again when testing is finished. Only the small `stripe` job sees the key, refuses anything that isn't a test key, and puts it on the staging Worker only.

What Stripe's test mode showed that the stand-in had not:

- Revolut Pay refunds, and some card refunds, start as *pending*.
- After a card refund fails, Stripe refuses every later refund to that card. The customer has to be paid another way.

## Go live

1. `npx wrangler d1 migrations apply matni-drivers --remote`
2. Fingerprint again and compare: `node ../../scripts/d1-snapshot.mjs take /tmp/after.json matni-drivers`, then `… compare /tmp/before.json /tmp/after.json`. It must say UNCHANGED. If not, stop: do not merge.
3. The version that is live now keeps working on the updated database, so there is no rush between steps 2 and 4.
4. Merge PR #1195. Wait for the Worker and website deploys to finish.
5. Check: owner sign-in, More, Unsuccessful pickups opens with an empty list; a booking shows *Record unsuccessful pickup*; the driver portal opens. Do not record anything as a test on a real booking.
6. Leave `unsuccessful_pickup_notice` out of `EMAIL_CENTRE_LIVE_TYPES`. Customer messages stay off.

## Roll back

1. Revert the merge commit on `main`. That redeploys the previous version.
2. **Leave the database as it is.** The previous version ignores the new tables and column (rehearsed on staging, with incidents already recorded). Dropping them would destroy evidence.
3. While rolled back, bookings that had an unsuccessful pickup look like ordinary confirmed bookings again. Do not refund or cancel them from the ordinary form without checking the payment in Stripe first.
4. Only if the database itself were damaged: restore it with D1 Time Travel to the point noted above. That also undoes everything drivers and the dashboard saved since then, so it is the last resort.

## How long records are kept, and who can see them

| Record | Kept for |
| --- | --- |
| Incident, its history, its evidence copies, any correction | 6 years, then deleted automatically |
| Journey job (live copy) | 45 days, as now |
| Booking and GPS (live copy) | About 400 days, as now |
| Email Centre list (live copy) | 90 days, as now |

- The copies are made when the incident is recorded, so a dispute raised after the live copies expire can still be answered.
- Only the owner key opens incidents and reports. A driver can send a report for their own current job and gets back a reference number, nothing else.
- Private notes and the reason for a correction are never in the report or a customer email.
- Booking links and sign-in keys are stripped from the copies. Reports are sent with caching switched off and are never in a web address.
- The database refuses edits to reports, history and evidence, and refuses deletion before 6 years.
- **GPS.** The whole trail isn't needed for a dispute, so it isn't kept. Only the part from 15 minutes before arrival to 2 hours after is copied, without speed, direction or name. That leaves out where the driver started from. This part is kept for 6 years with the incident because it is the only independent record that the driver was at the pickup, and 6 years is the time limit for most contract claims in Northern Ireland. The live trail is still deleted after about 400 days. This is our reasoning, not legal advice.
- The privacy notice (in this PR) now says so. Drivers should be told the same when the feature is introduced, as it is their phone's location.

## Staging leftovers

`matni-incident-staging`, `matni-incident-staging-prev`, the store `INCIDENT_STAGING_TRACKING_STORE` and the `incident_staging_*` tables hold invented data only, in the staging account. They can be deleted after go-live.
