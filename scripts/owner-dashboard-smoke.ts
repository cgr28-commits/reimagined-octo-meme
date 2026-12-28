/**
 * The whole Owner Dashboard, signed in, in a real browser: menus, jobs, requests, enquiries and the
 * availability controls, in the phone layout and the classic layout.
 *
 * Isolated. The static build is served from this machine and talks to the real Worker code running
 * inside this script, with an in-memory store, invented customers and an invented owner key. The
 * Worker's own outgoing calls and every browser request to another address are refused and counted.
 * Nothing live can be read or changed from here.
 *
 *   NEXT_PUBLIC_BOOKINGS_API_URL=http://dashboard-smoke.test:3199/worker/bookings \
 *   NEXT_PUBLIC_ADDRESSES_API_URL=http://dashboard-smoke.test:3199/worker/addresses npm run build
 *   SMOKE_PLAYWRIGHT=/path/to/playwright SMOKE_CHROME=/usr/bin/google-chrome npx tsx scripts/owner-dashboard-smoke.ts
 *
 * SMOKE_OUT_DIR=<another build> runs the same steps against that build, to compare with main.
 */
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { addDaysYmd } from "../shared/upcoming-jobs";
import { formatLondonLocalFromInstant } from "../shared/smart-availability";
import { defaultOwnerPricingSettings } from "../shared/owner-pricing-config";
import worker from "../workers/addresses/src/index";
import { createBookingJobFromSubmission } from "../workers/addresses/src/booking-job-handlers";
import { savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { createShortNoticeRequest } from "../workers/addresses/src/short-notice-handlers";
import { getSmartOpsState } from "../workers/addresses/src/smart-ops-store";
import { fictionalCustomer } from "./fixtures/fictional-customers";
import { faintText } from "./readable-text.mjs";

const PORT = Number(process.env.SMOKE_PORT || 3199);
const HOST = "dashboard-smoke.test";
const SITE = `http://${HOST}:${PORT}`;
const ROOT = path.resolve(process.env.SMOKE_OUT_DIR || "out");
const SHOTS = process.env.SMOKE_SHOTS || "/tmp/owner-dashboard-smoke";
const OWNER = "isolated-owner-key";
mkdirSync(SHOTS, { recursive: true });

let failed = 0;
let passed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${detail ? ` (${detail.slice(0, 260)})` : ""}`);
};
const squash = (text: string | null | undefined) => String(text ?? "").replace(/\s+/g, " ").trim();

/* ---------------------------------------------------------------- the store, with invented bookings */
const data = new Map<string, string>();
const store = {
  async get(key: string, type?: string | { type?: string }) {
    const raw = data.get(key) ?? null;
    return raw !== null && (typeof type === "string" ? type : type?.type) === "json" ? JSON.parse(raw) : raw;
  },
  async put(key: string, value: string) {
    data.set(key, String(value));
  },
  async delete(key: string) {
    data.delete(key);
  },
  async list({ prefix = "" }: { prefix?: string } = {}) {
    return { keys: [...data.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true, cursor: "" };
  },
} as unknown as KVNamespace;
const env = { TRACKING_STORE: store, OWNER_ACCESS_KEY: OWNER, PUBLIC_SITE_ORIGIN: SITE } as never;

const today = formatLondonLocalFromInstant(new Date()).slice(0, 10);
const tomorrow = addDaysYmd(today, 1);
const [jobToday, jobTomorrow, asking, enquiring] = [0, 1, 2, 3].map((i) => fictionalCustomer(i)) as [ReturnType<typeof fictionalCustomer>, ReturnType<typeof fictionalCustomer>, ReturnType<typeof fictionalCustomer>, ReturnType<typeof fictionalCustomer>];

async function seed() {
  data.clear();
  const pricing = defaultOwnerPricingSettings();
  pricing.version = 2;
  await store.put("owner:pricing-settings", JSON.stringify(pricing));
  await store.put("booking:settings", JSON.stringify({ unavailablePeriods: [], minimumBookingNoticeHours: 2, minimumShortNoticeLeadHours: 1 }));
  for (const [person, date, time] of [[jobToday, today, "23:55"], [jobTomorrow, tomorrow, "09:15"]] as const) {
    await savePaidBookingRecord(store, {
      paymentReference: person.paymentReference, customerReference: person.bookingReference, createdAt: new Date().toISOString(), status: "confirmed", paymentStatus: "paid",
      paymentMethod: "FULL_ONLINE", amount: 60, originalAmount: 60, amountPaidLabel: "£60.00", customerName: person.name, customerEmail: person.email, mobileNumber: person.mobile,
      pickupLabel: person.address, dropoffLabel: "Belfast International Airport", tripLabel: "Airport drop-off", tripDate: date, tripTime: time, returnJourney: false, passengers: 2, suitcases: 1,
      vehicle: "Standard Saloon (1–4 passengers)", calendarEventIds: [],
    } as never);
  }
  const booking = (person: typeof asking, time: string) => ({
    customerName: person.name, customerEmail: person.email, mobileNumber: person.mobile, pickupLabel: person.address, dropoffLabel: "Belfast City Airport", tripLabel: "Airport drop-off",
    tripDate: tomorrow, tripTime: time, returnJourney: false, passengers: 1, suitcases: 1, vehicle: "Standard Saloon (1–4 passengers)", termsAcceptedAt: new Date().toISOString(),
  });
  // Asked while the notice was 48 hours, so tomorrow's pickup is a request whatever time this runs. Then his usual two.
  const settings = (await store.get("booking:settings", "json")) as object;
  await store.put("booking:settings", JSON.stringify({ ...settings, minimumBookingNoticeHours: 48 }));
  await createShortNoticeRequest({ store, booking: booking(asking, "11:00") as never, amount: 45 });
  await store.put("booking:settings", JSON.stringify(settings));
  await createBookingJobFromSubmission(store, { bookingReference: enquiring.bookingReference, kind: "quote" as never, booking: booking(enquiring, "15:00") });
}

/* ---------------------------------------------------------------- one address for the site and the Worker */
const workerErrors: string[] = [];
/** These keep their records in databases this isolated run does not have. They must answer "not set up" and the screen must cope. */
const NOT_SET_UP_HERE = ["GET /owner/christmas-video/stats", "GET /owner/promo", "GET /owner/bespoke-quotes"];
const notSetUp = new Set<string>();
const notFound = new Set<string>();
const outgoing = new Set<string>();
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  outgoing.add(url.hostname);
  throw new Error(`Outgoing call refused by the isolated run: ${url.hostname}`);
}) as typeof fetch;

const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp", ".woff2": "font/woff2", ".json": "application/json", ".webmanifest": "application/manifest+json", ".txt": "text/plain" };
const server = createServer((req, res) => {
  void (async () => {
    const url = new URL(req.url ?? "/", SITE);
    if (url.pathname.startsWith("/worker/")) {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) if (typeof value === "string" && key !== "host" && key !== "connection") headers.set(key, value);
      const route = `${req.method} ${url.pathname.slice(7)}`;
      try {
        const answer = await worker.fetch(
          new Request(`https://isolated-worker.test${url.pathname.slice(7)}${url.search}`, { method: req.method, headers, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) }),
          env, { waitUntil: (p: Promise<unknown>) => void p.catch(() => undefined), passThroughOnException() {} } as never,
        );
        if (answer.status === 503 && NOT_SET_UP_HERE.includes(route)) notSetUp.add(route);
        else if (answer.status >= 500) workerErrors.push(`${route} ${answer.status}`);
        if (answer.status === 404) notFound.add(route);
        const out: Record<string, string> = {};
        answer.headers.forEach((value, key) => (out[key] = value));
        res.writeHead(answer.status, out);
        res.end(Buffer.from(await answer.arrayBuffer()));
      } catch (error) {
        workerErrors.push(`${route} threw ${error instanceof Error ? error.message : error}`);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Isolated Worker error" }));
      }
      return;
    }
    let file = path.join(ROOT, decodeURIComponent(url.pathname));
    if (!file.startsWith(ROOT)) return void res.writeHead(403).end();
    if (existsSync(file) && statSync(file).isDirectory()) file = path.join(file, "index.html");
    if (!existsSync(file)) return void res.writeHead(404).end();
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream" });
    res.end(readFileSync(file));
  })();
});

