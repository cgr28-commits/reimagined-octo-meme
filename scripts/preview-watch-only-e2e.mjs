#!/usr/bin/env node
/**
 * Shared reservations in WATCH-ONLY mode (PR #1204) on the ISOLATED staging Worker, Stripe TEST mode.
 * Review branch only (never merged). Fictional customers; no live booking, payment or record is touched.
 *
 * One run deploys the same Worker code four times to the staging Worker, changing one setting each time:
 *   1. reservations OFF        how the live site behaves today: the baseline for prices and booking behaviour
 *   2. WATCH-ONLY ("shadow")   exactly what PR #1204 sets on the live Worker
 *   3. watch-only with the reservation ledger FAILING (its binding answers every call with an error)
 *   4. watch-only again        staging is left in the PR #1204 state with a working ledger
 *
 * Checked in watch-only mode:
 *   - prices identical to the baseline; payment pages keep today's lifetime; the website journey is unchanged
 *   - no Smart Journey offer can be made and the offers switch cannot be turned on
 *   - bookings for a time that is already taken still get a payment page, can be paid and are confirmed
 *   - what the owner is told when a paid booking clashes (a real push notification, read by a test device)
 *   - several customers booking the same time in the same second
 *   - a cancellation, and customer amendments (to a free time and to a taken time)
 *   - the ledger failing: bookings, payments and amendments carry on, and the records catch up afterwards
 *
 * Safety (same rules as preview-smart-journey-e2e.mjs):
 *  - refuses any Worker except the isolated staging Worker; refuses unless it reports Stripe TEST keys;
 *  - only Stripe's published test card is ever typed; customers are plus-addresses of the staging tester inbox;
 *  - the website is built against the staging Worker and served on this machine; requests for the live
 *    website's address are answered from that local build, and the live Worker is blocked outright;
 *  - no secret, address or token is printed.
 *
 * Needs: PREVIEW_WORKER_URL, PREVIEW_OWNER_KEY, PREVIEW_TESTER_EMAIL, CLOUDFLARE_API_TOKEN (staging),
 *        WO_CONFIG_OFF / WO_CONFIG_SHADOW / WO_CONFIG_BROKEN (wrangler configs), the built site in ./out.
 */
import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import http from "node:http";
import { appendFileSync, mkdirSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

const STAGING_WORKER = /^https:\/\/reimagined-octo-meme-bespoke-preview\.[a-z0-9-]+\.workers\.dev$/;
const LIVE_SITE = "https://www.myairporttaxini.co.uk";
const LIVE_WORKER = "https://reimagined-octo-meme.cgr28.workers.dev";
const TEST_CARD = { number: "4242424242424242", expiry: "1234", cvc: "123", postcode: "BT1 5GS" };
// Lisburn → Newry: no airport in either name, so the address can never be read as Belfast City Airport.
// Real places (looked up through the staging Worker's address search), because the payment step re-checks
// the route from the place IDs and never trusts coordinates sent by the browser.
let CITY = { label: "Market Square, Lisburn" };
let NEWRY = { label: "Hill Street, Newry" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isoDate = (daysAhead) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + daysAhead * 86_400_000));
class Stop extends Error {}

const WORKER = (process.env.PREVIEW_WORKER_URL || "").replace(/\/+$/, "");
const SITE_ORIGIN = (process.env.PREVIEW_SITE_ORIGIN || "https://matni-bespoke-preview.pages.dev").replace(/\/+$/, "");
const OWNER_KEY = (process.env.PREVIEW_OWNER_KEY || "").trim();
const TESTER = (process.env.PREVIEW_TESTER_EMAIL || "").split(",")[0].trim().toLowerCase();
const OUT_DIR = path.resolve(process.env.SITE_OUT_DIR || "out");
const SHOTS = path.resolve(process.env.SJ_SHOTS || "shots/watch-only");
// A fresh day each run (changes every run), so a previous run's still-open payment page or test booking
// (which the reservation system rightly protects) never blocks this one.
// Three consecutive test days with nothing on them yet (chosen at the start of the run, see pickTestDays):
// earlier runs' paid bookings and drives stay in staging and are rightly protected.
const startedAt = Date.now();

const results = [];
const secrets = [OWNER_KEY, TESTER].filter((s) => s.length >= 4);
const safe = (t) => secrets.reduce((a, s) => a.split(s).join("***"), String(t)).replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]");
const record = (name, outcome, detail = "") => {
  results.push({ name, outcome, detail: safe(detail) });
  console.log(`${outcome.padEnd(10)} ${name}${detail ? ` — ${safe(detail)}` : ""}`);
};
const need = (c, m) => {
  if (!c) throw new Stop(m);
};

