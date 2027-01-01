# Release queue (deployment protection)

Owner approval: Colin, 19 Dec 2026 ("Approved for this session to develop the deployment
protection system on a separate draft PR"). Built after two merges four minutes apart, from
different sessions, cancelled each other's website deploy.

## What it does

| Requirement | How |
|---|---|
| No simultaneous production deploys | `deploy-pages.yml` and `deploy-worker.yml` share one GitHub Actions concurrency group, `production-release`. Only one runs at a time, repository-wide. |
| Queue instead of cancel | `queue: max` (GitHub, May 2026): up to 100 releases wait, first in, first out. `cancel-in-progress: true` is gone from the website deploy. |
| Website and Worker coordinated | Same group, so a merge's Worker deploy and website deploy run one after the other, never alongside another merge's. |
| Each release completes before the next | The next run can't start until the current one finishes. A **Release gate** job runs first in each deploy and stops it if the last release that tried to deploy (website or Worker) failed: the *release hold*. |
| Never older code over newer | The gate skips a deploy if newer code from the same workflow is already live (GitHub does not strictly guarantee queue order). |
| Status on #1208 | One comment per released commit, edited in place: waiting, deploying, deployed, failed, held, skipped. A failure posts one separate alert, which notifies. |
| Detect process bypasses | `release-audit.yml` (every push to main, and daily) flags commits on main without a pull request, and merges with failing or unfinished checks. `release-status.yml` flags production-capable deploy workflows that ran from another branch. Report only, never blocks. Alerts name no commit message text (it could hold customer details) and can't @-mention anyone. |
| Private Tours Worker | `deploy-tours-production.yml` (a separate Worker) stays **outside** the queue: it is manual and waits for the owner's approval through its `tours-production` environment, and a run waiting for approval inside the queue would block every other release until approved. It never runs at the same time as itself, and a run from any branch other than `main` is flagged on #1208. |
| Deliberate pause | Put the `release-paused` label on #1208: every release waits out (shown as "Paused", nothing deployed, not a failure) until the label is removed. Nothing overrides it, not even recovery or the watchdog. For hosting changes, migrations and rollbacks. |
| Order across website and Worker | One release at a time, in queue order. Each part never goes backwards (the superseded check, tested with releases entering the queue in either order and with re-runs). Within one merge, the two parts may go in either order, one after the other; before the queue they ran at the same time. |
| Other workflows that change the Worker | `restore-worker-email.yml`, `sync-worker-address-secrets.yml` and `set-quote-receipt-secret.yml` wait in the same queue (no gate), with time limits. |
| Safe recovery | Every job has a time limit, so an abandoned deploy fails (and holds) instead of blocking the queue forever. Recovery: a recovery release on `main` (`release_override = recover`), which deploys the latest `main`. Each deploy job re-checks just before deploying, so "Re-run failed jobs" on an old release can't put older code live. If the history search can't find the last release (a very long hold), the gate holds rather than guess. |
| Cloudflare migration, private repo | Nothing here depends on GitHub Pages: any production workflow joins by using the same group, the gate job and its file name in `scripts/release/config.mjs`. Everything uses only the workflow token, so it works the same in a private repo. |
| Cost | Waiting in the queue uses no runner minutes. Added work per merge: two gate jobs, two re-check steps, two status jobs and one process check. Each job is billed as at least a minute, so about 5 to 6 billed minutes per merge in a private repository (free while the repository is public). |
| Approvals and checks kept | No deploy step, secret, environment, release check or approval rule changed. Merging still needs Colin's explicit approval. |

## Recovering from a release hold

A hold means a release failed (or ran past its time limit) and nothing more deploys until a
recovery release succeeds. What is live stays as it was after the last successful deploy.
Releases merged during a hold are **not** kept waiting: their runs end at once without deploying
(shown as "Held" on #1208), so the recovery release is what brings `main` live.

1. Read the failed run (linked from the alert on #1208) and fix the cause.
2. Recovery is a deploy, so it needs Colin's approval like any other.
3. Run a recovery release on `main` for each part with changes waiting (it deploys the latest
   `main`): `gh workflow run deploy-worker.yml --ref main -f release_override=recover` and
   `gh workflow run deploy-pages.yml --ref main -f release_override=recover`.
4. The first successful recovery clears the hold. If another part's latest run was held, #1208
   gets a reminder to recover it too.

The site watchdog's emergency redeploy (`release_override=watchdog`) goes through a hold, because
a broken live site comes first, but it is not an approved recovery: its success does not clear
the hold. The same goes for the daily health check's and the Cursor auto-merge's redeploys.

A GitHub Pages deploy stuck in "deployment_queued" used to clear itself on the next push. Now it
times out after 15 minutes and holds the queue, and needs a recovery release (the watchdog won't
step in, because the previous site is still live).

## Migrations and emergency rollbacks

- **Pause first.** Add the `release-paused` label to #1208 before hosting or DNS work; remove it
  afterwards. Merges made while paused are not lost: merge again or run the workflow on `main`.
- **Emergency rollback is outside the queue, so a hold or pause never blocks it.** For the Worker:
  Cloudflare dashboard → Workers → the Worker → Deployments → roll back (or
  `wrangler rollback`). For the website: switch back to the fallback (GitHub Pages while it
  remains) or roll back the Cloudflare deployment in its dashboard. Then **pause releases**, so the
  next merge doesn't redeploy the broken code before the fix.
- The queue never deploys older code by itself, so a rollback through GitHub Actions isn't
  possible; rollbacks are deliberately done in Cloudflare (or DNS), and are instant there.

## Non-critical steps after the Worker deploy

Two optional steps run after the Worker itself has deployed (owner decision 20 Dec 2026: warn,
don't hold):

- **Seed same-fare amendment test fixture:** only when someone runs the workflow by hand with that
  box ticked. Creates a test booking for checking the Manage Booking amendment flow.
- **Resend latest paid confirmation:** only when `scripts/trigger-resend-latest-paid.txt` says
  `RUN_RESEND=1` (currently 0). Re-sends the latest paid booking's confirmation email.

If either fails, the release still counts as deployed (no hold), the run shows a warning, and
#1208 gets a "Deployed with a warning" alert. The Worker deploy step itself is never allowed to
fail quietly. The read-only pending-checkout check already only warns.

## Adding a production workflow (for the Cloudflare migration)

```yaml
concurrency:
  group: production-release
  queue: max
```

Then copy the `gate` job and the deploy job's "Release re-check" steps from `deploy-pages.yml`,
make the build job `needs: gate` with `if: needs.gate.outputs.deploy == 'true'`, give every job
`timeout-minutes`, add the file name to `scripts/release/config.mjs` and its workflow name to
`release-status.yml`. `node scripts/check-release-queue.mjs` checks the shape (it runs with the
other `scripts/check-*` checks in `check-scripts`).

## Testing

- `node scripts/check-release-queue.mjs`: offline checks of every decision (normal, hold, recovery,
  re-run, abandoned deploy, superseded, rewritten branch, watchdog, legacy runs) and of the
  workflows' shape.
- `release-sandbox-*.yml`: the same scripts on throwaway `release-sandbox/**` branches with
  simulated deploys (no secrets, own queue group, never #1208; they report on the issue or PR in the
  `RELEASE_SANDBOX_ISSUE` repository variable, or nowhere if it isn't set). The commit
  message steers the test: `[sandbox-fail]`, `[sandbox-hang]`, `[sandbox-recover]`, `[sandbox-slow]`.

## Rolling it out

Merge only when no deploy is queued or running: the old runs use different queue groups
(`pages`, `cloudflare-worker`), so one still running would not wait for the first new-style run.
Older runs from before the gate count normally, except runs cancelled by the old
`cancel-in-progress`, which are ignored.

## Known limits

- GitHub documents first-in, first-out order but does not guarantee it; the superseded check
  covers that case.
- Over 100 waiting releases, GitHub cancels new ones (shown as "cancelled before it started").
- The audit reports; it cannot stop a merge. The repository has no branch protection (a personal
  account has no merge queue), and production deploy secrets are repository-wide, so a workflow
  on another branch could still use them (the old `cursor/*` branch workflows can). Moving the
  production secrets into a `production` environment limited to `main` would close that, and is a
  decision for Colin.
- Held runs show as failed (red) in Actions, and GitHub may email whoever merged.
- Optional steps after the Worker deploy (the test-fixture seeding and the email-resend trigger)
  can fail the run after a successful deploy, which holds the queue. That is deliberate (a failed
  run gets looked at), but those steps could be marked `continue-on-error` if Colin prefers.
- Status writers re-read and retry, so a lost row update is unlikely; status is informational and
  never affects a deploy.
