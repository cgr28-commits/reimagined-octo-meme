# Testing safety: tests and previews never change production

Owner instruction, 22 Dec 2026. Applies to every agent, branch and pull request.

**The rule.** An automated test never contacts a live or outside service. A preview may look at the live system
but never change it. No test or preview holds a key that can charge, refund, message or publish.

## What enforces it

| Where | What happens | File |
| --- | --- | --- |
| Every script check | Outside connections are refused and the test fails, even if it hides the error | `scripts/test-safety/guard.cjs` |
| Every script check | Refuses to start if a production credential is present (the name is shown, never the value) | same |
| Browser checks (Chrome) | Outside addresses don't exist for the browser, so an unmocked request goes nowhere | same |
| GitHub's test machines | The live services' addresses are switched off for every program, Safari's engine included | `scripts/test-safety/block-live-hosts.sh` |
| Pull request workflows | Hold no secrets | `scripts/check-test-safety.ts` |
| Preview pages (`*.vercel.app`, `*.pages.dev`, `next dev`) | Every change sent to the live Worker, and enquiry emails, are stopped in the page | `src/instrumentation-client.ts` |
| Live Worker | Refuses changes sent from a preview page (answers 403, `preview_read_only`) | `shared/preview-write-guard.ts` |
| Preview Worker `reimagined-octo-meme-sa-preview` | Reads the live booking store; its writes stay in its own memory; no payment, email or messaging keys | `workers/addresses/src/site-preview-entry.ts` |
| Isolated staging Workers | Unchanged: separate Cloudflare account and storage | `wrangler.*-staging.toml`, `wrangler.bespoke-preview.toml` |

`scripts/check-test-safety.ts` proves each of these and runs with every pull request.

## Writing a test

- Run one check: `npm run test:safe -- scripts/check-<name>.ts`. Run them all: `node scripts/run-checks.mjs --all --no-browser`.
- People and bookings come from `scripts/fixtures/fictional-customers.ts`.
- The whole Worker with invented storage, Stripe, email and maps: `scripts/lib/worker-harness.ts`.
- One outside call to answer: `mockOutside({ "api.example.com": () => Response.json({}) })` from `scripts/lib/mock-outside.ts`.
- Stripe keys are `sk_test_…` or plainly invented. The harness's `sk_live_mock` is an invented word, not a key: it
  exercises the live-mode branches of the code and is only ever sent to a mock.

## Adding a workflow

Every job that runs checks on a pull request starts like this, and holds no `secrets.*`:

```yaml
    runs-on: ubuntu-latest
    defaults:
      run:
        shell: bash ${{ github.workspace }}/scripts/ci/test-shell.sh {0}
```

A job with a `container:` uses the relative path instead: `shell: bash scripts/ci/test-shell.sh {0}`.

## If a test fails with "TEST SAFETY"

- **tried to reach outside services**: the listed call isn't mocked. Mock it. Don't remove the guard or add an exception.
- **Production credentials are present**: take the credential out of that environment. A test never needs it.

Two build steps (`buildStepsWithFallback` in `live-systems.json`) ask the live site a question and already have their
own fallback. They are blocked like everything else, but the build carries on. Never add a check to that list.

A new live service the site starts using goes into `scripts/test-safety/live-systems.json`.

## Reading live prices on purpose

`node scripts/run-checks.mjs --live` compares live prices with the approved ones. It is started by hand (Actions,
"Check scripts", Run workflow, tick the live price box), may only read and ask for quotes, and never runs for a pull request.

## Limits

- The guard covers scripts and Chrome started from them. On your own computer Safari's engine is held back only by
  each test's own mocks; on GitHub the address block covers it.
- A check started directly (`npx tsx scripts/check-….ts`) has no guard. Use `npm run test:safe`.
- Release and owner-started workflows hold production credentials because they do real work. They are not tests.
- A branch cut before this change still carries the old workflow files until main is merged into it.
