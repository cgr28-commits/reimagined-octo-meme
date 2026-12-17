# Social Media Centre (Stage 2)

Owner-only tool for preparing, checking, approving and planning Facebook posts. **It cannot publish.** There is no Facebook or Instagram code, no access token and no timer in it.

Screenshots in [`social-media-centre/`](./social-media-centre/) come from the isolated staging test of 17 Dec 2026 (GitHub run 50090794655). They show sample posts on a temporary staging Worker, which was deleted afterwards. Three set-ups were used: iPhone 15 Pro in WebKit (Safari's engine), Pixel 7 in Chrome and a 1440px desktop in Chrome. The £275 fare is the staging quotation. Staging measures roads by straight-line estimate, so it is not the live price.

Re-running it: `scripts/social-centre/staging-seed.ts` and `scripts/social-centre/screens-staging.mjs`, driven by the workflow on the never-merged branch `claude/social-centre-staging`. Stage 3 plan: [`social-media-centre-stage3-plan.md`](./social-media-centre-stage3-plan.md).

## What is where

| Part | File |
| --- | --- |
| Rules: brand checks, approval, links, duplicates, calendar | `shared/social-centre.ts` |
| Draft wording and ideas (templates, no AI service) | `shared/social-drafts.ts` |
| Photo library with credits | `shared/social-photos.ts` |
| Storage (one Durable Object, own data only) | `workers/addresses/src/social-centre-do.ts` |
| Owner routes `/owner/social/*` and fare checking | `workers/addresses/src/social-centre.ts` |
| Dashboard | `src/components/social-centre/`, `src/lib/social-*.ts` |
| Tests | `npm run check:social-centre`; `scripts/social-centre/harness.ts` and `screens.mjs` |

## Two switches, both off

1. Worker: `SOCIAL_CENTRE_ENABLED = "0"` in `wrangler.toml`. Every route answers 404.
2. Website: `NEXT_PUBLIC_SOCIAL_CENTRE_DASHBOARD` is unset in the live build, so the menu entry and screens are left out completely.

Publishing is a third, separate matter: `SOCIAL_PUBLISHING_AVAILABLE` is `false` in code and nothing exists to switch on.

Merging alone creates the empty storage class (migration `v11-social-centre`) and changes nothing anyone can see. If another pull request adds a Durable Object class first, renumber the tag before merging.

## Rules that can't be switched off

- A post must be approved by the owner, and approval covers one exact version. Any change to the words, picture, price, link or planned time cancels it.
- Prices come only from the website's own quotation handler, priced as a customer sees it. A price sent by the browser is ignored. The fare is checked again at approval. A changed or unavailable fare sends the post back to drafts.
- The quotation is given a read-only view of storage, so checking a fare records nothing.
- One-off empty-journey prices are never advertised. Concerts and events never carry a price.
- Stopped: personal names, Guest Wi-Fi, phone numbers, email addresses, full postcodes, booking references, "high-spec", 24/7 drivers, surcharge and VAT wording, the 7-seater's make, unprovable claims, repeated wording.
- "Planned here" and "Scheduled on Facebook" are different states with different labels, colours and shapes. Facebook states are typed in by the owner until Stage 3.

The personal-name rule compares fingerprints, so no name is written in this public repository.

## Room left for later

Posts already carry: platform list, external post id, recorded-by (owner or platform), metrics, origin (`weekly-plan`), and campaign tags on links (`utm_source=facebook`, `utm_medium=organic_social`, topic, post id) using the booking attribution fields the website already saves.
