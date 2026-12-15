# Record Unsuccessful Pickup

For a pickup where the driver turned up and the journey did not happen. It is its own outcome, separate from Completed and Cancelled. All examples and screenshots use invented bookings.

## How it works

1. **Report.** A driver taps *Report unsuccessful pickup* on their job, or the owner taps *Record unsuccessful pickup* on the booking. Both choose one of six reasons and give the times, contact attempts, the customer's response and what happened.
2. **Review.** A driver's report changes nothing on the booking. The owner confirms or dismisses it. An incident recorded by the owner closes straight away, after a check screen.
3. **Closed.** The leg leaves upcoming jobs and earned revenue and is listed as *Unsuccessful pickup*. Its diary entry is marked, not deleted. The other leg of a return is untouched.
4. **Refund decision.** Pending, no refund, partial or full. Saving a decision moves no money.
5. **Refund, if decided.** A separate step: tick a box, re-enter the owner key, send. It uses the existing refund engine.
6. **Customer message (optional).** Neutral wording. The owner approves the exact text. Off until approved for go-live.
7. **Evidence report.** A PDF for a payment dispute, with every section marked as a verified record, reported but not verified, a business decision, or a limit of the report.

## Rules the code keeps

| Rule | How |
| --- | --- |
| A report can't be changed afterwards | Database triggers lock the report columns. Events and evidence are append-only. |
| One live incident per booking leg | Unique index, plus an idempotency key on each form. |
| No duplicate refunds | Refunds aim for a *total* refunded, read what Stripe has already refunded first, are claimed in the database, and reuse one Stripe key per decision. |
| The old Cancel / Refund route can't bypass this | It refuses the affected leg. The other leg of a return can still be cancelled. |
| No review requests, return offers, reminders or tracking messages | Each sender skips a leg marked unsuccessful. |
| Private notes stay private | Not in the report, the customer message or the diary. |

## Where things are

- `shared/unsuccessful-pickup*.ts`, `shared/simple-pdf.ts`: rules, message, report. Run `npm run sync:worker-shared` after an edit.
- `workers/addresses/src/unsuccessful-pickups.ts`: routes. `…-wiring.ts`: links to Stripe, the diary, email and bookings.
- `workers/addresses/migrations/driver-db/0007_unsuccessful_pickups.sql`: tables.
- `src/components/UnsuccessfulPickupForm.tsx`, `src/components/owner-mobile/OwnerIncidentsScreen.tsx`: screens.

## Testing

```
npm run check:unsuccessful-pickup
```

To walk through the screens against the real Worker code with in-memory data (every outside service is faked):

```
npx tsx scripts/unsuccessful-pickup-harness.ts
NEXT_PUBLIC_BOOKINGS_API_URL=http://localhost:8788/bookings NEXT_PUBLIC_ADDRESSES_API_URL=http://localhost:8788/addresses npx next dev -p 3007
python3 scripts/unsuccessful-pickup-screens.py
```

Without those two variables a local site talks to the live Worker.

## Go-live, after the owner approves

1. Apply the migration **before** deploying: `cd workers/addresses && npx wrangler d1 migrations apply matni-drivers --remote`. Without it these screens answer "not set up yet" and everything else carries on.
2. Merge, which deploys.
3. The customer message is a separate approval: add `unsuccessful_pickup_notice` to `EMAIL_CENTRE_LIVE_TYPES`.

## Limits

- A closed incident can't be reopened. Notes can be added.
- Card-balance payments taken separately have to be refunded in Stripe.
- Golf bookings are still refunded through Golf enquiries.
- The driver's fee for an unsuccessful pickup is not decided or paid here.
- Journey job records are deleted after 45 days. The evidence copy is taken when the incident is recorded, so record it promptly.
