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
 *   - owner control: choose a saved driver, explicit confirm, clear result; that driver's phone is signed
 *     out on the server, another driver's isn't, and nothing else changes
 *   - privacy: no session token in any request URL, cookie or console message; links never stored
 * Pages are styled with the site's own Tailwind build when it compiles here (screenshots at phone and
 * desktop widths in test-results/driver-remember-<engine>/).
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
import {
  handleDriverPortalExchangeRequest,
  handleDriverPortalRememberKeyRequest,
  handleDriverPortalSignOutRequest,
  handleOwnerRevokeDriverAppSessionsRequest,
} from "../workers/addresses/src/driver-portal-handlers";
import { handleDriverVehicleProfilesRequest } from "../workers/addresses/src/driver-vehicle-handlers";
import { saveDriverVehicleProfile } from "../workers/addresses/src/driver-vehicle-store";
import { companyDriverKeyId } from "../workers/addresses/src/driver-auth";
import { handleDriverJobsRequest, handleDriverStatusRequest } from "../workers/addresses/src/tracking-handlers";
import { createDriverPortalLink, readDriverPortalSession, resolveAuthorizedSession, type SessionDb } from "../workers/addresses/src/driver-portal-session";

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
  async list({ prefix = "" }: { prefix?: string } = {}) {
    return { keys: [...kvMap.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true };
  },
} as unknown as KVNamespace;