/* ---------------------------------------------------------------- the run */
async function main() {
  if (!existsSync(path.join(ROOT, "owner/index.html"))) throw new Error(`No build in ${ROOT}`);
  await seed();
  await new Promise<void>((resolve) => server.listen(PORT, "127.0.0.1", resolve));
  const { chromium } = createRequire(import.meta.url)(process.env.SMOKE_PLAYWRIGHT || "playwright");
  const browser = await chromium.launch({
    ...(process.env.SMOKE_CHROME ? { executablePath: process.env.SMOKE_CHROME } : {}),
    args: [`--host-resolver-rules=MAP ${HOST} 127.0.0.1`, "--disable-background-networking", "--disable-component-update", "--disable-sync", "--no-first-run"],
  });
  const STATUS = "[data-owner-availability-status]";
  const CARD = "[data-owner-live-availability]";
  try {
    for (const device of [
      { name: "phone", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
      { name: "tablet", viewport: { width: 820, height: 1180 }, isMobile: true, hasTouch: true },
      { name: "laptop", viewport: { width: 1280, height: 900 }, isMobile: false, hasTouch: false },
    ]) {
      await seed();
      const context = await browser.newContext({ viewport: device.viewport, isMobile: device.isMobile, hasTouch: device.hasTouch, serviceWorkers: "block" });
      const page = await context.newPage();
      page.setDefaultTimeout(12_000);
      // tsx names functions through a helper that does not exist inside the page.
      await page.addInitScript({ content: "window.__name = (fn) => fn;" });
      const errors: string[] = [];
      const outside = new Set<string>();
      page.on("pageerror", (error: Error) => errors.push(error.message));
      page.on("dialog", (dialog: { accept(): Promise<void> }) => void dialog.accept());
      await page.route("**/*", (route: { request(): { url(): string }; continue(): Promise<void>; abort(): Promise<void> }) => {
        const url = route.request().url();
        if (url.startsWith(SITE) || url.startsWith("data:") || url.startsWith("blob:")) return route.continue();
        outside.add(new URL(url).hostname);
        return route.abort();
      });
      const settle = async () => {
        await page.waitForLoadState("networkidle").catch(() => undefined);
        await page.waitForTimeout(250);
      };
      const text = async (selector = "body") => squash(await page.locator(selector).first().innerText());
      const noOverflow = async () => (await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 1;
      const step = async (name: string, run: () => Promise<boolean | string>) => {
        const before = errors.length;
        try {
          const result = await run();
          check(`${device.name} · ${name}`, result !== false && errors.length === before, typeof result === "string" ? result : errors.slice(before).join(" | "));
        } catch (error) {
          check(`${device.name} · ${name}`, false, error instanceof Error ? squash(error.message) : String(error));
        }
      };
      const readable = async (selector: string) => {
        const read = (await page.evaluate(faintText, selector)) as { looked: number; faint: string[] };
        if (read.looked < 3 || read.faint.length) throw new Error(`too faint to read: ${read.faint.join(", ") || "nothing found"}`);
      };
      const rulesInStore = async () => (await getSmartOpsState(store)).rules.filter((rule) => rule.enabled).length;

      /* Sign-in, then the classic layout: Jobs, Past, Availability, More and every tool under it. */
      await page.goto(`${SITE}/owner/?ui=classic`, { waitUntil: "networkidle" });
      await step("a wrong key is refused", async () => {
        await page.locator('input[type="password"]').first().fill("not-the-key");
        await page.locator('input[type="password"]').first().press("Enter");
        await settle();
        return (await page.locator("#owner-tool-tab-jobs").count()) === 0;
      });
      await step("the right key opens the dashboard on Jobs", async () => {
        await page.locator('input[type="password"]').first().fill(OWNER);
        await page.locator('input[type="password"]').first().press("Enter");
        await page.locator("#owner-tool-panel-jobs").waitFor();
        await settle();
        return true;
      });
      await step("Jobs shows the status card above today's job", async () => {
        const card = await page.locator(CARD).boundingBox();
        const job = page.getByText(jobToday.name).first();
        await job.waitFor();
        const row = await job.boundingBox();
        await page.screenshot({ path: `${SHOTS}/${device.name}-jobs.png` });
        return (await page.locator(CARD).getAttribute("data-availability-state")) === "available" && !!card && !!row && row.y > card.y + card.height && (await noOverflow()) ? `card ${Math.round(card.height)}px tall, first job starts at ${Math.round(row.y + (await page.evaluate(() => window.scrollY)))}px` : false;
      });
      await step("tomorrow's job is on the calendar", async () => {
        const day = page.locator('#owner-tool-panel-jobs input[type="date"]').first();
        await day.fill(tomorrow);
        await page.getByText(jobTomorrow.name).first().waitFor();
        await day.fill(today);
        return true;
      });
      await step("the keyboard opens Availability from the Jobs card", async () => {
        await page.getByRole("button", { name: "Open availability" }).focus();
        await page.keyboard.press("Enter");
        await page.locator(STATUS).waitFor();
        return true;
      });
      const press = async (label: string) => {
        await page.getByRole("button", { name: label, exact: true }).click();
        await settle();
      };
      for (const label of ["1 hour", "2 hours", "4 hours", "Rest of today"]) {
        await step(`“${label}” saves a block, shows it, and “Available now” clears it`, async () => {
          await press(label);
          await page.locator(`${STATUS}:not([data-availability-state="available"])`).waitFor();
          const saved = await rulesInStore();
          const shown = await text(`${STATUS} [data-vehicle="saloon"]`);
          await press("Available now");
          await page.locator(`${STATUS}[data-availability-state="available"]`).waitFor();
          return saved === 1 && /unavailable|Instant bookings blocked/i.test(shown) && shown;
        });
      }
      await step("a block shows the same on Jobs, and is still there after a reload", async () => {
        await press("Rest of today");
        const onPage = (await text(`${STATUS} [data-owner-vehicle-availability]`)).replace(/ until .*?(?= Estate| 7-Seater|$)/g, "");
        await page.locator("#owner-tool-tab-jobs").click();
        await page.locator(`${CARD}:not([data-availability-state="available"])`).waitFor();
        await page.reload({ waitUntil: "networkidle" });
        await page.locator(`${CARD}:not([data-availability-state="available"])`).waitFor();
        const card = await text(CARD);
        await page.screenshot({ path: `${SHOTS}/${device.name}-jobs-blocked.png` });
        await readable(CARD);
        await page.locator(CARD).click();
        await page.locator(STATUS).waitFor();
        await settle();
        await press("Available now");
        return onPage.length > 0 && !/AVAILABLE NOW/.test(card) && (await rulesInStore()) === 0 && card;
      });
      await step("“Until…” opens its picker", async () => {
        await press("Until…");
        await page.locator("[data-owner-until-picker]").waitFor();
        return noOverflow();
      });
      await step("Past opens", async () => {
        await page.locator("#owner-tool-tab-past").click();
        await settle();
        return (await text("main")).length > 40;
      });
      await page.locator("#owner-tool-tab-more").click();
      const tools: string[] = await page.locator("#owner-tool-panel-more button > span:first-child").allInnerTexts();
      check(`${device.name} · More lists its tools`, tools.length >= 20, `${tools.length} tools`);
      for (const tool of tools) {
        await step(`More → ${tool}`, async () => {
          const more = page.locator("#owner-tool-panel-more");
          if (!(await more.count())) await page.locator("#owner-tool-tab-more").click();
          await more.getByRole("button").filter({ has: page.getByText(tool, { exact: true }) }).first().click();
          await settle();
          const shown = await text("main");
          const expected = tool === "Requests" ? asking.name : tool === "Enquiries" ? enquiring.name : null;
          const ok = shown.length > 40 && !/Application error/i.test(shown) && (!expected || shown.includes(expected)) && (await noOverflow());
          if (!ok) await page.screenshot({ path: `${SHOTS}/${device.name}-classic-${tool.replace(/\W+/g, "-")}.png` });
          await page.locator("#owner-tool-tab-jobs").click({ timeout: 2500 }).catch(async () => {
            await page.goto(`${SITE}/owner/?ui=classic`, { waitUntil: "networkidle" });
          });
          return ok || shown.slice(0, 160) === "" ? ok : false;
        });
      }

      /* The phone layout he uses: Home, Bookings, Inbox, Customers, More. */
      await page.goto(`${SITE}/owner/?ui=mobile`, { waitUntil: "networkidle" });
      for (const [tab, expected] of [["home", ""], ["bookings", jobToday.name], ["inbox", ""], ["customers", jobToday.name], ["more", "Availability"]] as const) {
        await step(`phone layout → ${tab}`, async () => {
          await page.locator(`[data-owner-mobile-nav="${tab}"]`).click();
          await settle();
          if (expected) await page.getByText(expected).first().waitFor();
          await page.screenshot({ path: `${SHOTS}/${device.name}-mobile-${tab}.png` });
          return noOverflow();
        });
      }
      for (const [label, selector, expected] of [
        ["Availability", STATUS, ""], ["Short-notice requests", "main", asking.name], ["Website requests & quotes", "main", enquiring.name], ["Past jobs", "main", ""], ["Fares & pricing", "main", ""],
      ] as const) {
        await step(`phone layout → More → ${label}, and Back`, async () => {
          await page.locator('[data-owner-mobile-nav="more"]').click();
          await page.getByText(label, { exact: true }).first().click();
          await page.locator(selector).first().waitFor();
          await settle();
          if (expected) await page.getByText(expected).first().waitFor();
          if (label === "Availability") {
            await press("Rest of today");
            await page.locator(`${STATUS}:not([data-availability-state="available"])`).waitFor();
            await page.evaluate(() => window.scrollTo(0, 0));
            await page.screenshot({ path: `${SHOTS}/${device.name}-mobile-availability.png` });
            await readable(STATUS);
            await press("Available now");
          }
          const fits = await noOverflow();
          await page.getByRole("button", { name: "Back", exact: true }).first().click();
          await page.locator('[data-owner-mobile-nav="home"]').waitFor();
          return fits;
        });
      }
      check(`${device.name} · no page errors`, errors.length === 0, [...new Set(errors)].join(" | "));
      console.log(`     ${device.name}: requests the browser was not allowed to make: ${[...outside].join(", ") || "none"}`);
      await context.close();
    }
  } finally {
    await browser.close();
    server.close();
  }
  check("the Worker answered without a server error", workerErrors.length === 0, [...new Set(workerErrors)].join(" | "));
  console.log(`     Not exercised with data, because their databases are not part of this run: ${[...notSetUp].join(", ") || "none"}`);
  console.log(`     Worker addresses that answered "not found": ${[...notFound].join(", ") || "none"}`);
  console.log(`     Outgoing calls the Worker was not allowed to make: ${[...outgoing].join(", ") || "none"}`);
  console.log(`\n${passed} passed, ${failed} failed.`);
  process.exit(failed ? 1 : 0);
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
