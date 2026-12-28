# Strict short-notice card authorisation: proposed two-release runbook

**Draft; not active or approved for deployment.** Related #1348 / #1357.
The first release is compatibility only, not the requested new live behaviour.

## Scope

An ordinary owner time-based short-notice Saloon/Estate request (including
fixed personalised codes) must enter the existing full GBP Stripe manual-capture
hold flow, remain hidden until the exact hold is verified, and capture only on
owner approval. Existing full-paid instant bookings, already-approved links
(including accepted changed-time offers), specialist/request-only/explicit
clash/capacity reviews and golf offline payments retain their existing rules.
There is no new pricing, routing, availability policy, provider, subscription
or production setting.

## Release sequence and rollback target

1. **Compatibility release.** REQUIRE_NEW_SHORT_NOTICE_CARD = false in
   workers/addresses/src/strict-short-notice-admission.ts. All strict settlement,
   cancellation, expiry, recovery and accepted-alternative support is installed
   but no new strict request is admitted. Existing ordinary/legacy behaviour
   continues (including the current no-hold fallback when Stripe is unavailable).
   Independent review, full CI and explicit owner release authorisation are
   required. Verify normal customer paths read-only after deployment.
   Record the exact compatibility Git commit, tree, Worker version and successful
   deployment on the coordination issue. The compatibility version is the
   **minimum supported rollback target once any strict request is admitted**.
2. **Activation release.** A separate PR changes only that literal false →
   true; no other changes bundled. Require both-build rollback rehearsal, full
   normal release checks, independent review and owner's activation approval.
   Confirm compatibility is the currently deployed, verified version before
   activation. Do not activate while a prior pre-compatibility deploy is still
   in flight. Previously created legacy requests, including already-open card
   pages, continue to settle through their original flow.
3. **Rollback after activation.** Revert only the one-line admission change
   through the normal guarded Worker deployment pipeline (separate authorisation
   under the owner's rules). This is the default-off compatibility build:
   it admits no new strict requests and continues processing all strict
   requests/accepted alternatives already in flight, from their existing records.
   Keep all settlement/cleanup/recovery code. If an exact deployed-version
   rollback is authorised instead, verify the target is the recorded compatible
   version hash/version ID, never simply "previous". Never revert or roll back
   the compatibility code while strict requests or payment sessions remain.
   Do not disable Stripe, discard pending records, cancel or refund customer
   cards merely to roll back admission.
4. **Wrong target warning.** A Worker from before compatibility cannot read
   the strict revision record (the old key contains only a marker, not a
   payable record). It fails closed on lookup. It will not settle a strict
   authorisation; a pending accepted-alternative payment could be charged at
   Stripe but old finalisation would not confirm the booking. This is not an
   acceptable rollback. Restore the compatible version promptly and reconcile
   exact provider state, not a second payment. No automated deployment/rollback
   should knowingly select an older incompatible source. The existing
   deploy-worker workflow automatically runs on main pushes and has a manual
   dispatch, but no automatic Worker rollback step was found. For every manual
   dispatch, verify the selected ref is main at the approved commit. The
   release coordinator must not select a historical ref or out-of-band
   Cloudflare rollback. This runbook does not mechanically prevent a separate
   administrator from bypassing the guarded procedure. If rollback target
   selection cannot be controlled and pinned, do not activate.

## Data and failure behavior

No live records are migrated. New strict records use an immutable revision in
the existing KV with the existing 45-day retention, an opaque version pointer
in the existing per-reference Durable Object (no customer name/address/email
or card details in the pointer), and a non-payable marker at the old key.
Superseded revisions are best-effort deleted only after the new pointer commits;
on interruption any residue expires under the same limit. Missing or delayed
current KV value is a retryable refusal rather than authority to use stale data.
Atomic version comparison prevents conflicting decisions from overwriting a
later state. An existing per-reference alarm retries capture/cleanup even if
the common dashboard index is lost; provider-confirmed unpaid exact closure
is required before freeing an unpaid reservation or opening a second page.
Strict single-use quotes check retained older pending history when no safe
proof of closure exists; the bounded scan (500 records, fails closed if
incomplete) affects that strict path, not ordinary standard paid checkout.
Even a new code can acquire a legacy payment page during compatible rollback;
there is no new-code bypass or user-provided marker. A strict single-use
request with more than 500 retained records or unresolved history is refused
until closure is provable; ordinary paid bookings remain unaffected.

A newly mandatory Stripe checkout has a 31-minute provider-page expiry only
for that strict path, within the original requested slot (pickup plus 60
minutes) and the promotion bound until after pickup. Before POST the record
marks setup uncertain. A returned exact session pointer is retained in the
existing hold index; after a persistence outage, recovery checks exact provider
unpaid state. If no ID ever returns, no clean-up proof is inferred: request
stays hidden/expired, slot and promo stay protected for their existing finite
TTLs, and no replacement page automatically opens. Per-reference polling
stops after 36 minutes when there is still no returned id; archived recovery
can still handle a later-known pointer. That exceptional case needs review,
not automatic release. Only genuine unpaid requested/held or definitively
absent ledger legs permit exact cleanup, never processing/confirmed/unknown.
No customer details are copied into tests or logs.

## Evidence to obtain before production

The isolated shared-state rehearsal compiles both actual Worker variants;
only the admission literal differs. It runs the same fictional KV, coordinator
objects and Stripe stubs across mode changes, including existing legacy holds,
ordinary advance payment, strict auth/decline/expiry, capture-uncertain recovery
with missing index, pending offered alternative and already-open accepted
alternative payment, and stale legacy personal checkout. The existing real
workerd tests prove the decision revision fence and exact unpaid ledger
predicate in isolated durable storage. These are not a live Stripe charge,
production PoP propagation or actual deployed-version rollback test.
Independent review must check the compatibility/activation diffs and confirm
rollback target enforcement. No setup, deployment or manual customer-payment
action is authorised by this draft alone.
