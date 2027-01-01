# Belfast ⇄ Dublin offer switch (#1419)

Owner Dashboard → Promo Codes → **Belfast ⇄ Dublin offer**: its own Website switch (Off / On), its own WhatsApp switch
(Off / Owner only / On, which Olivia follows too since #1458) and 1% to 10% of the vehicle fare. All off by default. Read by the website offer (#1407) and the
WhatsApp price-objection offer (#1398).

## What it decides

**Separate both ways.** Belfast ⇄ Dublin follows only these switches. Every other journey follows only the general 10%
offers' switches. Either can be on while the other is off, on each channel.

- **The instant 5% WhatsApp offer is never made on this route** (owner's decision, 30 Dec 2026: "No discount at all" while its switch is off). This starts when the change is published.
- Every other route is as it was. Neither percentage is ever used in place of the other.
- The website offer's length and smallest fare are still set in the 10% website offer, and apply here even while that is off.
- Settings that are missing, damaged or can't be read are off.

## Which journeys

- **On the route:** greater Belfast (the service area) or a Belfast airport at one end, Dublin or its airport at the other, or one of those with an end that can't be placed. These never get the general offer or the instant 5%.
- **Can have the route's offer:** the same, with both ends verified by postcode, airport or the server's own map position, words and map agreeing, and 130 to 230 km by road. County Dublin outside the city, such as Swords, does not qualify.
- A street named after the other city ("Dublin Road, Belfast") no longer counts as that city.

## Unchanged

The shared rules in `shared/promotional-offer.ts`: one-way Saloon and Estate, 10% at most, 24 hours at most (30 minutes when the pickup is less than 24 hours away), one offer per
journey from either channel, no stacking, minimum fares, excluded dates (New Year's Eve and Day are included), and a house
number at each end. An offer already sent keeps its percentage, price and deadline. No fare, booking or payment rule changes.

## Where

Rules `shared/promotional-offer.ts`; settings `shared/belfast-dublin-offer.ts` and `workers/addresses/src/belfast-dublin-offer.ts`
(stored in the Worker's KV, no database step of its own); panel `src/components/OwnerBelfastDublinOffer.tsx`.
Tests: `scripts/check-belfast-dublin-offer.ts` and the owner panel checks.
