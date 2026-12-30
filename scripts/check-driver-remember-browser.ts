/**
 * Driver "Remember me" (PR #1300): real-browser checks, Chromium or WebKit (the iPhone Safari engine).
 *
 * Bundles the real Driver App page (/driver/) and Driver Portal page (/driver-portal/) with esbuild and
 * serves them from 127.0.0.1 beside the real Worker code (exchange, sign-out, driver accounts) on an
 * in-memory SQLite database and KV. Fictional data only; nothing reaches the live site or Worker.
 *
 * Checks:
 *   - the My Jobs link leaves the address bar, "Remember me" starts unticked
 *   - unticked keeps the session in sessionStorage only; ticked in localStorage only, and survives a reload
 *   - sign-out clears this phone at once and says whether the server confirmed it
 *   - session database down: sign-in refused with a retry message and nothing stored; sign-out says
 *     "couldn't confirm", and "Try again" confirms once the database is back (server session really ended)
 *   - Driver Portal: sign-in link needs a tap, unticked by default, ticked keeps the session, sign-out confirmed
 *   - privacy: no session token in any request URL, cookie or console message; links never stored
 *
 * Run: npx tsx scripts/check-driver-remember-browser.ts
 * Safari engine: DRIVER_REMEMBER_BROWSER=webkit npx tsx scripts/check-driver-remember-browser.ts
 * Chrome: DRIVER_REMEMBER_CHROME=/path/to/chrome. Prints SKIP and exits 0 when Playwright is missing.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import type { AddressInfo } from "node:net";
import { handleDriverAccountsRequest } from "../workers/addresses/src/driver-accounts";
import { handleDriverPortalExchangeRequest, handleDriverPortalSignOutRequest } from "../workers/addresses/src/driver-portal-handlers";
import { createDriverPortalLink, readDriverPortalSession, type SessionDb } from "../workers/addresses/src/driver-portal-session";

const root = process.cwd();
const require = createRequire(join(root, "package.json"));
const ENGINE = process.env.DRIVER_REMEMBER_BROWSER === "webkit" ? "webkit" : "chromium";
const shotsDir = join(root, "test-results", `driver-remember-${ENGINE}`);

function tryRequire<T>(name: string): T | null {
  try {
    return require(name) as T;
  } catch {
    return null;
  }
}
const esbuild = tryRequire<typeof import("esbuild")>("esbuild");
const playwright = tryRequire<typeof import("playwright")>("playwright");
if (!esbuild || !playwright) {
  console.log(`SKIP  driver remember browser checks — ${!playwright ? "playwright" : "esbuild"} is not installed.`);
  process.exit(0);
}

const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const APP_KEY = "matni-driver-portal-session";
const PORTAL_KEY = "matni-driver-account-session";

// ---- In-memory Worker ----------------------------------------------------------------------------
const kvMap = new Map<string, string>();
const kv = {
  async get(k: string, t?: string) {
    const v = kvMap.get(k);
    return v == null ? null : t === "json" ? JSON.parse(v) : v;
  },
  async put(k: string, v: string) {
    kvMap.set(k, v);
  },
  async delete(k: string) {
    kvMap.delete(k);
  },
} as unknown as KVNamespace;

const sqlite = new DatabaseSync(":memory:");
for (const f of ["0001_stage1_driver_accounts.sql", "0002_stage1_alerts_priority.sql", "0003_stage1_booking_review_items.sql", "0009_driver_app_sessions.sql"]) {
  sqlite.exec(readFileSync(join(root, "workers/addresses/migrations/driver-db", f), "utf8"));
}
const d1Down = { on: false };
function d1() {
  const make = (sql: string, values: unknown[] = []): Record<string, unknown> => ({
    bind: (...v: unknown[]) => make(sql, v),
    first: async () => {
      if (d1Down.on) throw new Error("D1 unavailable");
      return sqlite.prepare(sql).get(...(values as never[])) ?? null;
    },
    all: async () => {
      if (d1Down.on) throw new Error("D1 unavailable");
      return { results: sqlite.prepare(sql).all(...(values as never[])) };
    },
    run: async () => {
      if (d1Down.on) throw new Error("D1 unavailable");
      return sqlite.prepare(sql).run(...(values as never[]));
    },
    _run: () => sqlite.prepare(sql).run(...(values as never[])),
  });
  return {
    prepare: (sql: string) => make(sql),
    batch: async (statements: Array<{ _run(): unknown }>) => {
      if (d1Down.on) throw new Error("D1 unavailable");
      sqlite.exec("BEGIN");
      try {
        const out = statements.map((s) => s._run());
        sqlite.exec("COMMIT");
        return out;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
}
const db = d1();
let n = 0;
const deps = {
  checkBookingAssignment: async () => ({ found: false, cancelled: false, assignedToThisDriver: false, otherDriver: "" }),
  findUpcomingBookingsForDriver: async () => [],
  ownerAuthorized: (r: Request) => r.headers.get("X-Owner-Key") === "fictional-owner",
  corsHeaders: () => ({}),
  now: () => new Date(),
  randomToken: (p: string) => `${p}fictional${++n}x${Math.random().toString(36).slice(2)}`,
};
const portalEnv = { TRACKING_STORE: kv, DRIVER_DB: db };
const accountsEnv = { DRIVER_DB: db };

// ---- Pages -----------------------------------------------------------------------------------------
const outDir = mkdtempSync(join(tmpdir(), "driver-remember-"));
const MIME: Record<string, string> = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html", ".png": "image/png", ".svg": "image/svg+xml", ".jpg": "image/jpeg", ".webp": "image/webp" };

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

async function send(res: ServerResponse, response: Response) {
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const p = url.pathname;
    if (p === "/driver/" || p === "/driver-portal/") {
      const entry = p === "/driver/" ? "app" : "portal";
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(
        `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/static/${entry}.css"></head><body style="margin:0;background:#0B1F3A"><div id="root"></div><script type="module" src="/static/${entry}.js"></script></body></html>`,
      );
    }
    if (p.startsWith("/static/")) {
      const file = normalize(join(outDir, p.slice("/static/".length)));
      if (!file.startsWith(outDir) || !existsSync(file)) {
        res.writeHead(404);
        return res.end();
      }
      res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
      return res.end(readFileSync(file));
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers[k] = v;
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : await readBody(req);
    const request = new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers, body });
    if (p === "/driver/portal/exchange") return send(res, await handleDriverPortalExchangeRequest(request, portalEnv, null));
    if (p === "/driver/portal/sign-out") return send(res, await handleDriverPortalSignOutRequest(request, portalEnv, null));
    if (p.startsWith("/driver/")) {
      // Jobs, status etc. are outside this check: an empty answer keeps the signed-in page quiet.
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ jobs: [], pendingJobs: [], drivers: [] }));
    }
    const out = await handleDriverAccountsRequest(request, accountsEnv as never, deps as never);
    if (out) return send(res, out);
    res.writeHead(404, { "content-type": "application/json" });
    res.end("{}");
  } catch {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "harness error" }));
  }
});

async function main() {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  const entries: Record<string, string> = {
    app: `import { createRoot } from "react-dom/client";\nimport DriverPageClient from "@/app/driver/DriverPageClient";\ncreateRoot(document.getElementById("root")!).render(<DriverPageClient />);\n`,
    portal: `import { createRoot } from "react-dom/client";\nimport DriverPortalClient from "@/app/driver-portal/DriverPortalClient";\ncreateRoot(document.getElementById("root")!).render(<DriverPortalClient />);\n`,
  };
  for (const [name, code] of Object.entries(entries)) writeFileSync(join(outDir, `${name}.tsx`), code);
  await esbuild!.build({
    entryPoints: Object.keys(entries).map((name) => join(outDir, `${name}.tsx`)),
    bundle: true,
    outdir: outDir,
    format: "esm",
    platform: "browser",
    jsx: "automatic",
    tsconfig: join(root, "tsconfig.json"),
    nodePaths: [join(root, "node_modules")],
    loader: { ".png": "file", ".svg": "file", ".jpg": "file", ".webp": "file" },
    publicPath: "/static/",
    banner: { js: "var process = globalThis.process || { env: {} };" },
    define: { "process.env.NODE_ENV": '"production"', "process.env.NEXT_PUBLIC_BOOKINGS_API_URL": JSON.stringify(`${base}/bookings`) },
    logLevel: "error",
  });

  const launchOptions: Record<string, unknown> = {};
  if (ENGINE === "chromium") {
    const chrome = process.env.DRIVER_REMEMBER_CHROME;
    if (chrome) launchOptions.executablePath = chrome;
    launchOptions.args = ["--no-sandbox"];
  }
  const browser = await playwright![ENGINE].launch(launchOptions);
  mkdirSync(shotsDir, { recursive: true });
  const consoleLines: string[] = [];
  const requestUrls: string[] = [];
  const newPage = async () => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, userAgent: IPHONE_UA, deviceScaleFactor: 2 });
    const page = await context.newPage();
    page.on("console", (m) => consoleLines.push(m.text()));
    page.on("pageerror", (e) => consoleLines.push(`pageerror ${e.message}`));
    page.on("request", (r) => requestUrls.push(r.url()));
    return { context, page };
  };
  const storage = (page: import("playwright").Page, key: string) =>
    page.evaluate((k) => ({ local: localStorage.getItem(k), session: sessionStorage.getItem(k) }), key);
  const serverSession = (token: string) => readDriverPortalSession(kv, token, { db: db as unknown as SessionDb });
  const signOutButton = (page: import("playwright").Page) => page.getByRole("button", { name: /^Sign out/ }).first();

  try {
    // 1. Driver App, not ticked: sessionStorage only; link removed from the address bar.
    {
      const link = await createDriverPortalLink(kv, { profileKey: "fictional-driver", driverName: "Fictional" });
      const { context, page } = await newPage();
      await page.goto(`${base}/driver/?access=${encodeURIComponent(link)}`);
      const box = page.getByRole("checkbox", { name: /Remember me on this iPhone/ });
      await box.waitFor({ timeout: 30000 });
      assert.equal(new URL(page.url()).searchParams.has("access"), false, "link leaves the address bar");
      assert.equal(await box.isChecked(), false, "unticked by default");
      await page.screenshot({ path: join(shotsDir, "1-app-confirm.png") });
      await page.getByRole("button", { name: "Open my jobs" }).click();
      await signOutButton(page).waitFor({ timeout: 15000 });
      const st = await storage(page, APP_KEY);
      assert.ok(st.session?.startsWith("dps_"), "session kept for this tab");
      assert.equal(st.local, null, "nothing remembered");
      await context.close();
    }
    console.log(`OK  [${ENGINE}] Driver App unticked: this tab only, link out of the address bar`);

    // 2. Driver App, ticked: localStorage only; survives a reload; sign-out confirmed by the server.
    {
      const link = await createDriverPortalLink(kv, { profileKey: "fictional-driver", driverName: "Fictional" });
      const { context, page } = await newPage();
      await page.goto(`${base}/driver/?access=${encodeURIComponent(link)}`);
      await page.getByRole("checkbox", { name: /Remember me on this iPhone/ }).check();
      await page.getByRole("button", { name: "Open my jobs" }).click();
      await signOutButton(page).waitFor({ timeout: 15000 });
      const st = await storage(page, APP_KEY);
      assert.ok(st.local?.startsWith("dps_"), "remembered");
      assert.equal(st.session, null);
      const token = st.local!;
      await page.goto(`${base}/driver/`);
      await signOutButton(page).waitFor({ timeout: 15000 });
      assert.ok(await serverSession(token), "server session live");
      await signOutButton(page).click();
      const status = page.locator("[data-sign-out-status]");
      await page.waitForSelector('[data-sign-out-status="confirmed"]', { timeout: 15000 });
      assert.match((await status.textContent()) ?? "", /Signed out on this phone and on the server/);
      assert.deepEqual(await storage(page, APP_KEY), { local: null, session: null }, "phone forgets it");
      assert.equal(await serverSession(token), null, "server session ended");
      await page.screenshot({ path: join(shotsDir, "2-app-signed-out-confirmed.png") });
      await context.close();
    }
    console.log(`OK  [${ENGINE}] Driver App ticked: remembered across reloads, sign-out confirmed by the server`);

    // 3. Session database down: sign-in refused (nothing stored), sign-out unconfirmed, Try again confirms.
    {
      const link = await createDriverPortalLink(kv, { profileKey: "fictional-driver", driverName: "Fictional" });
      const { context, page } = await newPage();
      d1Down.on = true;
      await page.goto(`${base}/driver/?access=${encodeURIComponent(link)}`);
      await page.getByRole("checkbox", { name: /Remember me on this iPhone/ }).check();
      await page.getByRole("button", { name: "Open my jobs" }).click();
      await page.getByText(/couldn't sign you in just now/i).waitFor({ timeout: 15000 });
      assert.deepEqual(await storage(page, APP_KEY), { local: null, session: null }, "nothing stored when refused");
      d1Down.on = false;
      await page.getByRole("button", { name: "Open my jobs" }).click();
      await signOutButton(page).waitFor({ timeout: 15000 });
      const token = (await storage(page, APP_KEY)).local!;
      assert.ok(token?.startsWith("dps_"));
      d1Down.on = true;
      await signOutButton(page).click();
      await page.waitForSelector('[data-sign-out-status="unconfirmed"]', { timeout: 15000 });
      assert.deepEqual(await storage(page, APP_KEY), { local: null, session: null }, "phone forgets it even when the server can't confirm");
      await page.screenshot({ path: join(shotsDir, "3-app-signed-out-unconfirmed.png") });
      d1Down.on = false;
      assert.ok(await serverSession(token), "server session not yet ended: the page doesn't pretend otherwise");
      await page.getByRole("button", { name: "Try again" }).click();
      await page.waitForSelector('[data-sign-out-status="confirmed"]', { timeout: 15000 });
      assert.equal(await serverSession(token), null, "retry ended it on the server");
      await context.close();
    }
    console.log(`OK  [${ENGINE}] database down: sign-in refused, sign-out says unconfirmed, Try again confirms`);

    // 4. Driver Portal: link needs a tap, unticked by default, ticked keeps the session, sign-out confirmed.
    {
      const call = async (p: string, body: unknown, owner = true) => {
        const res = await handleDriverAccountsRequest(
          new Request(`http://127.0.0.1${p}`, { method: "POST", headers: { "content-type": "application/json", ...(owner ? { "X-Owner-Key": "fictional-owner" } : {}) }, body: JSON.stringify(body) }),
          accountsEnv as never,
          deps as never,
        );
        return (await res!.json()) as Record<string, string>;
      };
      const inv = await call("/owner/driver-accounts/invite", { name: "Fictional Driver", email: "fictional.driver@example.test", mobile: "07700 900123" });
      await call("/driver-portal/account/accept-invite", { token: inv.inviteToken, operatorName: "Fictional Cars", operatorLicenceNumber: "OP-FICTION", confirmOwnOperatorLicence: true }, false);
      const link = await call("/owner/driver-accounts/sign-in-link", { driverId: inv.driverId });
      const { context, page } = await newPage();
      await page.goto(`${base}/driver-portal/#signin=${encodeURIComponent(link.signInToken)}`);
      const box = page.getByRole("checkbox", { name: /Remember me on this iPhone/ });
      await box.waitFor({ timeout: 30000 });
      assert.equal(await box.isChecked(), false, "Driver Portal unticked by default");
      assert.deepEqual(await storage(page, PORTAL_KEY), { local: null, session: null }, "no sign-in before the tap");
      await box.check();
      await page.getByRole("button", { name: "Sign in" }).click();
      await signOutButton(page).waitFor({ timeout: 15000 });
      const st = await storage(page, PORTAL_KEY);
      assert.ok(st.local?.startsWith("dacc_"), "remembered");
      assert.equal(st.session, null);
      await signOutButton(page).click();
      await page.getByText(/signed out on this phone and on the server/i).waitFor({ timeout: 15000 });
      assert.deepEqual(await storage(page, PORTAL_KEY), { local: null, session: null });
      await page.screenshot({ path: join(shotsDir, "4-portal-signed-out.png") });
      await context.close();
    }
    console.log(`OK  [${ENGINE}] Driver Portal: tap to sign in, unticked by default, sign-out confirmed`);

    // 5. Privacy across all of the above.
    {
      const afterLoad = requestUrls.filter((u) => !u.includes("/driver/?access=") && !u.includes("/driver-portal/#"));
      assert.ok(!afterLoad.some((u) => /dps_|dacc_|dpl_|dsig_/.test(u)), "no token in any request URL");
      assert.ok(!consoleLines.some((l) => /dps_|dacc_|dpl_|dsig_/.test(l)), "no token in the console");
      assert.ok(!consoleLines.some((l) => l.startsWith("pageerror")), `no page errors: ${consoleLines.filter((l) => l.startsWith("pageerror")).join(" | ")}`);
    }
    console.log(`OK  [${ENGINE}] no token in URLs or console, no page errors`);
  } catch (error) {
    if (process.env.DRIVER_REMEMBER_DEBUG) console.log("console:", consoleLines.slice(-15).join("\n"));
    throw error;
  } finally {
    await browser.close();
    server.close();
    rmSync(outDir, { recursive: true, force: true });
  }
  console.log(`\ncheck-driver-remember-browser (${ENGINE}): all checks passed. Screenshots: ${shotsDir}`);
}

main().catch((error) => {
  console.error(error);
  server.close();
  process.exit(1);
});
