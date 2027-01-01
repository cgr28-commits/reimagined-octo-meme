# My Airport Taxi NI on Meta Ray-Ban Display

**Staging only. Every booking is invented. Nothing here connects to a live system, and merging it deploys nothing to production.**

Try it on a phone, no login needed:

- [Live staging test](https://matni-glasses-staging.my-airport-taxi-ni-staging.workers.dev/glasses/try/): the real app, server, pairing and permissions
- [Every feature](https://matni-glasses-staging.my-airport-taxi-ni-staging.workers.dev/glasses/simulator/): alerts, Smart Journey, driver steps and "what if" faults, pretend server

| Path | What it is |
| --- | --- |
| `src/app` | The glasses app: screens, swipe and pinch handling, refresh, privacy screen |
| `src/core` | Rules that run on the server: pairing, sessions, who sees what, the write lock |
| `worker` | The staging server: `index.ts` (public), `hub.ts` (pairing, settings, prepared summary), `reader.ts` (private, read only) |
| `staging`, `simulator` | The two test pages |
| `src/demo` | Invented bookings and a pretend server for the simulator |
| `docs` | [Feasibility](docs/FEASIBILITY.md), [architecture and cost](docs/ARCHITECTURE.md), [test report](docs/TEST-REPORT.md), screenshots |

```bash
npm ci
npm run typecheck && npm test
npm run dev:worker         # both Workers and the test pages at localhost:8799
npm run build && npm run build:simulator
CHROME_PATH=/usr/bin/google-chrome npm run test:browser
```

`.github/workflows/glasses-staging.yml` deploys to the staging account when this branch changes. It refuses to run if either Worker names the live store, email or a website address.

To remove staging completely, delete the Workers `matni-glasses-staging` and `matni-glasses-reader-staging` and the store `GLASSES_STAGING_BOOKINGS` from the staging account.

**Meta's own simulator** (laptop, Chrome): install the Meta Ray-Ban Display Simulator extension, run `npm run dev`, open the address it prints and click the extension.