async function api(method, route, { body, owner, noOrigin } = {}) {
  const headers = noOrigin ? { Accept: "application/json" } : { Accept: "application/json", Origin: SITE_ORIGIN };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (owner) headers["X-Owner-Key"] = OWNER_KEY;
  const r = await fetch(`${WORKER}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: r.status, json };
}

function startStaticServer(root) {
  const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".ico": "image/x-icon", ".woff2": "font/woff2", ".txt": "text/plain" };
  const server = http.createServer(async (req, res) => {
    try {
      let rel = decodeURIComponent(new URL(req.url || "/", "http://127.0.0.1").pathname);
      if (rel.endsWith("/")) rel += "index.html";
      let file = path.join(root, rel);
      if (file !== root && !file.startsWith(root + path.sep)) return res.writeHead(403).end();
      let info = await stat(file).catch(() => null);
      if (info?.isDirectory()) {
        file = path.join(file, "index.html");
        info = await stat(file).catch(() => null);
      }
      if (!info) {
        res.writeHead(404, { "Content-Type": types[".html"] });
        return res.end(await readFile(path.join(root, "404.html")).catch(() => "Not found"));
      }
      res.writeHead(200, { "Content-Type": types[path.extname(file).toLowerCase()] || "application/octet-stream", "Cache-Control": "no-store" });
      res.end(await readFile(file));
    } catch {
      res.writeHead(500).end();
    }
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, origin: `http://127.0.0.1:${server.address().port}` })));
}

const NUMBER_FIELD = 'input[name="number"], #Field-numberInput, input[autocomplete="cc-number"]';
const isStripeFrame = (f) => /^https:\/\/([a-z0-9-]+\.)*stripe\.com\//.test(f.url());
async function findCardFrame(page) {
  const deadline = Date.now() + 60_000;
  let openedCard = false;
  while (Date.now() < deadline) {
    for (const frame of page.frames()) {
      if (!isStripeFrame(frame)) continue;
      const field = frame.locator(NUMBER_FIELD).first();
      if ((await field.count().catch(() => 0)) > 0 && (await field.isVisible().catch(() => false))) return frame;
    }
    if (!openedCard && Date.now() > deadline - 50_000) {
      for (const frame of page.frames()) {
        if (!isStripeFrame(frame) || !/elements-inner-payment/.test(frame.url())) continue;
        // The sandbox may recognise the tester inbox as a Link customer and offer its saved card.
        // The journey always pays with Stripe's test card instead: choose "another way" / "Card".
        const option = frame
          .locator('[data-testid="card"], [data-testid="card-accordion-item-button"], #card-tab, button[value="card"], [role="button"][aria-label^="Card" i], [role="tab"][aria-label^="Card" i]')
          .or(frame.getByRole("button", { name: /pay another way|use (a )?different|another (card|payment)|new card|other payment|log ?out|not you/i }))
          .or(frame.getByText(/^(pay another way|use a different (card|payment method)|card|not you\?)$/i))
          .first();
        if ((await option.count().catch(() => 0)) > 0 && (await option.isVisible().catch(() => false))) {
          await option.click({ timeout: 3000 }).catch(() => undefined);
          openedCard = true;
          await sleep(1500);
        }
      }
    }
    await sleep(500);
  }
  return null;
}
async function describeFrames(page) {
  const lines = [];
  for (const frame of page.frames()) {
    let where = "";
    try {
      const url = new URL(frame.url());
      where = `${url.origin}${url.pathname}`.slice(0, 90);
    } catch {
      where = frame.url().slice(0, 60);
    }
    if (!isStripeFrame(frame)) {
      lines.push(`- ${where}`);
      continue;
    }
    const controls = await frame
      .evaluate(() =>
        Array.from(document.querySelectorAll("input, select, button, a, [role=button], [role=tab], [role=link], [role=radio]"))
          .slice(0, 40)
          .map((el) => {
            const attr = (name) => el.getAttribute(name);
            const visible = el instanceof HTMLElement && el.offsetParent !== null;
            return [el.tagName.toLowerCase(), attr("name") && `name=${attr("name")}`, el.id && `id=${el.id}`, attr("type") && `type=${attr("type")}`, attr("data-testid") && `testid=${attr("data-testid")}`, attr("aria-label") && `label=${String(attr("aria-label")).slice(0, 40)}`, attr("value") && el.tagName === "BUTTON" && `value=${attr("value")}`, visible ? "visible" : "hidden"]
              .filter(Boolean)
              .join(" ");
          }),
      )
      .catch(() => []);
    const words = /elements-inner-payment|elements-inner-express/.test(where)
      ? await frame.evaluate(() => (document.body?.innerText || "").replace(/\s+/g, " ").replace(/\S+@\S+/g, "[email]").slice(0, 400)).catch(() => "")
      : "";
    lines.push(`- ${where}${controls.length ? `\n    ${controls.join("\n    ")}` : " (no controls)"}${words ? `\n    text: ${words}` : ""}`);
  }
  return lines.join("\n").slice(0, 6000);
}
async function typeInto(frame, selector, value) {
  const field = frame.locator(selector).first();
  await field.waitFor({ state: "visible", timeout: 20_000 });
  await field.click();
  await field.pressSequentially(value, { delay: 40 });
}

/** A browser whose every request stays on this machine or goes to the staging Worker / Stripe test mode. */
async function newContext(browser, server, device) {
  const context = await browser.newContext({ ...device, locale: "en-GB", timezoneId: "Europe/London" });
  await context.addInitScript(() => {
    try {
      window.localStorage.setItem("matni-cookie-consent-v1", "rejected");
    } catch {
      /* ignore */
    }
  });
  const seen = { payments: [], confirms: [] };
  await context.route(`${LIVE_WORKER}/**`, (route) => {
    console.log("LIVE-WORKER-BLOCKED", new URL(route.request().url()).pathname);
    return route.abort();
  });
  await context.route(`${WORKER}/**`, async (route) => {
    const request = route.request();
    const origin = request.headers().origin || server.origin;
    const cors = { "access-control-allow-origin": origin, "access-control-allow-headers": request.headers()["access-control-request-headers"] || "content-type", "access-control-allow-methods": "GET,POST,OPTIONS" };
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const sent = request.headers();
    const headers = { Accept: sent.accept || "application/json", Origin: SITE_ORIGIN, Referer: `${SITE_ORIGIN}/` };
    if (sent["content-type"]) headers["Content-Type"] = sent["content-type"];
    const body = request.postDataBuffer();
    if (request.method() === "POST" && /\/payments$/.test(new URL(request.url()).pathname)) {
      try {
        seen.payments.push(JSON.parse(body.toString()));
      } catch {
        /* ignore */
      }
    }
    try {
      const upstream = await fetch(request.url(), { method: request.method(), headers, body: body && body.length ? body : undefined });
      const upstreamText = await upstream.text();
      if (/\/payments\/confirm$/.test(new URL(request.url()).pathname)) {
        // Kept for the booking's reference only; never printed.
        try {
          seen.confirms.push({ status: upstream.status, json: JSON.parse(upstreamText) });
        } catch {
          seen.confirms.push({ status: upstream.status, json: null });
        }
      }
      return route.fulfill({ status: upstream.status, headers: { "content-type": upstream.headers.get("content-type") || "application/json", "cache-control": "no-store", ...cors }, body: upstreamText });
    } catch {
      return route.abort();
    }
  });
  // No backup emails from the test browser (staging cannot send mail; the Worker already reported it).
  for (const mail of ["https://api.web3forms.com/**", "https://formsubmit.co/**"]) await context.route(mail, (route) => route.abort());
  // The live website's address (payment page, return page) is answered from the local staging build.
  for (const live of [`${LIVE_SITE}/**`, "https://myairporttaxini.co.uk/**"]) {
    await context.route(live, async (route) => {
      const u = new URL(route.request().url());
      const local = await fetch(`${server.origin}${u.pathname}${u.search}`);
      return route.fulfill({ status: local.status, headers: { "content-type": local.headers.get("content-type") || "text/html" }, body: Buffer.from(await local.arrayBuffer()) });
    });
  }
  return { context, seen };
}

async function payOnCardPage(page) {
  await page.locator("[data-stripe-pay]").first().waitFor({ state: "attached", timeout: 45_000 });
  const pay = page.getByRole("button", { name: /^Pay\b/ });
  try {
    await pay.waitFor({ state: "visible", timeout: 60_000 });
  } catch {
    await page.screenshot({ path: `${SHOTS}/card-page-not-ready.png`, fullPage: true }).catch(() => undefined);
    const state = await page.locator("[data-stripe-pay]").first().getAttribute("data-stripe-pay").catch(() => "unknown");
    const alert = await page.locator('[role="alert"]').first().innerText().catch(() => "");
    const text = (await page.locator("main").first().innerText().catch(() => "")).replace(/\s+/g, " ").replace(/\S+@\S+/g, "[email]").slice(0, 300);
    throw new Stop(`the card page did not become ready (state: ${state}${alert ? `, message: ${alert.slice(0, 160)}` : ""}; page: ${text}; url: ${page.url().replace(/checkout=[^&]+/, "checkout=…")})`);
  }
  const label = (await pay.innerText()).trim();
  const card = await findCardFrame(page);
  need(card, `Stripe's card fields were not found. Frames seen:\n${await describeFrames(page)}`);
  await typeInto(card, NUMBER_FIELD, TEST_CARD.number);
  await typeInto(card, 'input[name="expiry"], #Field-expiryInput, input[autocomplete="cc-exp"]', TEST_CARD.expiry);
  await typeInto(card, 'input[name="cvc"], #Field-cvcInput, input[autocomplete="cc-csc"]', TEST_CARD.cvc);
  const country = card.locator('select[name="country"], #Field-countryInput').first();
  if (await country.count()) await country.selectOption("GB").catch(() => undefined);
  const postcode = card.locator('input[name="postalCode"], #Field-postalCodeInput').first();
  if (await postcode.isVisible().catch(() => false)) await postcode.pressSequentially(TEST_CARD.postcode, { delay: 40 }).catch(() => undefined);
  await pay.click();
  return label;
}

// ───────────────────────────────────────────────────────────────── watch-only review: new code

const run = promisify(execFile);
const HOUR = 3_600_000;
const WRANGLER_DIR = path.resolve("workers/addresses");
const CONFIGS = { off: process.env.WO_CONFIG_OFF || "", shadow: process.env.WO_CONFIG_SHADOW || "", broken: process.env.WO_CONFIG_BROKEN || "" };
const CLASH_TITLE = "Check this booking's time";
const round2 = (n) => Math.round(n * 100) / 100;
const londonTime = (ms) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(ms));

/** Deploys the same Worker code with one of the three staging configs. Output is never printed (it lists settings). */
async function deploy(which) {
  let stdout = "";
  try {
    ({ stdout } = await run("npx", ["wrangler", "deploy", "-c", CONFIGS[which]], { cwd: WRANGLER_DIR, timeout: 300_000, maxBuffer: 64 * 1024 * 1024 }));
  } catch (error) {
    const text = `${error?.stderr ?? ""}`.replace(/\s+/g, " ").slice(-300);
    throw new Stop(`the "${which}" deploy failed: ${text || (error instanceof Error ? error.message.slice(0, 200) : "unknown error")}`);
  }
  const url = (stdout.match(/https:\/\/reimagined-octo-meme-bespoke-preview\.[a-z0-9-]+\.workers\.dev/) || [])[0];
  need(url === WORKER, `the "${which}" deploy did not report the staging Worker`);
}