const sqlite = new DatabaseSync(":memory:");
for (const f of ["0001_stage1_driver_accounts.sql", "0002_stage1_alerts_priority.sql", "0003_stage1_booking_review_items.sql", "0009_driver_app_sessions.sql"]) {
  sqlite.exec(readFileSync(join(root, "workers/addresses/migrations/driver-db", f), "utf8"));
}
const d1Down = { on: false };
/** Owner revoke answer for the ambiguous-response checks: normal, a dropped connection, or a 502 page. */
const revokeMode: { value: "normal" | "drop" | "bad-gateway" } = { value: "normal" };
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
const portalEnv = { TRACKING_STORE: kv, DRIVER_DB: db, OWNER_ACCESS_KEY: "fictional-owner", DRIVER_ACCESS_KEY: "fictional-company-driver-key" };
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
    if (p === "/driver/" || p === "/driver-portal/" || p === "/owner-preview/") {
      const entry = p === "/driver/" ? "app" : p === "/owner-preview/" ? "owner" : "portal";
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(
        `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/static/site.css"><link rel="stylesheet" href="/static/${entry}.css"></head><body style="margin:0;${entry === "app" ? "background:#0B1F3A" : ""}"><div id="root"></div><script type="module" src="/static/${entry}.js"></script></body></html>`,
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
    if (p === "/driver/portal/revoke-profile") {
      if (revokeMode.value === "drop" && req.method === "POST") return req.socket.destroy();
      if (revokeMode.value === "bad-gateway" && req.method === "POST") {
        res.writeHead(502, { "content-type": "text/html" });
        return res.end("<html>Bad gateway</html>");
      }
      return send(res, await handleOwnerRevokeDriverAppSessionsRequest(request, portalEnv, null));
    }
    if (p === "/driver/portal/remember-key") return send(res, await handleDriverPortalRememberKeyRequest(request, portalEnv, null));
    if (p === "/driver/status") return send(res, await handleDriverStatusRequest(request, portalEnv as never, null));
    // With an access key or a remembered device, the real jobs route decides who is signed in.
    if (p === "/driver/jobs" && (headers["x-driver-key"] || headers["x-driver-session"]?.startsWith("dps_k"))) return send(res, await handleDriverJobsRequest(request, portalEnv as never, null));
    if (p === "/driver/vehicle/profiles") return send(res, await handleDriverVehicleProfilesRequest(request, portalEnv as never, null));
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
    owner: `import { createRoot } from "react-dom/client";\nimport styles from "@/components/owner-mobile/OwnerMobile.module.css";\nimport OwnerDriversScreen from "@/components/owner-mobile/OwnerDriversScreen";\ncreateRoot(document.getElementById("root")!).render(<div className={styles.app}><OwnerDriversScreen ownerKey="fictional-owner" onBack={() => {}} onToast={() => {}} /></div>);\n`,
  };
  // The site's own Tailwind build, so screenshots look like the real pages (best effort: behaviour is
  // checked either way).
  let styled = false;
  try {
    const postcss = require("postcss") as typeof import("postcss");
    const tailwind = require("@tailwindcss/postcss") as (opts?: Record<string, unknown>) => import("postcss").AcceptedPlugin;
    const cssFile = join(root, "src/app/globals.css");
    const out = await postcss([tailwind({ base: root })]).process(readFileSync(cssFile, "utf8"), { from: cssFile });
    writeFileSync(join(outDir, "site.css"), out.css);
    styled = true;
  } catch (error) {
    writeFileSync(join(outDir, "site.css"), "");
    console.log(`note: site CSS not compiled here (${error instanceof Error ? error.message.split("\n")[0] : "unknown"}); pages are unstyled`);
  }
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

    // 5. Owner control: choose a saved driver, confirm, clear result; only that driver's phones end.
    {
      for (const [profileKey, displayName] of [["fictional-driver", "Fictional Driver"], ["second-driver", "Second Driver"]]) {
        await saveDriverVehicleProfile(kv, { profileKey, displayName, email: `${profileKey}@example.test`, make: "Test", model: "Saloon", colour: "Grey", registration: "TST 123", updatedAt: new Date().toISOString() } as never);
      }
      const { exchangeDriverPortalLink } = await import("../workers/addresses/src/driver-portal-session");
      const lost = (await exchangeDriverPortalLink(kv, await createDriverPortalLink(kv, { profileKey: "fictional-driver", driverName: "Fictional" }), { db: db as unknown as SessionDb, remember: true }))!;
      const other = (await exchangeDriverPortalLink(kv, await createDriverPortalLink(kv, { profileKey: "second-driver", driverName: "Second" }), { db: db as unknown as SessionDb, remember: true }))!;
      const kvBefore = JSON.stringify([...kvMap.entries()].filter(([k]) => !k.includes("portal")).sort());
      for (const width of [390, 1280]) {
        const { context, page } = await newPage();
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        await page.goto(`${base}/owner-preview/`);
        await page.locator("[data-my-jobs-phones]").click();
        await page.locator('[data-revoke-profile="fictional-driver"]').waitFor({ timeout: 15000 });
        assert.equal(await page.locator('[data-revoke-profile="driver"]').count(), 0, "roster names without a saved profile aren't offered");
        assert.equal(await page.locator('[data-revoke-profile="owner"]').count(), 0, "the owner isn't offered");
        await page.screenshot({ path: join(shotsDir, `5-owner-phones-${width}.png`), fullPage: true });
        await page.locator('[data-revoke-profile="fictional-driver"]').click();
        await page.locator("[data-revoke-confirm]").waitFor();
        assert.ok(await serverSession(lost.sessionToken), "nothing ends before the confirm");
        await page.screenshot({ path: join(shotsDir, `6-owner-confirm-${width}.png`), fullPage: true });
        if (width === 390) {
          await page.getByRole("button", { name: "Cancel" }).click();
          await page.locator('[data-revoke-profile="fictional-driver"]').waitFor();
          assert.ok(await serverSession(lost.sessionToken), "Cancel changes nothing");
        } else {
          await page.locator("[data-revoke-go]").click();
          await page.locator("[data-revoke-result]").waitFor({ timeout: 15000 });
          const text = (await page.locator('[data-revoke-result="done"]').textContent()) ?? "";
          assert.match(text, /Signed out \d+ active My Jobs sessions? for Fictional Driver\. Their jobs are unchanged\./);
          assert.match(text, /before this update can't be counted or signed out here/, "older sessions' limit shown in the result");
          assert.match(text, /sending a new link does not stop the old one/, "link limit shown in the result");
          await page.screenshot({ path: join(shotsDir, `7-owner-result-${width}.png`), fullPage: true });
        }
        await context.close();
      }
      assert.equal(await serverSession(lost.sessionToken), null, "that driver's remembered phone is signed out");

      // No clear answer from the server (dropped connection, then a 502 page): never claims success or
      // "nothing changed"; Try again works once the server answers.
      const lost2 = (await exchangeDriverPortalLink(kv, await createDriverPortalLink(kv, { profileKey: "fictional-driver", driverName: "Fictional" }), { db: db as unknown as SessionDb, remember: true }))!;
      for (const mode of ["drop", "bad-gateway"] as const) {
        const { context, page } = await newPage();
        await page.goto(`${base}/owner-preview/`);
        await page.locator("[data-my-jobs-phones]").click();
        await page.locator('[data-revoke-profile="fictional-driver"]').click();
        revokeMode.value = mode;
        await page.locator("[data-revoke-go]").click();
        await page.locator('[data-revoke-result="unconfirmed"]').waitFor({ timeout: 15000 });
        const text = (await page.locator('[data-revoke-result="unconfirmed"]').textContent()) ?? "";
        assert.match(text, /Couldn.t get confirmation from the server/);
        assert.doesNotMatch(text, /Nothing was changed|No sessions were ended|Signed out \d/, `${mode}: no false claim`);
        if (mode === "bad-gateway") await page.screenshot({ path: join(shotsDir, "7b-owner-unconfirmed-390.png"), fullPage: true });
        revokeMode.value = "normal";
        await page.locator("[data-revoke-retry]").click();
        await page.locator('[data-revoke-result="done"]').waitFor({ timeout: 15000 });
        await context.close();
      }
      assert.equal(await serverSession(lost2.sessionToken), null, "retry signed it out");

      // Refused before anything changed (the profile was removed after the list loaded): says so plainly.
      {
        const { context, page } = await newPage();
        await page.goto(`${base}/owner-preview/`);
        await page.locator("[data-my-jobs-phones]").click();
        await page.locator('[data-revoke-profile="second-driver"]').click();
        const saved = kvMap.get("driver:vehicle:second-driver");
        kvMap.delete("driver:vehicle:second-driver");
        await page.locator("[data-revoke-go]").click();
        await page.locator('[data-revoke-result="refused"]').waitFor({ timeout: 15000 });
        assert.match((await page.locator('[data-revoke-result="refused"]').textContent()) ?? "", /Not signed out: That driver profile wasn't found\. No sessions were ended\./);
        if (saved) kvMap.set("driver:vehicle:second-driver", saved);
        await context.close();
      }
      assert.ok(await serverSession(other.sessionToken), "another driver's phone is untouched");
      assert.equal(JSON.stringify([...kvMap.entries()].filter(([k]) => !k.includes("portal")).sort()), kvBefore, "jobs, profiles and links unchanged");
    }
    console.log(`OK  [${ENGINE}] owner control: confirm/Cancel, exact count with limits stated, unconfirmed answers + retry, refused, only that driver signed out`);

    // 6. Phone and desktop screenshots of the driver sign-in screens.
    for (const width of [390, 1280]) {
      const { context, page } = await newPage();
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      const link = await createDriverPortalLink(kv, { profileKey: "fictional-driver", driverName: "Fictional" });
      await page.goto(`${base}/driver/?access=${encodeURIComponent(link)}`);
      await page.getByRole("checkbox", { name: /Remember me on this iPhone/ }).waitFor({ timeout: 30000 });
      await page.getByRole("heading", { name: "Open My Jobs" }).scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(shotsDir, `8-app-sign-in-${width}.png`) });
      await context.close();
    }

    // 6b. The company access key screen (#1471): unticked as before, ticked swaps the key for a session, owner key refused.
    {
      const { exchangeDriverPortalLink } = await import("../workers/addresses/src/driver-portal-session");
      const KEY = "fictional-company-driver-key";
      const everything = (page: import("playwright").Page) => page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]));
      const keySession = async (token: string) =>
        (await resolveAuthorizedSession(new Request("http://127.0.0.1/", { headers: { "X-Driver-Session": token } }), portalEnv as never)).authorized;
      const open = async (key: string, tick: boolean) => {
        const made = await newPage();
        await made.page.goto(`${base}/driver/`);
        const box = made.page.getByRole("checkbox", { name: /Remember me on this device/ });
        await box.waitFor({ timeout: 30000 });
        assert.equal(await box.isChecked(), false, "unticked by default");
        if (tick) await box.check();
        await made.page.locator("#owner-access-key").fill(key);
        return made;
      };
      const go = (page: import("playwright").Page) => page.getByRole("button", { name: "Open with access key" }).click();

      for (const [width, height] of [[320, 640], [360, 740], [390, 844], [430, 932], [820, 1180], [1280, 800]]) {
        const { context, page } = await open("", false);
        await page.setViewportSize({ width, height });
        if (width === 390) {
          // Text enlarged by half, as someone may have their phone set.
          await page.getByRole("checkbox", { name: /Remember me on this device/ }).check();
          await page.addStyleTag({ content: "html{font-size:24px!important}" });
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "enlarged text: no sideways scrolling");
          await page.screenshot({ path: join(shotsDir, "9-key-large-text-390.png"), fullPage: true });
          await page.evaluate(() => document.querySelectorAll("style").forEach((s) => s.textContent?.includes("24px!important") && s.remove()));
          await page.getByRole("checkbox", { name: /Remember me on this device/ }).uncheck();
        }
        for (const ticked of [false, true]) {
          if (ticked) await page.getByRole("checkbox", { name: /Remember me on this device/ }).check();
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${width}: no sideways scrolling`);
          await page.screenshot({ path: join(shotsDir, `9-key-${ticked ? "ticked" : "unticked"}-${width}.png`), fullPage: true });
        }
        await context.close();
      }

      // Not ticked: exactly as before, this tab only.
      {
        const { context, page } = await open(KEY, false);
        await go(page);
        await signOutButton(page).waitFor({ timeout: 15000 });
        assert.deepEqual(await storage(page, APP_KEY), { local: null, session: null });
        assert.equal(await page.evaluate(() => localStorage.length && JSON.stringify({ ...localStorage }).includes("fictional-company")), 0 as never, "nothing kept beyond this tab");
        assert.equal(await page.evaluate(() => sessionStorage.getItem("matni-driver-key")), KEY);
        await context.close();
      }

      // Ticked: a session is kept and the key is nowhere. Closing the browser and coming back stays signed in.
      {
        const { context, page } = await open(KEY, true);
        await go(page);
        await signOutButton(page).waitFor({ timeout: 15000 });
        const token = (await storage(page, APP_KEY)).local!;
        assert.match(token, /^dps_k[0-9a-f]{48}$/);
        assert.ok(!(await everything(page)).includes(KEY), "the key isn't stored");
        assert.equal(await page.evaluate((k) => document.documentElement.outerHTML.includes(k), KEY), false, "or left on the page");
        const saved = await context.storageState();
        await context.close();
        const again = await browser.newContext({ viewport: { width: 390, height: 844 }, userAgent: IPHONE_UA, storageState: saved });
        const back = await again.newPage();
        await back.goto(`${base}/driver/`);
        await signOutButton(back).waitFor({ timeout: 15000 });
        await back.screenshot({ path: join(shotsDir, "10-key-remembered-390.png") });
        assert.ok(await keySession(token));
        await signOutButton(back).click();
        await back.waitForSelector('[data-sign-out-status="confirmed"]', { timeout: 15000 });
        assert.equal(await keySession(token), false, "ended on the server");
        assert.deepEqual(await storage(back, APP_KEY), { local: null, session: null });
        await back.reload();
        await back.getByRole("checkbox", { name: /Remember me on this device/ }).waitFor({ timeout: 15000 });
        await again.close();
      }

      // Wrong key, then the database down: nothing kept, and a plain message.
      {
        const { context, page } = await open("fictional-wrong-key", true);
        await go(page);
        await page.locator("p.text-red-100").waitFor({ timeout: 15000 });
        assert.ok(!(await everything(page)).includes("fictional-wrong-key"));
        await page.locator("#owner-access-key").fill(KEY);
        d1Down.on = true;
        await go(page);
        await page.getByText(/can't be remembered just now/).waitFor({ timeout: 15000 });
        d1Down.on = false;
        assert.ok(!(await everything(page)).includes(KEY), "a refusal keeps nothing");
        assert.deepEqual(await storage(page, APP_KEY), { local: null, session: null });
        await context.close();
      }

      // An owner key works for this visit as it always has, but is never remembered here.
      {
        const before = sqlite.prepare("SELECT COUNT(*) AS n FROM driver_app_sessions").get()!.n;
        const { context, page } = await open("fictional-owner", true);
        await go(page);
        await page.locator("[data-owner-key-note]").waitFor({ timeout: 15000 });
        assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM driver_app_sessions").get()!.n, before);
        assert.equal(await page.evaluate(() => JSON.stringify({ ...localStorage }).includes("fictional-owner")), false);
        await page.screenshot({ path: join(shotsDir, "11-owner-key-note-390.png") });
        await context.close();
      }

      // The owner signs every remembered device out; a device then says so instead of showing jobs.
      {
        const { context, page } = await open(KEY, true);
        await go(page);
        await signOutButton(page).waitFor({ timeout: 15000 });
        const token = (await storage(page, APP_KEY)).local!;
        const other = (await exchangeDriverPortalLink(kv, await createDriverPortalLink(kv, { profileKey: "second-driver", driverName: "Second" }), { db: db as unknown as SessionDb, remember: true }))!;
        const owner = await newPage();
        await owner.page.goto(`${base}/owner-preview/`);
        await owner.page.locator("[data-my-jobs-phones]").click();
        await owner.page.locator("[data-revoke-company-key]").click();
        await owner.page.screenshot({ path: join(shotsDir, "12-owner-company-key-390.png"), fullPage: true });
        await owner.page.locator("[data-revoke-go]").click();
        const done = owner.page.locator('[data-revoke-result="done"]');
        await done.waitFor({ timeout: 15000 });
        assert.match((await done.textContent()) ?? "", /Signed out 1 device remembered with the company access key\. Jobs are unchanged\..*sign these devices out first/);
        await owner.context.close();
        assert.equal(await keySession(token), false);
        assert.ok(await serverSession(other.sessionToken), "drivers' own phones stay signed in");
        await page.reload();
        await page.getByText(/Your sign-in has ended or couldn't be checked/).waitFor({ timeout: 15000 });
        await context.close();
      }
      assert.ok(await companyDriverKeyId(portalEnv));
    }
    console.log(`OK  [${ENGINE}] company access key: opt-in, key never kept, survives a restart, owner key refused, owner can sign devices out`);

    // 7. Privacy across all of the above.
    {
      const afterLoad = requestUrls.filter((u) => !u.includes("/driver/?access=") && !u.includes("/driver-portal/#"));
      assert.ok(!afterLoad.some((u) => /dps_|dacc_|dpl_|dsig_|fictional-company|fictional-owner/.test(u)), "no token or key in any request URL");
      assert.ok(!consoleLines.some((l) => /dps_|dacc_|dpl_|dsig_|fictional-company|fictional-owner/.test(l)), "no token or key in the console");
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
  console.log(`\ncheck-driver-remember-browser (${ENGINE}): all checks passed${styled ? "" : " (unstyled)"}. Screenshots: ${shotsDir}`);
}

main().catch((error) => {
  console.error(error);
  server.close();
  process.exit(1);
});
