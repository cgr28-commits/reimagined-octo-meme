# Email Centre — Cloudflare usage (before / after the efficiency rework)

Owner request, 6 Dec 2026, after staging failed with **"KV list() limit exceeded for the day."**

## What actually happened in staging

- Confirmed from the staging Worker itself (diagnose run #30): the Email Centre list and
  `/events/public` threw `KV list() limit exceeded for the day.` That is the Workers Free
  plan limit of 1,000 KV list requests per day, shared by the whole staging account (five
  Workers: bespoke preview, tours preview, tours settings, dashboard staging, payment staging).
- Measured with the real 5-minute cron (`scripts/measure-cron-kv.ts`, counting KV):
  existing jobs make **2 list requests per run** (events, pending checkouts) = 576/day;
  the Email Centre's old background check added **3 per run** = 864/day. With it switched
  on, the bespoke preview alone needed ~1,440 list requests a day against a 1,000 cap.
- The old design also wrote 16–20 KV entries per email, against a 1,000 writes/day cap.
- Production uses a separate Cloudflare account, so staging can never use up production's
  limits. The Email Centre has never been switched on in production.

## The rework

- No Workers KV at all. One `EmailIndex` Durable Object holds the list (time index) and a
  "due" index of only the emails that need background work. Email records stay in their
  own `EmailLedger` objects (never pruned, so a send key can never be sent twice).
- Background work runs from ONE alarm set to the earliest due time. Nothing due = no alarm =
  no background processing. The 5-minute cron no longer touches the Email Centre.
- Resend's webhook is the source of delivery status; only emails that genuinely need it are
  checked (queued, uncertain, "sending", hand-over of early notices, the 23-hour cut-off).
- Backoff with jitter: refused sends 1, 2, 4 … 60 min; follow-up checks 5, 10, 20, 40, 80,
  then 120 min. Provider outage: the whole queue pauses and ONE probe email is tried 5, 10,
  20, 40, then 60 minutes apart; the first success resumes the queue. At most 10 emails per
  alarm, alarms at least 30 s apart.
- Duplicate protection beyond Resend's 24-hour idempotency window: "sending" is recorded
  before every request; a 5xx, a lost reply or a stuck "sending" is only ever reconciled with
  the same key and becomes "Needs review" at 23 hours — never a fresh send.
- `notAfter`: an email that is too late to be useful (e.g. a pickup reminder) is skipped,
  never sent late.
- Cloudflare errors / quota: no record, no send; index updates are versioned and retried by
  the ledger's own alarm; nothing is lost and nothing needs a scan.

## Estimated daily usage (Email Centre only)

Assumptions: normal = 30 Email Centre emails/day (today's Resend volume is ~24–30 sent/day);
busy = 240/day; owner opens the list 10×/day (7-day range) and 10 email details.

| Per day | Before: Workers KV, normal | Before: KV, busy | After: Workers KV (any volume) |
|---|---|---|---|
| List requests | ~934 (864 background + 70 list views) | ~934 | **0** |
| Writes | 480–600 (16–20 per email) | 3,840–4,800 | **0** |
| Reads | ~80 | ~500 | **0** |
| Deletes | 0 | 0 | **0** |
| Free-plan cap | 1,000 lists, 1,000 writes, 100,000 reads, 1,000 deletes | | |

After the rework the work moves to SQLite-backed Durable Objects (measured in
`check-email-foundations` E18, which drives everything from the alarm, as in production):

| Per day | Normal (30 emails) | Busy (240 emails) | Idle (no email) | Free-plan cap |
|---|---|---|---|---|
| DO requests | 480 (16/email) | 3,840 | 0 | 100,000 |
| Rows written | 630 (21/email) | ~5,040 | 0 | 100,000 |
| Rows read | 1,050 (35/email) | ~8,400 | 0 | 5,000,000 |
| Owner list view | 1 request + rows in range | | | |

Normal use is about 0.5% of the Durable Object allowance; a busy day about 5%. These are
separate allowances from Workers KV, so the Email Centre can no longer use up the KV
limits that bookings, payments, reminders, events and WhatsApp rely on.

## Tests (all in `scripts/check-email-foundations.ts`)

E18: idle day (0 alarms, 0 requests), normal day, busy period (240 emails in 2 hours),
3-hour provider outage with 60 queued (11 provider calls during it; all 60 sent exactly once
after), accumulated queue of 150 after a daily-allowance reset (sent in 15 alarms, ≤10 each,
≥30 s apart), too-late reminder skipped, Cloudflare refusing to store a record (nothing sent),
reply not recorded (stays "sending", recovered with the same key, one email), index
unreachable (ledger retries, index catches up), out-of-order index updates ignored, and
**zero Workers KV operations** by the Email Centre across every test.