/** Live Worker log (staging). Only "[reservations] …" lines are ever read out of it. */
function startTail(which) {
  const child = spawn("npx", ["wrangler", "tail", "-c", CONFIGS[which], "--format", "json"], { cwd: WRANGLER_DIR, stdio: ["ignore", "pipe", "ignore"] });
  const tail = { child, text: "" };
  child.stdout.on("data", (d) => {
    tail.text += d.toString();
  });
  child.on("error", () => undefined);
  return tail;
}
const stopTail = (tail) => {
  try {
    tail?.child.kill("SIGTERM");
  } catch {
    /* ignore */
  }
};
const reservationLogs = (tail, from = 0) => (tail ? [...tail.text.slice(from).matchAll(/\[reservations\] [^"\\]{0,300}/g)].map((m) => m[0]) : []);

/** After a deploy the old and new versions can both answer for a few seconds: wait for six answers in a row from the new one. */
async function waitFor(what, fn, ms = 180_000) {
  const end = Date.now() + ms;
  let streak = 0;
  while (Date.now() < end) {
    let ok = false;
    try {
      ok = Boolean(await fn());
    } catch {
      ok = false;
    }
    streak = ok ? streak + 1 : 0;
    if (streak >= 6) return;
    await sleep(1500);
  }
  throw new Stop(`timed out waiting for ${what}`);
}
const modeNow = async () => (await api("GET", "/owner/reservations/activation", { owner: true })).json?.mode;
const ledgerStatus = async (day) => (await api("GET", `/owner/reservations?from=${day}&to=${day}`, { owner: true })).status;
async function claimsOn(day) {
  let r = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    r = await api("GET", `/owner/reservations?from=${day}&to=${day}`, { owner: true });
    if (r.status === 200) return r.json?.reservations ?? [];
    await sleep(2500);
  }
  throw new Stop(`the owner's ledger view for ${day}: HTTP ${r?.status}`);
}

/**
 * A stand-in for the owner's phone: a real Web Push subscription (Mozilla's push service, one of the
 * services the Worker accepts), so the notifications the Worker sends can be received and read here.
 */
class PushDevice {
  constructor() {
    this.messages = [];
    this.endpoint = "";
  }
  connect(protocols, vapidPublicKey) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("the push service did not answer in 25 s")), 25_000);
      const done = (fn, value) => {
        clearTimeout(timer);
        fn(value);
      };
      const ws = protocols ? new WebSocket("wss://push.services.mozilla.com/", protocols) : new WebSocket("wss://push.services.mozilla.com/");
      this.ws = ws;
      this.closed = false;
      this.seen = [];
      ws.addEventListener("open", () => ws.send(JSON.stringify({ messageType: "hello", use_webpush: true, broadcasts: {} })));
      ws.addEventListener("error", () => done(reject, new Error("could not connect to the push service")));
      ws.addEventListener("close", () => {
        this.closed = true;
      });
      ws.addEventListener("message", (event) => {
        let m;
        try {
          m = JSON.parse(String(event.data));
        } catch {
          this.seen.push("unreadable");
          return;
        }
        this.seen.push(String(m.messageType ?? "?"));
        if (m.messageType === "hello") {
          if (m.status !== 200) return done(reject, new Error(`push service hello answered ${m.status}`));
          ws.send(JSON.stringify({ messageType: "register", channelID: this.channelID, ...(vapidPublicKey ? { key: vapidPublicKey } : {}) }));
        } else if (m.messageType === "register") {
          if (m.status !== 200 || !m.pushEndpoint) return done(reject, new Error(`push service register answered ${m.status}`));
          this.endpoint = String(m.pushEndpoint);
          done(resolve);
        } else if (m.messageType === "notification") {
          let notice = null;
          try {
            notice = JSON.parse(this.decrypt(String(m.data || "")));
          } catch {
            notice = null;
          }
          this.messages.push({ atMs: Date.now(), notice });
          try {
            ws.send(JSON.stringify({ messageType: "ack", updates: [{ channelID: m.channelID, version: m.version, code: 100 }] }));
          } catch {
            /* ignore */
          }
        }
      });
    });
  }
  async start(vapidPublicKey) {
    this.ecdh = crypto.createECDH("prime256v1");
    this.ecdh.generateKeys();
    this.auth = crypto.randomBytes(16);
    this.channelID = crypto.randomUUID();
    this.keys = { p256dh: this.ecdh.getPublicKey().toString("base64url"), auth: this.auth.toString("base64url") };
    try {
      await this.connect(["push-notification"], vapidPublicKey);
    } catch {
      try {
        this.ws?.close();
      } catch {
        /* ignore */
      }
      await this.connect(null, vapidPublicKey);
    }
  }
  /** RFC 8291 (aes128gcm): the same scheme a phone's browser uses. */
  decrypt(data) {
    const buf = Buffer.from(data, "base64url");
    const salt = buf.subarray(0, 16);
    const idLen = buf[20];
    const senderKey = buf.subarray(21, 21 + idLen);
    const sealed = buf.subarray(21 + idLen);
    const shared = this.ecdh.computeSecret(senderKey);
    const info = Buffer.concat([Buffer.from("WebPush: info\0"), this.ecdh.getPublicKey(), senderKey]);
    const ikm = Buffer.from(crypto.hkdfSync("sha256", shared, this.auth, info, 32));
    const key = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
    const nonce = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
    const opener = crypto.createDecipheriv("aes-128-gcm", key, nonce);
    opener.setAuthTag(sealed.subarray(sealed.length - 16));
    const plain = Buffer.concat([opener.update(sealed.subarray(0, sealed.length - 16)), opener.final()]);
    let end = plain.length;
    while (end > 0 && plain[end - 1] === 0) end--;
    if (end > 0 && (plain[end - 1] === 2 || plain[end - 1] === 1)) end--;
    return plain.subarray(0, end).toString("utf8");
  }
  since(ms) {
    return this.messages.filter((m) => m.atMs >= ms).map((m) => m.notice ?? { title: "(unreadable)", body: "" });
  }
  stop() {
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
  }
}

