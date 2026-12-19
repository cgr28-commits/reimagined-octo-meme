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
| Detect process bypasses | `release-audit.yml` (every push to main, and daily) flags commits on main without a pull request, and merges with failing or unfinished checks. `release-status.yml` flags production-capable deploy workflows that ran from another branch. Report only, never blocks. |
| Safe recovery | Every deploy job has a time limit, so an abandoned deploy fails (and holds) instead of blocking the queue forever. Recovery: re-run the failed run ("Re-run all jobs"), or run the workflow on `main` with `release_override = recover`. Each deploy job re-checks just before deploying, so "Re-run failed jobs" on an old release can't put older code live. |
| Cloudflare migration, private repo | Nothing here depends on GitHub Pages: any production workflow joins by using the same group, the gate job and its file name in `RELEASE_WORKFLOWS`. Everything uses only the workflow token, so it works the same in a private repo. |
| Cost | Waiting in the queue uses no runner minutes. Added work is a gate job (~15 s) per deploy, a status job (~10 s) per finished deploy and a check (~30 s) per push: about 1 to 2 minutes per merge. |
| Approvals and checks kept | No deploy step, secret, environment, release check or approval rule changed. Merging still needs Colin's explicit approval. |

## Recovering from a release hold

A hold means a release failed (or ran past its time limit) and nothing more deploys until a
recovery release succeeds. The live site and Worker keep running the last successful release.

1. Read the failed run (linked from the alert on #1208) and fix the cause.
2. Recovery is a deploy, so it needs Colin's approval like any other.
3. Either **re-run** the failed run ("Re-run all jobs"), or run the held workflows on `main`:
   `gh workflow run deploy-worker.yml --ref main -f release_override=recover`, then the same for
   `deploy-pages.yml`. The first successful release clears the hold; waiting releases continue.

The site watchdog's emergency redeploy (`release_override=watchdog`) goes through a hold, because
a broken live site comes first.

## Adding a production workflow (for the Cloudflare migration)

```yaml
concurrency:
  group: production-release
  queue: max
```

Then copy the `gate` job from `deploy-pages.yml`, make the build job `needs: gate` with
`if: needs.gate.outputs.deploy == 'true'`, give every job `timeout-minutes`, and add the file name
to `RELEASE_WORKFLOWS` in **every** release workflow (and its name to `release-status.yml`).
`node scripts/check-release-queue.mjs` checks the shape.

## Testing

- `node scripts/check-release-queue.mjs`: offline checks of every decision (normal, hold, recovery,
  re-run, abandoned deploy, superseded, rewritten branch, watchdog, legacy runs) and of the
  workflows' shape.
- `release-sandbox-*.yml`: the same scripts on throwaway `release-sandbox/**` branches with
  simulated deploys (no secrets, own queue group, reports on the PR, never #1208). The commit
  message steers the test: `[sandbox-fail]`, `[sandbox-hang]`, `[sandbox-recover]`, `[sandbox-slow]`.

## Known limits

- GitHub documents first-in, first-out order but does not guarantee it; the superseded check
  covers that case.
- Over 100 waiting releases, GitHub cancels new ones (shown as "cancelled before it started").
- The audit reports; it cannot stop a merge. The repository has no branch protection (a personal
  account has no merge queue), and production deploy secrets are repository-wide, so any
  workflow on any branch could still use them. Moving them into a `production` environment
  limited to `main` would close that, and is a decision for Colin.
- Two status writers updating the same comment within about a second could lose one row's update;
  status is informational, and the deploy itself is unaffected.
