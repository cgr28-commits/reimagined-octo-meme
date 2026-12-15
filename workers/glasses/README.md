# My Airport Taxi NI on Meta Ray-Ban Display

Phase 1 prototype. **Every booking is invented. Nothing here connects to a live system, and no production workflow builds or deploys this folder.**

| Path | What it is |
| --- | --- |
| `src/app` | The glasses app: screens, swipe and pinch handling, refresh, privacy screen |
| `src/core` | Rules that belong on the server: pairing, sessions, who sees what, the write lock |
| `src/demo` | Invented bookings and a pretend server that runs inside the browser tab |
| `simulator` | Phone and computer preview with gesture controls and "what if" scenarios |
| `docs` | [Feasibility](docs/FEASIBILITY.md), [architecture](docs/ARCHITECTURE.md), [test report](docs/TEST-REPORT.md), screenshots |

```bash
npm ci
npm run dev                # the app at 600 x 600, arrow keys + Enter; browser Back = Back gesture
npm run typecheck && npm test
npm run build && npm run build:simulator
CHROME_PATH=/usr/bin/google-chrome npm run test:browser
```

`dist-simulator/index.html` is one self-contained file that opens on any phone or computer.

**Meta's own simulator** (laptop, Chrome): install the Meta Ray-Ban Display Simulator extension, run `npm run dev`, open the address it prints and click the extension.

Why it sits in `workers/`: like `workers/tours`, it is a separate app that the website build ignores (`tsconfig.json` excludes `workers`) and that `deploy-worker.yml` does not watch. No existing file was changed to add it.
