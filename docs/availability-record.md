# The owner's availability record: release rules

Code: `workers/addresses/src/availability-authority.ts` and `availability-settings-read.ts`. Issue #1343, pull request #1346.
Tests: `scripts/check-availability-settings-failsafe.ts`, `scripts/availability-confirm-screens.mjs`.

Once the owner has switched the record on, it alone decides whether a time can be paid for. The ordinary store (KV) is only a mirror and can be out of date.

## Rules

1. **Never deploy or roll back to a Worker version from before this change once the record is on.** This includes "Rollback" in the Cloudflare dashboard, a revert of #1346, and a deploy from an older branch. Earlier versions do not know the record.
2. **`AVAILABILITY_RECORD` does not turn the record off.** Once it is on, `"0"` and `"1"` behave the same for customers.
3. **To undo something, fix forward** or deploy any later version that still contains the record.
4. Each step below needs the owner's own approval, separately.

## What enforces rule 1

- **Earlier versions close themselves, but not at once.** KV can answer with the old record for about a minute after the closures are written, and longer if the write failed (`availability_mirror_failed` in the log; the five-minute job tries again). In that time an earlier version could still take a payment. The mirror of the saved periods carries three closures to the end of 2099 (owner, 7-Seater, Business Class). An earlier version obeys them and refuses the time. This version leaves them out when it reads. They must not be deleted by hand.
- **The fence** notices an earlier version that was live for longer than one 30-second tick. Online payment then stays closed until the owner confirms. It is **not** proof for less than one tick, so rule 1 still stands.

These two make a mistake safer. Neither is a guarantee. There is no block in the deploy workflow: adding one is a separate decision for the owner.

## Recovery

The way back is always forward: deploy any later version that contains the record, with the same setting. If the record itself is lost, payment stays closed. The owner is shown the blocks and settings that the mirror still holds, puts back anything missing, and confirms. Nothing has to be restored by hand first.

If the Worker is released without its `QUOTE_LEAD_COORDINATOR` binding, all online payment and all saves are refused, whatever the setting says. The fail-safe test checks that the live configuration has the binding.

## Steps

| Step | `AVAILABILITY_RECORD` | Who decides a time | Can online payment pause? |
| --- | --- | --- | --- |
| 1. Release | `"0"` | The ordinary store, as before | Only while the settings or the coordinator cannot be reached |
| 2. Offer | `"1"` | The same, until he presses "switch it on" | The same |
| He switches it on (not within two minutes of a save, or 15 minutes of a save that was interrupted) | `"1"` | The record | Also whenever the record is not confirmed, and while his diary cannot be read |
| 3. Keep | `"required"` | The record, even if every sign that it is on were lost | The same |

Before step 1: rehearse on the isolated staging Worker (no live data, customers or paid plan change) and record the alarm and Durable Object use and the time added to checkout.

## If online payment is paused

He opens Availability on the dashboard, checks the list, and confirms. It can be confirmed two minutes after the last change seen. If settings were lost, he sets them again first. If the page says the settings cannot be loaded, the coordinator cannot be reached: wait, and take bookings by hand.