async function main() {
  let server = null;
  let browser = null;
  let device = null;
  let tail = null;
  let phoneModel = null;
  const cleanup = { journeys: [] };
  let customerNo = 0;
  const [tUser, tDomain] = TESTER.split("@");
  const nextEmail = () => `${tUser}+wo${++customerNo}@${tDomain}`;
  let EXTRAS = 0;
  let T = null;

  const quoteBody = (day, time, o = {}) => ({ pickupAddress: CITY.label, dropoffAddress: NEWRY.label, pickupLat: CITY.lat, pickupLng: CITY.lng, dropoffLat: NEWRY.lat, dropoffLng: NEWRY.lng, pickupPlaceId: CITY.placeId, dropoffPlaceId: NEWRY.placeId, returnJourney: false, journeyMode: "one-way", outboundDate: day, outboundTime: time, passengers: 2, suitcases: 1, quoteProtocol: "optional-terminal-access-v4", ...o });
  const quoteBodyReverse = (day, time) => ({ ...quoteBody(day, time), pickupAddress: NEWRY.label, dropoffAddress: CITY.label, pickupLat: NEWRY.lat, pickupLng: NEWRY.lng, dropoffLat: CITY.lat, dropoffLng: CITY.lng, pickupPlaceId: NEWRY.placeId, dropoffPlaceId: CITY.placeId });
  const quoteFor = async (day, time) => {
    const q = await api("POST", "/quote/calculate", { body: quoteBody(day, time) });
    need(q.status === 200 && q.json?.ok && typeof q.json.quoteReceipt === "string", `quote for ${day} ${time}: HTTP ${q.status} ${q.json?.reason ?? ""} ${q.json?.message ?? ""}`);
    return q.json;
  };

  /** A new customer asks for a payment page through the API, exactly as the website does (the browser's own request is the template). */
  const openPage = async (day, time, label) => {
    const email = nextEmail();
    const q = await quoteFor(day, time);
    // A separate person with their own quote and phone. (The site closes a customer's EARLIER unpaid page when the
    // same quote or the same customer starts a new payment; sharing the template's quote id would trigger that here.)
    const own = { quoteTransactionId: `wo-${crypto.randomUUID()}`, ...(T.booking.mobileNumber ? { mobileNumber: `07700900${String(100 + customerNo)}` } : {}) };
    const build = (accepted) => ({
      ...T,
      ...(T.quoteTransactionId ? { quoteTransactionId: own.quoteTransactionId } : {}),
      pickupPlaceId: CITY.placeId,
      dropoffPlaceId: NEWRY.placeId,
      smartJourneyOffer: undefined,
      quoteReceipt: q.quoteReceipt,
      amount: q.amount,
      acceptedFinalAmountGbp: accepted,
      booking: { ...T.booking, pickupLabel: CITY.label, dropoffLabel: NEWRY.label, passengers: 2, suitcases: 1, tripDate: day, tripTime: time, customerName: `Watch-only Test ${label}`, customerEmail: email, ...own },
    });
    let accepted = round2(Math.round(q.amount) + EXTRAS);
    let r = await api("POST", "/payments", { body: build(accepted) });
    if (r.status === 409 && r.json?.code === "fare_mismatch" && Number.isFinite(Number(r.json.serverAmountGbp))) {
      accepted = Number(r.json.serverAmountGbp);
      r = await api("POST", "/payments", { body: build(accepted) });
    }
    const ok = r.status === 200 && /^cs_test_/.test(String(r.json?.checkoutId));
    const request = r.status === 200 && !ok && r.json?.shortNotice === true;
    const kind = ok ? "payment page" : request ? "request for the owner's decision, no payment page" : `HTTP ${r.status} ${r.json?.code ?? ""}`.trim();
    const why = request ? [r.json?.blockingPeriodLabel || (r.json?.blockingPeriodId ? "an unavailable period" : ""), r.json?.underMinimumNotice ? "under minimum notice" : "", Array.isArray(r.json?.holdReasons) && r.json.holdReasons.length ? `reasons: ${r.json.holdReasons.join(", ")}` : "", r.json?.cardHoldUrl ? "card hold offered" : "no card hold"].filter(Boolean).join("; ") : "";
    return { ok, request, kind, why: String(why).slice(0, 160), status: r.status, code: r.json?.code ?? "", error: String(r.json?.error ?? "").slice(0, 140), checkoutId: ok ? r.json.checkoutId : "", amount: r.json?.amount ?? null, email, label, quote: q.amount };
  };
  const describe = (p) => (p.ok ? `payment page created (£${p.amount})` : p.request ? `${p.kind}${p.why ? ` (${p.why})` : ""}` : `HTTP ${p.status} ${p.code} ${p.error}`);
  const amend = async (paymentReference, customerEmail, change) => {
    const r = await api("POST", "/paid-bookings/amend-schedule", { body: { paymentReference, customerEmail, ...change } });
    return { status: r.status, accepted: r.status === 200 && r.json?.ok === true && r.json?.preview !== true, farePreserved: r.json?.farePreserved === true, reason: String(r.json?.reason ?? r.json?.error ?? "").slice(0, 140) };
  };
  const amendText = (a) => (a ? (a.accepted ? `accepted${a.farePreserved ? ", fare unchanged" : ""}` : `not accepted (HTTP ${a.status} ${a.reason})`) : "not run");
  const pageStatus = async (checkoutId) => {
    const r = await api("GET", `/payments/stripe-session?checkout=${encodeURIComponent(checkoutId)}`);
    return r.status === 200 ? String(r.json?.status ?? "") : `HTTP ${r.status} ${String(r.json?.status ?? r.json?.code ?? "")}`;
  };

  /** Pays an existing payment page with Stripe's test card in a phone-sized browser and waits for the confirmation page. */
  const payPage = async (checkoutId, tag) => {
    const { context, seen } = await newContext(browser, server, phoneModel);
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    try {
      await page.goto(`${LIVE_SITE}/pay/card/?checkout=${encodeURIComponent(checkoutId)}`);
      const label = await payOnCardPage(page);
      await page.waitForURL(/booking-confirmed/, { timeout: 90_000 });
      await page.getByRole("heading", { name: /Thank You for Your Booking/i }).waitFor({ timeout: 60_000 });
      const text = await page.locator("main").innerText();
      for (let i = 0; i < 20 && !seen.confirms.some((c) => c.json?.paymentReference); i++) await sleep(500);
      const confirm = seen.confirms.find((c) => c.json?.paymentReference)?.json ?? null;
      return { ok: true, label, text, paymentReference: String(confirm?.paymentReference ?? "") };
    } catch (error) {
      await page.screenshot({ path: `${SHOTS}/${tag}-failed.png`, fullPage: true }).catch(() => undefined);
      return { ok: false, error: error instanceof Error ? error.message.slice(0, 400) : String(error), paymentReference: "" };
    } finally {
      await context.close().catch(() => undefined);
    }
  };

  /** The whole customer journey on the website: quote, booking form, pay with the test card, confirmation. */
  const websiteJourney = async ({ day, time, name, email, tag }) => {
    const { context, seen } = await newContext(browser, server, phoneModel);
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    try {
      await page.goto(`${LIVE_SITE}/`, { waitUntil: "load" });
      for (const [id, text, pick] of [["pickup", "Market Square Lisburn", /Lisburn/i], ["dropoff", "Hill Street Newry", /Newry/i]]) {
        const input = page.locator("#" + id);
        await input.fill(text);
        const listbox = await input.getAttribute("aria-controls");
        await page.locator(`[id="${listbox}"]`).getByRole("button").filter({ hasText: pick }).first().click();
      }
      const { setQuoteCount } = await import("./playwright-quote-count.mjs");
      await setQuoteCount(page, "passengers", 2);
      await setQuoteCount(page, "suitcases", 1);
      await page.locator("#date").fill(day);
      await page.locator("#time").fill(time);
      await page.getByRole("button", { name: /Get My Fixed Price/ }).last().click();
      await page.getByRole("button", { name: /Continue (?:with|to booking)|BOOK THIS TRANSFER/i }).first().waitFor({ timeout: 60_000 });
      const next = page.getByRole("button", { name: /Continue to booking/i }).first();
      await next.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await next.click();
      await page.locator("#name").waitFor();
      const full = page.locator("form").filter({ has: page.locator("#name") }).getByRole("button", { name: /Pay in Full Online/ });
      if (await full.count()) await full.first().click();
      const payBtn = page.getByRole("button", { name: /Pay £.*Confirm Booking/ }).first();
      await payBtn.waitFor({ timeout: 30_000 });
      // Give an offer card every chance to appear (on a server that allows offers it shows within a few seconds).
      await sleep(7000);
      const offerCards = await page.locator("[data-smart-journey-offer]").count();
      const shown = Number((await payBtn.innerText()).match(/£([\d.]+)/)[1]);
      await page.locator("#name").fill(name);
      await page.locator("#mobile").fill("07700900123");
      await page.locator("#email").fill(email);
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      const ack = page.getByRole("checkbox", { name: "I confirm the updated price." });
      if (await ack.count()) await ack.check();
      await payBtn.click();
      await page.waitForURL(/\/pay\/card\//, { timeout: 60_000 });
      const sent = seen.payments.at(-1);
      need(sent && typeof sent === "object", "the browser's payment request was not seen");
      const checkoutId = new URL(page.url()).searchParams.get("checkout") || "";
      need(/^cs_test_/.test(checkoutId), "the payment page is not a Stripe TEST session");
      const label = await payOnCardPage(page);
      await page.waitForURL(/booking-confirmed/, { timeout: 90_000 });
      await page.getByRole("heading", { name: /Thank You for Your Booking/i }).waitFor({ timeout: 60_000 });
      const text = await page.locator("main").innerText();
      for (let i = 0; i < 20 && !seen.confirms.some((c) => c.json?.paymentReference); i++) await sleep(500);
      const confirm = seen.confirms.find((c) => c.json?.paymentReference)?.json ?? null;
      return { ok: true, offerCards, shown, sent, checkoutId, label, text, paymentReference: String(confirm?.paymentReference ?? ""), email };
    } catch (error) {
      await page.screenshot({ path: `${SHOTS}/${tag}-failed.png`, fullPage: true }).catch(() => undefined);
      return { ok: false, error: error instanceof Error ? error.message.slice(0, 500) : String(error) };
    } finally {
      await context.close().catch(() => undefined);
    }
  };

  /** Notifications the test device received since a moment (waits a little for delivery). Null when no device is attached. */
  const alertsSince = async (sinceMs, waitMs = 12_000) => {
    if (!device || device.closed) return null;
    await sleep(waitMs);
    return device.closed ? null : device.since(sinceMs);
  };
  const clash = (list) => (list ?? []).filter((n) => n?.title === CLASH_TITLE);
  const told = (list) => (list === null ? "test device not available" : list.length ? list.map((n) => `"${n.title}"${n.title === CLASH_TITLE ? ` (${String(n.body || "").replace(/^\S+\s*/, "").slice(0, 80)})` : ""}`).join(", ") : "no notification");

  try {
    mkdirSync(SHOTS, { recursive: true });
    // ── Safety ──────────────────────────────────────────────────────────────────────────────
    need(STAGING_WORKER.test(WORKER), "PREVIEW_WORKER_URL is not the isolated staging Worker. Nothing was done.");
    need(OWNER_KEY.length >= 24, "The staging owner key is missing. Nothing was done.");
    need(/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(TESTER) && !/@myairporttaxini\.co\.uk$/.test(TESTER), "The staging tester inbox is missing or a business mailbox. Nothing was done.");
    for (const k of Object.keys(CONFIGS)) need(CONFIGS[k], `The "${k}" staging config is missing. Nothing was done.`);
    const provider = await api("GET", "/payments/provider-status");
    need(provider.json?.paymentProvider === "stripe-test" && /\(test\)$/.test(String(provider.json?.secretKey)), "The staging Worker is not on Stripe TEST keys. Nothing was done.");
    record("Staging Worker only, Stripe test keys only", "PASS");

    // ══ 1. Reservations OFF: how the live site behaves today ═════════════════════════════════
    if ((await modeNow()) !== "off") {
      await deploy("off");
      await waitFor("reservations off", async () => (await modeNow()) === "off");
    }
    record("Baseline: the Worker is running with reservations off (as the live site is today)", "PASS");

    const findPlace = async (q, re) => {
      const list = await api("GET", `/addresses?q=${encodeURIComponent(q)}`);
      const hit = (list.json?.suggestions ?? []).find((x) => re.test(`${x.label} ${x.mainText ?? ""}`));
      need(hit?.id, `address search on staging found nothing for "${q}" (HTTP ${list.status}); the staging address key may be missing`);
      const d = (await api("GET", `/addresses?id=${encodeURIComponent(hit.id)}`)).json ?? {};
      need(Number.isFinite(Number(d.lat)) && Number.isFinite(Number(d.lng)), `no coordinates for "${q}"`);
      return { label: d.formattedAddress || d.address || hit.label, lat: Number(d.lat), lng: Number(d.lng), placeId: hit.id };
    };
    // Like the live Worker, staging must price on the server (which is what makes quotes carry a signed receipt).
    const pricing = await api("GET", "/owner/pricing", { owner: true });
    need(pricing.status === 200 && pricing.json?.settings, `staging pricing: HTTP ${pricing.status}`);
    if (!(Number(pricing.json.settings.profitability?.vehicleMpg) > 0)) {
      const s = pricing.json.settings;
      const saved = await api("POST", "/owner/pricing", { owner: true, noOrigin: true, body: { settings: { ...s, profitability: { ...(s.profitability ?? {}), vehicleMpg: 45 } }, expectedVersion: s.version, postcodeRulesEditorVersion: 2 } });
      need(saved.status === 200, `staging pricing could not switch on server pricing: HTTP ${saved.status}`);
    }
    CITY = await findPlace("Market Square Lisburn", /Lisburn/i);
    NEWRY = await findPlace("Hill Street Newry", /Newry/i);

    // Seven test days with nothing on them (earlier runs' bookings stay in staging), all of which quote normally.
    // Kept inside the next 150 days: the activation step looks 180 days ahead.
    const existingJourneys = (await api("GET", "/owner/smart-journey/journeys", { owner: true })).json?.journeys ?? [];
    const londonDay = (ms) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(ms));
    const busy = new Set(existingJourneys.map((j) => j.date));
    for (let from = 13; from <= 150; from += 46) {
      const held = await api("GET", `/owner/reservations?from=${isoDate(from)}&to=${isoDate(Math.min(from + 46, 151))}`, { owner: true });
      need(held.status === 200, `the owner's ledger view: HTTP ${held.status}`);
      for (const r of held.json?.reservations ?? []) {
        if (r.stage === "released" || r.stage === "invalidated") continue;
        for (let t = r.startMs - 3 * HOUR; t <= r.endMs + 3 * HOUR; t += HOUR) busy.add(londonDay(t));
      }
    }
    const free = Array.from({ length: 136 }, (_, i) => isoDate(14 + i)).filter((d) => !busy.has(d));
    const turn = free.length ? Math.floor(Date.now() / 60_000) % free.length : 0;
    const D = [];
    for (const d of [...free.slice(turn), ...free.slice(0, turn)]) {
      if (D.length === 7) break;
      const q = await api("POST", "/quote/calculate", { body: quoteBody(d, "10:00") });
      if (q.status === 200 && q.json?.ok && typeof q.json.quoteReceipt === "string") D.push(d);
    }
    need(D.length === 7, `only ${D.length} free test days were found on staging (${free.length} days had nothing on the ledger)`);

    const PRICE_CASES = [
      { key: "10:00", day: D[1], time: "10:00" },
      { key: "06:15", day: D[2], time: "06:15" },
      { key: "22:30", day: D[3], time: "22:30" },
      { key: "13:00, 4 passengers and 3 cases", day: D[4], time: "13:00", o: { passengers: 4, suitcases: 3 } },
      { key: "10:00, opposite direction", day: D[5], time: "10:00", reverse: true },
    ];
    const priceTable = async () => {
      const out = {};
      for (const c of PRICE_CASES) {
        const q = await api("POST", "/quote/calculate", { body: c.reverse ? quoteBodyReverse(c.day, c.time) : quoteBody(c.day, c.time, c.o) });
        out[c.key] = q.status === 200 && q.json?.ok ? q.json.amount : `HTTP ${q.status} ${q.json?.reason ?? ""}`;
      }
      return out;
    };
    const showPrices = (t) => PRICE_CASES.map((c) => `${c.key}: ${typeof t[c.key] === "number" ? `£${t[c.key]}` : t[c.key]}`).join("; ");
    const samePrices = (a, b) => PRICE_CASES.every((c) => typeof a[c.key] === "number" && a[c.key] === b[c.key]);
    const basePrices = await priceTable();
    need(PRICE_CASES.filter((c) => typeof basePrices[c.key] === "number").length >= 3, `the baseline quotes did not come back: ${showPrices(basePrices)}`);
    record("Baseline prices recorded for five Lisburn ↔ Newry journeys", "PASS", showPrices(basePrices));

    server = await startStaticServer(OUT_DIR);
    const pw = await import("playwright");
    browser = await pw.chromium.launch();
    phoneModel = pw.devices["iPhone 13"];

    const base = await websiteJourney({ day: D[0], time: "10:00", name: "Watch-only Baseline", email: TESTER, tag: "baseline" });
    need(base.ok, `the baseline website booking did not complete: ${base.error}`);
    const { checkoutReference: _ref, supersedesCheckoutId: _page, ...template } = base.sent;
    void _ref;
    void _page;
    T = template;
    EXTRAS = Number.isFinite(Number(base.sent.acceptedFinalAmountGbp) - Math.round(Number(base.sent.amount))) ? round2(Number(base.sent.acceptedFinalAmountGbp) - Math.round(Number(base.sent.amount))) : 0;
    const baseClaims = await claimsOn(D[0]);
    record(
      "Baseline (reservations off): website booking paid with Stripe's test card and confirmed",
      base.offerCards === 0 && /Thank You/i.test(base.text) && !/Smart Journey fare/i.test(base.text) && baseClaims.length === 0 ? "PASS" : "FAIL",
      `pay button "${base.label}"; Smart Journey cards shown: ${base.offerCards}; ledger entries: ${baseClaims.length}`,
    );

    // A later time on the same day at the same price, well clear of the 10:00 booking's driver time.
    let later = "18:00";
    for (const t of ["18:00", "17:00", "16:00", "19:00"]) {
      const [q0, q1] = await Promise.all([D[0], D[1]].map((d) => api("POST", "/quote/calculate", { body: quoteBody(d, t) })));
      if (q0.json?.ok && q1.json?.ok && q0.json.amount === Number(base.sent.amount) && q1.json.amount === basePrices["10:00"]) {
        later = t;
        break;
      }
    }
    // Today's behaviour when the time is already taken by a PAID booking: the comparison for watch-only below.
    const baseSecond = await openPage(D[0], "10:00", "Baseline second");
    record("Baseline (reservations off): what a customer gets when asking for a time a paid booking already has", "INFO", describe(baseSecond));
    const P2 = await openPage(D[0], later, "Baseline later");
    const payP2 = P2.ok ? await payPage(P2.checkoutId, "baseline-later") : null;
    const baseAmend = payP2?.ok ? await amend(payP2.paymentReference, P2.email, { tripTime: "10:00" }) : null;
    record(`Baseline (reservations off): a customer amendment into a time another paid booking has (${later} → 10:00)`, "INFO", baseAmend ? amendText(baseAmend) : `not run (the ${later} booking: ${P2.ok ? payP2?.error ?? "payment did not complete" : describe(P2)})`);

    // ══ 2. WATCH-ONLY: exactly what PR #1204 sets on the live Worker ═════════════════════════
    await deploy("shadow");
    await waitFor("watch-only mode", async () => (await modeNow()) === "shadow");
    tail = startTail("shadow");
    await sleep(15_000);
    record("Deployed with PR #1204's setting: the Worker reports reservations as watch-only", "PASS", "mode: shadow");

    // Customer discounts cannot be made or switched on.
    await api("POST", "/owner/smart-journey/settings", { owner: true, body: { activated: true } });
    const sw = await api("GET", "/owner/smart-journey/offers", { owner: true });
    const swOn = await api("POST", "/owner/smart-journey/offers", { owner: true, body: { enabled: true } });
    const drive = await api("POST", "/owner/smart-journey/journeys", { owner: true, body: { kind: "planned_empty", label: "Watch-only test drive", date: D[6], time: "11:00", from: CITY, to: NEWRY } });
    if (drive.status === 201 && drive.json?.journey?.id) cleanup.journeys.push(drive.json.journey.id);
    const q6 = await quoteFor(D[6], "11:00");
    const offer = await api("POST", "/quote/smart-journey", { body: { quoteReceipt: q6.quoteReceipt } });
    record(
      "Customer discounts stay off: no offer is made even for a journey that fits a planned empty drive, and the offers switch cannot be turned on",
      sw.json?.allowedOnThisServer === false && swOn.status === 409 && drive.status === 201 && offer.status === 200 && offer.json?.offer === null ? "PASS" : "FAIL",
      `allowed on this server: ${sw.json?.allowedOnThisServer}; switching on answered HTTP ${swOn.status}; planned drive HTTP ${drive.status}; offer: ${offer.json?.offer === null ? "none" : JSON.stringify(offer.json).slice(0, 80)}`,
    );

    // The activation step: existing bookings and open payment pages are put on record.
    const dry = await api("POST", "/owner/reservations/activation", { owner: true, body: { dryRun: true } });
    const applied = await api("POST", "/owner/reservations/activation", { owner: true, body: { dryRun: false } });
    record(
      "Activation step works in watch-only mode (existing paid bookings and open payment pages are put on record)",
      dry.status === 200 && applied.status === 200 ? "PASS" : "FAIL",
      dry.status === 200 && applied.status === 200 ? `dry run counted ${dry.json?.paidBookings?.checked} bookings and ${dry.json?.openPaymentPages?.checked} open pages; applied: ${applied.json?.paidBookings?.claimed} recorded, ${applied.json?.openPaymentPages?.held} held` : `dry run HTTP ${dry.status}, apply HTTP ${applied.status}`,
    );
    for (const d of D.slice(1, 6)) {
      const live = (await claimsOn(d)).filter((r) => r.live);
      need(live.length === 0, `test day ${d} is not free after the activation step (${live.length} live entries)`);
    }

    const shadowPrices = await priceTable();
    record("Watch-only: prices are identical to the baseline", samePrices(basePrices, shadowPrices) ? "PASS" : "FAIL", showPrices(shadowPrices));

    // A stand-in for the owner's phone, so the notifications themselves can be read.
    try {
      const status = await api("GET", "/owner/push", { owner: true });
      need(status.status === 200 && status.json?.publicKey, `owner notifications status: HTTP ${status.status}`);
      const d = new PushDevice();
      // Registered without tying it to the Worker's key: the tied form was refused (HTTP 403) by the push service.
      await d.start("");
      const sub = await api("POST", "/owner/push/subscribe", { owner: true, body: { subscription: { endpoint: d.endpoint, keys: d.keys }, label: "Watch-only staging test" } });
      need(sub.status === 200, `registering the test device: HTTP ${sub.status}`);
      device = d;
      const t0 = Date.now();
      let test = null;
      let got = [];
      // The Worker's stored device list can take up to a minute to show a new device: try for 100 seconds.
      for (let attempt = 0; attempt < 7 && !got.length; attempt++) {
        if (attempt) await sleep(10_000);
        test = await api("POST", "/owner/push/test", { owner: true, body: {} });
        for (let i = 0; i < 3 && !got.length; i++) {
          await sleep(2000);
          got = device.since(t0);
        }
      }
      if (got.length && got[0]?.title && got[0].title !== "(unreadable)") {
        record("Test device attached: owner notifications sent by the Worker can be received and read", "PASS", `test notification received: "${got[0].title}"; "New paid bookings" notifications on: ${status.json?.prefs?.bookings}`);
      } else {
        const refused = [...tail.text.matchAll(/owner_push_(?:failed|error)[^0-9]{0,24}(\d{3})?/g)].map((m) => m[1] || "error");
        record(
          "Test device attached, but the test notification did not arrive",
          "INFO",
          `last test call HTTP ${test?.status}: sent ${test?.json?.sent}, removed ${test?.json?.removed}; device connection ${d.closed ? "closed" : "open"}; messages from the push service: ${d.seen.join(", ") || "none"}; push refusals in the Worker log: ${refused.join(", ") || "none"}; alerts below are judged from the ledger's clash flag`,
        );
        await api("POST", "/owner/push/unsubscribe", { owner: true, body: { endpoint: device.endpoint } }).catch(() => undefined);
        device.stop();
        device = null;
      }
    } catch (error) {
      record("No test device could be attached for notifications", "INFO", `${error instanceof Error ? error.message.slice(0, 160) : error}; alerts below are judged from the ledger's clash flag`);
      device?.stop();
      device = null;
    }

    // ── One time, two customers with payment pages open; the LATER customer pays first ─────────
    const A = await openPage(D[1], "10:00", "A");
    need(A.ok, `the first customer's payment page: ${describe(A)}`);
    await sleep(2000);
    let day1 = await claimsOn(D[1]);
    const aHold = day1.find((r) => r.checkoutId === A.checkoutId);
    const life = aHold?.payableUntilMs ? (aHold.payableUntilMs - aHold.createdAtMs) / HOUR : null;
    if (aHold && aHold.stage === "held" && aHold.payableUntilMs == null) {
      // A build with the watch-only timing proposal: the ledger no longer copies the real page's lifetime.
      const open = await pageStatus(A.checkoutId);
      record("Watch-only: the payment page itself is untouched (this build does not copy its lifetime onto the ledger; it was measured as 22 to 23 hours on the PR #1204 build)", open === "open" ? "PASS" : "FAIL", `the page is ${open}`);
    } else {
      record(
        "Watch-only: the payment page keeps today's lifetime (it ends 23 hours after the start of the hour it was made in, not after 30 minutes)",
        aHold && aHold.stage === "held" && life !== null && aHold.payableUntilMs % HOUR === 0 && life > 21.98 && life <= 23.01 ? "PASS" : "FAIL",
        aHold ? `payable for ${life === null ? "?" : life.toFixed(2)} hours` : "the first customer's page was not recorded",
      );
    }
    if (aHold) {
      record("How long watch-only keeps an UNPAID page's time on the ledger", "INFO", `${aHold.expiresAtMs ? ((aHold.expiresAtMs - aHold.createdAtMs) / HOUR).toFixed(2) : "?"} hours (under enforcement it would be 0.75: a 30-minute page plus 15 minutes)`);
      record("Driver time one Lisburn → Newry booking at 10:00 takes up on the ledger", "INFO", `${londonTime(aHold.startMs)} to ${londonTime(aHold.endMs)} (driver "${aHold.driver}", vehicle "${aHold.vehicle}")`);
    }

    const mark1 = tail.text.length;
    const tB = Date.now();
    const B = await websiteJourney({ day: D[1], time: "10:00", name: "Watch-only Test B", email: nextEmail(), tag: "clash-b" });
    record(
      "Watch-only: a second customer can book and pay on the website while another customer's unpaid page holds the time; the journey looks the same as the baseline",
      B.ok && B.offerCards === 0 && /Thank You/i.test(B.text) && !/Smart Journey fare/i.test(B.text) && Math.round(Number(B.sent?.amount)) === Math.round(Number(shadowPrices["10:00"])) && Number(B.sent?.acceptedFinalAmountGbp) === B.shown ? "PASS" : "FAIL",
      B.ok ? `pay button "${B.label}" (the amount the customer agreed: £${B.sent?.acceptedFinalAmountGbp}); quote £${B.sent?.amount} (same journey priced directly: £${shadowPrices["10:00"]}); Smart Journey cards shown: ${B.offerCards}; confirmation shown` : B.error,
    );
    const bTold = await alertsSince(tB);
    day1 = await claimsOn(D[1]);
    const bClaim = B.ok ? day1.find((r) => r.stage === "confirmed" && r.paymentReference && r.paymentReference === B.paymentReference) ?? day1.find((r) => r.stage === "confirmed" && r.id !== aHold?.id) : null;
    const notes1 = reservationLogs(tail, mark1).filter((l) => /\] shadow /.test(l));
    record(
      "What the owner is told when a booking is paid while ANOTHER CUSTOMER'S UNPAID PAGE holds the time (no other booking exists yet)",
      "INFO",
      `ledger: ${bClaim ? (bClaim.conflict ? `flagged as a clash ("${bClaim.conflict.reason}"), which sends the "${CLASH_TITLE}" alert` : "confirmed, not flagged") : "no entry found"}; notifications: ${told(bTold)}; clash notes in the Worker log: ${notes1.length}`,
    );

    const tA = Date.now();
    const payA = await payPage(A.checkoutId, "clash-a");
    record("Watch-only: the first customer's page was not closed and can still be paid", payA.ok ? "PASS" : "FAIL", payA.ok ? `pay button "${payA.label}"; confirmation shown` : payA.error);
    const aTold = await alertsSince(tA);
    day1 = await claimsOn(D[1]);
    const aClaim = day1.find((r) => r.checkoutId === A.checkoutId);
    record(
      "What the owner is told at the moment that double booking becomes real (the first customer pays second)",
      "INFO",
      `ledger: ${aClaim ? `${aClaim.stage}${aClaim.conflict ? `, flagged ("${aClaim.conflict.reason}")` : ", not flagged, so no alert is sent"}` : "no entry found"}; notifications: ${told(aTold)}`,
    );
    record("Both paid bookings for the same time stand (none refused, cancelled or changed)", payA.ok && B.ok && day1.filter((r) => r.stage === "confirmed").length === 2 ? "PASS" : "FAIL", `${day1.filter((r) => r.stage === "confirmed").length} confirmed entries for that time`);

    // A third customer asks for the same time, now that paid bookings have it: must be treated as today.
    const mark1c = tail.text.length;
    const C = await openPage(D[1], "10:00", "C");
    record("Watch-only: a customer asking for a time paid bookings already have is treated exactly as today", C.kind === baseSecond.kind ? "PASS" : "FAIL", `today: ${describe(baseSecond)}; watch-only: ${describe(C)}`);
    await sleep(2500);
    day1 = await claimsOn(D[1]);
    record("What watch-only puts on record for that request", "INFO", `ledger entries waiting for a decision: ${day1.filter((r) => r.stage === "requested").length}; clash notes in the Worker log: ${reservationLogs(tail, mark1c).filter((l) => /\] shadow /.test(l)).length}`);

    // ── Same situation, paying in the order they arrived ────────────────────────────────────
    const A2 = await openPage(D[5], "10:00", "A2");
    const B2 = await openPage(D[5], "10:00", "B2");
    if (A2.ok && B2.ok) {
      const payA2 = await payPage(A2.checkoutId, "order-a2");
      let day5 = await claimsOn(D[5]);
      const a2Claim = day5.find((r) => r.checkoutId === A2.checkoutId);
      const tB2 = Date.now();
      const payB2 = await payPage(B2.checkoutId, "order-b2");
      const b2Told = await alertsSince(tB2);
      day5 = await claimsOn(D[5]);
      const b2Claim = payB2.ok ? day5.find((r) => r.stage === "confirmed" && r.paymentReference && r.paymentReference === payB2.paymentReference) ?? day5.find((r) => r.stage === "confirmed" && r.id !== a2Claim?.id) : null;
      record(
        "Two customers with pages open for one time, paying in the order they arrived: both are confirmed, and the second is flagged as a clash at the moment it becomes a double booking (that flag is what alerts the owner)",
        payA2.ok && payB2.ok && a2Claim?.stage === "confirmed" && !a2Claim.conflict && b2Claim?.conflict && (b2Told === null || clash(b2Told).length >= 1) ? "PASS" : "FAIL",
        payA2.ok && payB2.ok ? `first: ${a2Claim ? `${a2Claim.stage}${a2Claim.conflict ? ", flagged" : ", not flagged"}` : "no entry"}; second: ${b2Claim ? (b2Claim.conflict ? `flagged as a clash ("${b2Claim.conflict.reason}")` : "confirmed, NOT flagged") : "no entry"}; notifications: ${told(b2Told)}` : `${payA2.ok ? "" : payA2.error} ${payB2.ok ? "" : payB2.error}`,
      );
    } else {
      record("Two customers with pages open for one time, paying in the order they arrived", "FAIL", `first: ${describe(A2)}; second: ${describe(B2)}`);
    }

    // ── Several customers in the same second ────────────────────────────────────────────────
    const mark2 = tail.text.length;
    const racers = await Promise.all(Array.from({ length: 6 }, (_, i) => openPage(D[2], "10:00", `S${i + 1}`)));
    const pages = racers.filter((p) => p.ok);
    await sleep(3000);
    const day2 = await claimsOn(D[2]);
    const holding = day2.filter((r) => r.live && r.stage === "held");
    const notes2 = reservationLogs(tail, mark2).filter((l) => /\] shadow /.test(l));
    record("Watch-only: six customers booking the same time in the same second all get their own payment page", pages.length === 6 && new Set(pages.map((p) => p.checkoutId)).size === 6 ? "PASS" : "FAIL", racers.map((p) => (p.ok ? "page" : describe(p))).join(", "));
    record("…and the ledger records exactly one of them as holding the time", holding.length === 1 ? "PASS" : "FAIL", `${holding.length} holding; clash notes in the Worker log: ${notes2.length} (5 expected)`);
    const stillOpen = await Promise.all(pages.slice(0, 3).map((p) => pageStatus(p.checkoutId)));
    record("…and their payment pages stay open", stillOpen.length === 3 && stillOpen.every((x) => x === "open") ? "PASS" : "FAIL", stillOpen.join(", "));

    // ── Cancellation ────────────────────────────────────────────────────────────────────────
    const Dn = await openPage(D[3], "10:00", "D");
    need(Dn.ok, `the cancellation test's payment page: ${describe(Dn)}`);
    const E = await openPage(D[3], "10:00", "E"); // a second customer's page, opened before the first pays
    const tD = Date.now();
    const payD = await payPage(Dn.checkoutId, "cancel-d");
    const dTold = await alertsSince(tD);
    let day3 = await claimsOn(D[3]);
    const dClaim = day3.find((r) => r.checkoutId === Dn.checkoutId);
    record(
      "A booking whose own page held the time is confirmed and recorded with no clash flag",
      payD.ok && dClaim?.stage === "confirmed" && !dClaim.conflict && clash(dTold).length === 0 ? "PASS" : "FAIL",
      payD.ok ? `ledger: ${dClaim ? `${dClaim.stage}${dClaim.conflict ? ", flagged" : ", not flagged"}` : "no entry found"}; notifications: ${told(dTold)}` : payD.error,
    );
    const dRef = payD.paymentReference || dClaim?.paymentReference || "";
    const cancelBody = (actionKind) => ({ paymentReference: dRef, confirmOwnerKey: OWNER_KEY, actionKind, idempotencyKey: crypto.randomUUID(), reasonCategory: "other", ownerNotes: "Watch-only staging test" });
    // The owner's own cancellation, without a refund: this staging Worker is not set up for refunds, and the
    // reservation step is the same either way (refunds were rehearsed separately for PR #1195).
    const cancel = await api("POST", "/bookings/refund", { owner: true, body: cancelBody("cancel_no_refund") });
    const cancelled = cancel.status === 200 && cancel.json?.ok !== false;
    await sleep(4000);
    day3 = await claimsOn(D[3]);
    const dAfter = day3.find((r) => r.id === dClaim?.id);
    record("The owner's cancellation goes through as normal", cancelled ? "PASS" : "FAIL", cancelled ? "cancelled (no refund requested in this test)" : `HTTP ${cancel.status} ${String(cancel.json?.error ?? "").slice(0, 140)}`);
    record("The cancelled booking's time is released on the ledger", cancelled && dAfter?.stage === "released" ? "PASS" : "FAIL", `ledger entry: ${dAfter?.stage ?? "not found"}`);
    const eOpen = E.ok ? await pageStatus(E.checkoutId) : describe(E);
    record("Cancelling one booking does not close another customer's open payment page", eOpen === "open" ? "PASS" : "FAIL", `the other customer's page: ${eOpen}`);
    // The site's own clash rule reads the booking store, which can take up to a minute to show a cancellation.
    // (That rule is not part of reservations. Asked sooner, the next customer can still be sent to the owner for a decision.)
    await sleep(75_000);
    const F = await openPage(D[3], "10:00", "F");
    await sleep(2000);
    day3 = await claimsOn(D[3]);
    const fHold = day3.find((r) => r.checkoutId && r.checkoutId === F.checkoutId);
    record("After the cancellation the next customer gets a payment page", F.ok ? "PASS" : "FAIL", describe(F));
    record("…and that page is recorded as holding the freed time (no false clash)", F.ok && fHold?.live ? "PASS" : "FAIL", `ledger: ${fHold ? fHold.stage : "no entry: the time still shows as taken"}`);

    // ── Amendments (each booking has one free online change) ────────────────────────────────
    const amendB = B.ok ? await amend(B.paymentReference, B.email, { tripTime: later }) : null;
    await sleep(3000);
    day1 = await claimsOn(D[1]);
    const bOld = day1.find((r) => r.id === bClaim?.id);
    const bNew = day1.find((r) => r.stage === "confirmed" && r.paymentReference === B.paymentReference && r.id !== bClaim?.id);
    record(
      `Amendment to a free time (10:00 → ${later}) is accepted as normal; the old time is released and the new time recorded`,
      amendB?.accepted && bOld?.stage === "released" && bNew && !bNew.conflict ? "PASS" : "FAIL",
      `amendment: ${amendText(amendB)}; old entry: ${bOld?.stage ?? "not found"}; new entry: ${bNew ? `${bNew.stage}${bNew.conflict ? ", flagged" : ", not flagged"}` : "not found"}`,
    );
    const tAm = Date.now();
    const amendA = payA.ok ? await amend(payA.paymentReference, A.email, { tripTime: later }) : null;
    const amTold = await alertsSince(tAm, 10_000);
    day1 = await claimsOn(D[1]);
    const aOld = day1.find((r) => r.id === aClaim?.id);
    const aNew = day1.find((r) => r.stage === "confirmed" && r.paymentReference === payA.paymentReference && r.id !== aClaim?.id);
    record(
      `Amendment into a time another paid booking has (10:00 → ${later}) is treated exactly as today`,
      baseAmend && amendA ? (amendA.accepted === baseAmend.accepted ? "PASS" : "FAIL") : "INFO",
      `today: ${amendText(baseAmend)}; watch-only: ${amendText(amendA)}`,
    );
    record("After that amendment the booking's old time is released on the ledger", amendA?.accepted && aOld?.stage === "released" ? "PASS" : "FAIL", `old entry: ${aOld?.stage ?? "not found"}`);
    record(
      "What watch-only records when an amendment creates a clash",
      "INFO",
      `new entry ${aNew ? (aNew.conflict ? `flagged as a clash ("${aNew.conflict.reason}")` : "confirmed, not flagged") : "not found"}; notifications: ${told(amTold)}`,
    );

    // ══ 3. Watch-only with the ledger FAILING ════════════════════════════════════════════════
    stopTail(tail);
    await deploy("broken");
    await waitFor("the failing ledger to be live", async () => (await ledgerStatus(D[4])) === 503);
    tail = startTail("broken");
    await sleep(15_000);
    const brokenMode = await modeNow();
    record("Deployed with the reservation ledger failing (every call to it returns an error)", brokenMode === "shadow" ? "PASS" : "FAIL", `mode still reported: ${brokenMode}; the owner's ledger view answers "unavailable"`);
    const mark3 = tail.text.length;
    const H = await openPage(D[4], "10:00", "H");
    record("Ledger failing: a customer still gets a payment page", H.ok ? "PASS" : "FAIL", describe(H));
    const payH = H.ok ? await payPage(H.checkoutId, "broken-h") : { ok: false, error: "no page", paymentReference: "" };
    record("Ledger failing: the payment completes and the booking is confirmed", payH.ok ? "PASS" : "FAIL", payH.ok ? `pay button "${payH.label}"; confirmation shown` : payH.error);
    const racers2 = await Promise.all(Array.from({ length: 4 }, (_, i) => openPage(D[4], "06:30", `HS${i + 1}`)));
    record("Ledger failing: four customers booking the same time in the same second all get payment pages", racers2.every((p) => p.ok) ? "PASS" : "FAIL", racers2.map((p) => (p.ok ? "page" : describe(p))).join(", "));
    const amendH = payH.ok ? await amend(payH.paymentReference, H.email, { tripTime: later }) : null;
    record("Ledger failing: a customer amendment is still accepted", amendH?.accepted ? "PASS" : "FAIL", `10:00 → ${later}: ${amendText(amendH)}`);
    const brokenPrices = await priceTable();
    record("Ledger failing: prices are identical to the baseline", samePrices(basePrices, brokenPrices) ? "PASS" : "FAIL", showPrices(brokenPrices));
    await sleep(5000);
    const notes3 = reservationLogs(tail, mark3);
    record("Worker log while the ledger was failing", "INFO", `${notes3.length} line(s) noting it${notes3.length ? `, e.g. "${notes3[0].replace(/[A-Z0-9-]{10,}/g, "…").slice(0, 120)}"` : ""}`);

    // ══ 4. Watch-only again, ledger working: staging is left in the PR #1204 state ═══════════
    stopTail(tail);
    tail = null;
    await deploy("shadow");
    await waitFor("the working ledger", async () => (await ledgerStatus(D[4])) === 200);
    let day4 = await claimsOn(D[4]);
    const before = day4.length;
    const again = await api("POST", "/owner/reservations/activation", { owner: true, body: { dryRun: false } });
    await sleep(3000);
    day4 = await claimsOn(D[4]);
    const hClaim = day4.find((r) => r.stage === "confirmed" && r.paymentReference && r.paymentReference === payH.paymentReference);
    record(
      "After the failure: the booking taken meanwhile was not on the ledger; running the activation step again puts it on record at its amended time",
      before === 0 && again.status === 200 && hClaim ? "PASS" : "FAIL",
      `entries for that day before: ${before}; activation step HTTP ${again.status} (recorded ${again.json?.paidBookings?.claimed ?? "?"} bookings, held ${again.json?.openPaymentPages?.held ?? "?"} open pages); booking now on the ledger: ${hClaim ? `yes, ${londonTime(hClaim.startMs)} to ${londonTime(hClaim.endMs)}` : "no"}`,
    );
    // The activation step was run twice in this test. A booking that was already on record must appear once.
    const day5End = await claimsOn(D[5]);
    const onRecord = day5End.filter((r) => r.stage === "confirmed");
    const perBooking = new Map();
    for (const r of onRecord) perBooking.set(r.paymentReference, (perBooking.get(r.paymentReference) ?? 0) + 1);
    const most = Math.max(0, ...perBooking.values());
    record("Running the activation step again does not duplicate bookings already on record", perBooking.size >= 1 && most === 1 ? "PASS" : "FAIL", `${perBooking.size} paid booking(s) on that day; most entries for one booking: ${most}`);
    const endMode = await modeNow();
    const endSwitch = await api("GET", "/owner/smart-journey/offers", { owner: true });
    record("Staging is left as PR #1204 would leave the live Worker: watch-only, customer offers not allowed", endMode === "shadow" && endSwitch.json?.allowedOnThisServer === false ? "PASS" : "FAIL", `mode: ${endMode}; offers allowed on this server: ${endSwitch.json?.allowedOnThisServer}`);
  } catch (error) {
    record("Stopped", "FAIL", error instanceof Error ? error.message : String(error));
  } finally {
    stopTail(tail);
    for (const id of cleanup.journeys) await api("DELETE", `/owner/smart-journey/journeys?id=${encodeURIComponent(id)}`, { owner: true }).catch(() => undefined);
    await api("POST", "/owner/smart-journey/offers", { owner: true, body: { enabled: false } }).catch(() => undefined);
    if (device) {
      await api("POST", "/owner/push/unsubscribe", { owner: true, body: { endpoint: device.endpoint } }).catch(() => undefined);
      device.stop();
    }
    await browser?.close().catch(() => undefined);
    server?.server.close();
  }
  const failed = results.filter((r) => r.outcome === "FAIL");
  const summary = `\n## Shared reservations, watch-only (PR #1204) on staging, Stripe test mode\n\n| Check | Result |\n| --- | --- |\n${results.map((r) => `| ${r.name}${r.detail ? ` — ${r.detail.replace(/\|/g, "/")}` : ""} | ${r.outcome} |`).join("\n")}\n\n${results.filter((r) => r.outcome === "PASS").length} passed, ${failed.length} failed, ${results.filter((r) => r.outcome === "INFO").length} observations. Ran ${Math.round((Date.now() - startedAt) / 60000)} min.\n`;
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  console.log(summary);
  console.log(`WO-RESULTS ${JSON.stringify(results)}`);
  process.exit(failed.length ? 1 : 0);
}

await main();
