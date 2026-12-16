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
 *   - reservation expiry: a real 45-minute wait, then a new customer, a late payer and a late payer nobody clashes with
 *   - the same customer changing their booking and starting payment again (their earlier page is replaced)
 *   - duplicate protection: the same payment confirmed again, and the activation step run again
 *   - a job given to another driver: accepted from the emailed link, accepted in the driver portal, taken back
 *   - the owner's own edit of a booking's time, to a free time and into a taken time
 *   - refunds (full refund and cancel, a repeated request, a partial refund that keeps the booking). The refund
 *     engine needs two SumUp-named settings to exist even for Stripe payments; for this phase only, a separate
 *     staging config sets them to dummy values ("not-used-on-staging"), and the next deploy removes them.
 *   - owner notifications: every notification the Worker sends in this run is received and read by a test device.
 *     (The staging Worker blocks every outside address it has not been told to allow, so the test configs allow
 *     the one push service the test device uses. The config staging is left with does not.)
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

async function api(method, route, { body, owner, noOrigin, headers: extra } = {}) {
  const headers = noOrigin ? { Accept: "application/json" } : { Accept: "application/json", Origin: SITE_ORIGIN };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (owner) headers["X-Owner-Key"] = OWNER_KEY;
  if (extra) Object.assign(headers, extra);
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
const CONFIGS = { off: process.env.WO_CONFIG_OFF || "", shadow: process.env.WO_CONFIG_SHADOW || "", broken: process.env.WO_CONFIG_BROKEN || "", refunds: process.env.WO_CONFIG_REFUNDS || "" };
const CLASH_TITLE = "Check this booking's time";
/** "changes": a short run of the parts a proposed change touches (no 45-minute expiry wait, no failing-ledger deploy). */
const SHORT = (process.env.WO_PART || "").trim() === "changes";
// "outage": only the failing-ledger scenario (with old released entries on its day), then two protection passes.
const OUTAGE = (process.env.WO_PART || "").trim() === "outage";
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
  // Cloudflare can keep serving some requests with the previous version for a short while after a deploy.
  // Two checks on 16 Dec (run 49773517573) saw ledger writes that fit that, so every switch now settles first.
  await sleep(30_000);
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
const finishedLogs = [];
const stopTail = (tail) => {
  if (tail) finishedLogs.push(tail.text);
  try {
    tail?.child.kill("SIGTERM");
  } catch {
    /* ignore */
  }
};
const reservationLogs = (tail, from = 0) => (tail ? [...tail.text.slice(from).matchAll(/\[reservations\] [^"\\]{0,300}/g)].map((m) => m[0]) : []);
/** Everything the Worker logged while this run was listening (every deploy's log together). */
const allLogs = (tail) => finishedLogs.join("\n") + (tail ? `\n${tail.text}` : "");
/** Notifications the Worker tried to send and could not (the Worker logs each one). */
const pushFailures = (text) => [...text.matchAll(/owner_push_(failed|error)[^0-9}]{0,40}(\d{3})?/g)].map((m) => (m[1] === "failed" ? `refused (${m[2] || "?"})` : "error"));
/** Outside addresses the staging Worker's own guard refused to call (it allows only a short list). */
const blockedCalls = (text) => [...text.matchAll(/blocked outbound call[\\",\s]+([a-z0-9.-]+)[\\",\s]+([^"\\]{0,60})/g)].map((m) => `${m[1]} (${m[2].trim()})`);
const tally = (list) => [...new Set(list)].map((x) => `${x} × ${list.filter((y) => y === x).length}`).join(", ");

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
    if (streak >= 12) return;
    await sleep(1500);
  }
  throw new Stop(`timed out waiting for ${what}`);
}
const entryList = (list) => (list.length ? list.map((r) => `${r.stage} ${r.channel ?? "?"} ${String(r.paymentReference || r.checkoutId || r.id || "").slice(-10)} made ${r.createdAtMs ? londonTime(r.createdAtMs) : "?"}`).join("; ") : "none");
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
      this.seen = this.seen ?? [];
      ws.addEventListener("open", () => ws.send(JSON.stringify({ messageType: "hello", use_webpush: true, broadcasts: {}, ...(this.uaid ? { uaid: this.uaid } : {}) })));
      ws.addEventListener("error", () => done(reject, new Error("could not connect to the push service")));
      ws.addEventListener("close", () => {
        if (this.ws === ws) this.closed = true;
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
          if (this.endpoint) {
            // Reconnecting: the push service keeps the registration (and anything sent meanwhile) under the same id.
            if (m.uaid && this.uaid && String(m.uaid) !== this.uaid) this.lost = true;
            return done(resolve);
          }
          if (m.uaid) this.uaid = String(m.uaid);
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
  /** Connects again if the push service closed the connection (it holds undelivered notifications until then). */
  async reopen() {
    if (!this.closed) return;
    try {
      await this.connect(["push-notification"], "");
    } catch {
      await this.connect(null, "");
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
  const openPage = async (day, time, label, who = {}) => {
    const email = who.email ?? nextEmail();
    const q = await quoteFor(day, time);
    // A separate person with their own quote and phone. (The site closes a customer's EARLIER unpaid page when the
    // same quote or the same customer starts a new payment; sharing the template's quote id would trigger that here.)
    // "who" repeats an earlier customer on purpose: the same person coming back with a changed booking.
    const own = who.own ?? { quoteTransactionId: `wo-${crypto.randomUUID()}`, ...(T.booking.mobileNumber ? { mobileNumber: `07700900${String(100 + customerNo)}` } : {}) };
    const build = (accepted) => ({
      ...T,
      ...(T.quoteTransactionId ? { quoteTransactionId: own.quoteTransactionId } : {}),
      pickupPlaceId: CITY.placeId,
      dropoffPlaceId: NEWRY.placeId,
      smartJourneyOffer: undefined,
      quoteReceipt: q.quoteReceipt,
      amount: q.amount,
      acceptedFinalAmountGbp: accepted,
      // What the website sends when the customer goes back and pays again: the page they left behind.
      ...(who.replaces ? { supersedesCheckoutId: who.replaces } : {}),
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
    return { ok, request, kind, why: String(why).slice(0, 160), status: r.status, code: r.json?.code ?? "", error: String(r.json?.error ?? "").slice(0, 140), checkoutId: ok ? r.json.checkoutId : "", amount: r.json?.amount ?? null, email, own, label, quote: q.amount };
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
    if (!device) return null;
    await sleep(waitMs);
    if (device.closed) {
      // The push service holds undelivered notifications; they arrive when the device connects again.
      try {
        await device.reopen();
        await sleep(6000);
      } catch {
        return null;
      }
    }
    return device.lost || device.closed ? null : device.since(sinceMs);
  };
  const NEW_BOOKING_TITLE = "New confirmed booking";
  /** A part of the test that must never stop the parts after it (the expiry check at the end needs the whole run). */
  const section = async (name, fn) => {
    try {
      await fn();
    } catch (error) {
      record(`${name}: this part of the test stopped early`, "FAIL", error instanceof Error ? error.message.slice(0, 300) : String(error));
    }
  };
  const titled = (list, title) => (list ?? []).filter((n) => n?.title === title);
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

    // Fourteen test days with nothing on them (earlier runs' bookings stay in staging), all of which quote normally.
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
      if (D.length === 14) break;
      const q = await api("POST", "/quote/calculate", { body: quoteBody(d, "10:00") });
      if (q.status === 200 && q.json?.ok && typeof q.json.quoteReceipt === "string") D.push(d);
    }
    need(D.length === 14, `only ${D.length} free test days were found on staging (${free.length} days had nothing on the ledger)`);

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
      `pay button "${base.label}"; Smart Journey cards shown: ${base.offerCards}; ledger entries: ${baseClaims.length} (${entryList(baseClaims)})`,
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

    if (OUTAGE) {
    // ══ OUTAGE ONLY: the failing-ledger scenario on its own (PR #1204 review, 16 Dec 12:43) ══════
    await deploy("shadow");
    await waitFor("watch-only mode", async () => (await modeNow()) === "shadow");
    tail = startTail("shadow");
    await sleep(15_000);
    // Old released entries on the outage day, as earlier test runs leave behind: two paid bookings, cancelled.
    for (const t of ["14:00", "16:00"]) {
      const P = await openPage(D[4], t, `REL${t.slice(0, 2)}`);
      const payP = P.ok ? await payPage(P.checkoutId, `released-${t.slice(0, 2)}`) : { ok: false, paymentReference: "" };
      if (payP.ok) await api("POST", "/bookings/refund", { owner: true, body: { paymentReference: payP.paymentReference, confirmOwnerKey: OWNER_KEY, actionKind: "cancel_no_refund", idempotencyKey: crypto.randomUUID(), reasonCategory: "other", ownerNotes: "Watch-only staging outage test" } });
    }
    await sleep(4000);
    const pre = await claimsOn(D[4]);
    record(
      "Outage day prepared: old RELEASED entries are present and nothing on that day holds time",
      pre.filter((r) => r.stage === "released").length >= 2 && pre.filter((r) => r.stage !== "released").length === 0 ? "PASS" : "FAIL",
      entryList(pre),
    );

    stopTail(tail);
    tail = null;
    await deploy("broken");
    await waitFor("the failing ledger to be live", async () => (await ledgerStatus(D[4])) === 503);
    tail = startTail("broken");
    await sleep(15_000);
    const H = await openPage(D[4], "10:00", "H");
    const payH = H.ok ? await payPage(H.checkoutId, "outage-h") : { ok: false, error: describe(H), paymentReference: "" };
    record("Ledger failing: a customer still gets a payment page, pays, and the booking is confirmed", payH.ok ? "PASS" : "FAIL", payH.ok ? `pay button "${payH.label}"; confirmation shown` : payH.error);
    const amendH = payH.ok ? await amend(payH.paymentReference, H.email, { tripTime: later }) : null;
    record("Ledger failing: a customer amendment is still accepted", amendH?.accepted ? "PASS" : "FAIL", `10:00 → ${later}: ${amendText(amendH)}`);
    need(payH.ok, "the outage booking did not complete");

    stopTail(tail);
    tail = null;
    await deploy("shadow");
    await waitFor("the working ledger", async () => (await ledgerStatus(D[4])) === 200);
    tail = startTail("shadow");
    await sleep(15_000);
    const mine = (list) => list.filter((r) => r.paymentReference === payH.paymentReference && r.stage !== "released");
    const holding = (list) => list.filter((r) => r.stage !== "released");
    const afterOutage = await claimsOn(D[4]);
    record(
      "After recovery, before any protection pass: the outage booking holds nothing, and the old released entries hold nothing",
      mine(afterOutage).length === 0 && holding(afterOutage).length === 0 ? "PASS" : "FAIL",
      entryList(afterOutage),
    );
    const pass1 = await api("POST", "/owner/reservations/activation", { owner: true, body: { dryRun: false } });
    await sleep(3000);
    const after1 = await claimsOn(D[4]);
    const h1 = mine(after1);
    record(
      "First protection pass: the outage booking is recorded exactly once, at its amended time",
      pass1.status === 200 && h1.length === 1 && h1[0].stage === "confirmed" && londonTime(h1[0].startMs + 30 * 60_000) === later ? "PASS" : "FAIL",
      `activation HTTP ${pass1.status}; entries for the booking: ${h1.length} (${entryList(h1)}); all entries that day: ${entryList(after1)}`,
    );
    const pass2 = await api("POST", "/owner/reservations/activation", { owner: true, body: { dryRun: false } });
    await sleep(3000);
    const after2 = await claimsOn(D[4]);
    record(
      "Second protection pass: still exactly one entry for that booking, nothing added that day, released entries unchanged",
      pass2.status === 200 && mine(after2).length === 1 && holding(after2).length === holding(after1).length && after2.filter((r) => r.stage === "released").length === after1.filter((r) => r.stage === "released").length ? "PASS" : "FAIL",
      `activation HTTP ${pass2.status}; entries for the booking: ${mine(after2).length}; holding time that day: ${holding(after2).length} (was ${holding(after1).length}); released: ${after2.filter((r) => r.stage === "released").length}`,
    );
    } else {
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
    for (const d of [...D.slice(1, 6), ...D.slice(7)]) {
      const live = (await claimsOn(d)).filter((r) => r.live);
      need(live.length === 0, `test day ${d} is not free after the activation step (${live.length} live entries)`);
    }

    const shadowPrices = await priceTable();
    record("Watch-only: prices are identical to the baseline", samePrices(basePrices, shadowPrices) ? "PASS" : "FAIL", showPrices(shadowPrices));

    // A stand-in for the owner's phone, so the notifications themselves can be read.
    try {
      const status = await api("GET", "/owner/push", { owner: true });
      need(status.status === 200 && status.json?.publicKey, `owner notifications status: HTTP ${status.status}`);
      // Test devices left by earlier runs are removed. Anything else registered on staging is left alone and counted.
      const LABEL = "Watch-only staging test";
      const already = Array.isArray(status.json.devices) ? status.json.devices : [];
      for (const old of already.filter((x) => x?.label === LABEL)) await api("POST", "/owner/push/unsubscribe", { owner: true, body: { endpointId: old.endpointId } }).catch(() => undefined);
      const others = already.filter((x) => x?.label !== LABEL).length;
      const d = new PushDevice();
      // Registered the way a phone's browser does it: tied to the Worker's own notification key.
      let tied = true;
      try {
        await d.start(String(status.json.publicKey));
      } catch {
        tied = false;
        d.stop();
        await d.start("");
      }
      const sub = await api("POST", "/owner/push/subscribe", { owner: true, body: { subscription: { endpoint: d.endpoint, keys: d.keys }, label: LABEL } });
      need(sub.status === 200, `registering the test device: HTTP ${sub.status}`);
      device = d;
      const t0 = Date.now();
      const markPush = tail.text.length;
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
      const setup = `registered ${tied ? "with the Worker's notification key, as a phone's browser does" : "without the Worker's key (the keyed form was not accepted)"}; other devices registered on staging: ${others}; "New paid bookings" notifications on: ${status.json?.prefs?.bookings}`;
      if (got.length && got[0]?.title && got[0].title !== "(unreadable)") {
        record("Test device attached: owner notifications sent by the staging Worker are received and read", "PASS", `test notification received: "${got[0].title}"; ${setup}`);
      } else {
        const text = tail.text.slice(markPush);
        record(
          "Test device attached, but the test notification did not arrive",
          "FAIL",
          `last test call HTTP ${test?.status}: sent ${test?.json?.sent}, removed ${test?.json?.removed}; device connection ${d.closed ? "closed" : "open"}; messages from the push service: ${d.seen.join(", ") || "none"}; sends the Worker logged as failed: ${tally(pushFailures(text)) || "none"}; calls the staging Worker's own guard blocked: ${tally(blockedCalls(text)) || "none"}; ${setup}; alerts below are judged from the ledger's clash flag`,
        );
        await api("POST", "/owner/push/unsubscribe", { owner: true, body: { endpoint: device.endpoint } }).catch(() => undefined);
        device.stop();
        device = null;
      }
    } catch (error) {
      record("No test device could be attached for notifications", "FAIL", `${error instanceof Error ? error.message.slice(0, 160) : error}; alerts below are judged from the ledger's clash flag`);
      device?.stop();
      device = null;
    }

    // ── Reservation expiry: two unpaid pages are opened now and looked at again after their 45 minutes (see the end) ──
    const X = await openPage(D[7], "10:00", "X");
    const W = await openPage(D[8], "10:00", "W");
    need(X.ok && W.ok, `the expiry test's payment pages: ${describe(X)}; ${describe(W)}`);
    await sleep(2500);
    const holdOf = async (day, page) => (await claimsOn(day)).find((r) => r.checkoutId && r.checkoutId === page.checkoutId);
    const holdMinutes = (h) => (h?.expiresAtMs ? (h.expiresAtMs - h.createdAtMs) / 60_000 : null);
    const xHold0 = await holdOf(D[7], X);
    const wHold0 = await holdOf(D[8], W);
    const fortyFive = (h) => h?.stage === "held" && h.live && holdMinutes(h) !== null && Math.abs(holdMinutes(h) - 45) <= 0.5;
    record(
      "Reservation expiry: an unpaid payment page holds its time on the ledger for 45 minutes (a 30-minute page plus 15 minutes, as enforcement would)",
      fortyFive(xHold0) && fortyFive(wHold0) ? "PASS" : "FAIL",
      `first page: ${xHold0 ? `${xHold0.stage}, ${holdMinutes(xHold0)?.toFixed(1) ?? "?"} minutes` : "not recorded"}; second page (another day): ${wHold0 ? `${wHold0.stage}, ${holdMinutes(wHold0)?.toFixed(1) ?? "?"} minutes` : "not recorded"}`,
    );
    const markY = tail.text.length;
    const Y = await openPage(D[7], "10:00", "Y");
    await sleep(2500);
    const yHold0 = Y.ok ? await holdOf(D[7], Y) : null;
    record(
      "While that hold is live, another customer asking for the same time still gets a payment page; the ledger keeps the first customer as the holder and notes the clash",
      Y.ok && !yHold0?.live && reservationLogs(tail, markY).filter((l) => /\] shadow /.test(l)).length === 1 ? "PASS" : "FAIL",
      `second customer: ${describe(Y)}; on the ledger: ${yHold0 ? (yHold0.live ? "also holding" : yHold0.stage) : "not holding"}; clash notes in the Worker log: ${reservationLogs(tail, markY).filter((l) => /\] shadow /.test(l)).length}`,
    );

    // ── One time, two customers with payment pages open; the LATER customer pays first ─────────
    const A = await openPage(D[1], "10:00", "A");
    need(A.ok, `the first customer's payment page: ${describe(A)}`);
    await sleep(2000);
    let day1 = await claimsOn(D[1]);
    const aHold = day1.find((r) => r.checkoutId === A.checkoutId);
    const life = aHold?.payableUntilMs ? (aHold.payableUntilMs - aHold.createdAtMs) / HOUR : null;
    if (aHold && aHold.stage === "held" && aHold.payableUntilMs == null) {
      // The ledger does not copy the real page's lifetime (its own hold is 45 minutes): the page itself is as today.
      const open = await pageStatus(A.checkoutId);
      record("Watch-only: the customer's payment page itself is untouched (the ledger keeps its own 45-minute hold and does not copy or change the page's lifetime)", open === "open" ? "PASS" : "FAIL", `the page is ${open}`);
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

    if (!SHORT) {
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
        payA2.ok && payB2.ok && a2Claim?.stage === "confirmed" && !a2Claim.conflict && b2Claim?.conflict && (b2Told === null || clash(b2Told).length === 1) ? "PASS" : "FAIL",
        payA2.ok && payB2.ok ? `first: ${a2Claim ? `${a2Claim.stage}${a2Claim.conflict ? ", flagged" : ", not flagged"}` : "no entry"}; second: ${b2Claim ? (b2Claim.conflict ? `flagged as a clash ("${b2Claim.conflict.reason}")` : "confirmed, NOT flagged") : "no entry"}; notifications: ${told(b2Told)}` : `${payA2.ok ? "" : payA2.error} ${payB2.ok ? "" : payB2.error}`,
      );
      // ── Duplicate protection: the same payment is confirmed again (a reloaded confirmation page, a repeated notice) ──
      if (payB2.ok) {
        const tDup = Date.now();
        const repeats = [];
        for (let i = 0; i < 2; i++) repeats.push(await api("POST", "/payments/confirm", { body: { checkoutId: B2.checkoutId } }));
        const dupTold = await alertsSince(tDup, 15_000);
        day5 = await claimsOn(D[5]);
        const b2Entries = day5.filter((r) => r.paymentReference && r.paymentReference === payB2.paymentReference && r.stage === "confirmed").length;
        record(
          "Duplicate protection: confirming the same payment two more times does not add a second ledger entry or send the owner anything again",
          b2Entries === 1 && day5.filter((r) => r.stage === "confirmed").length === 2 && (dupTold === null || dupTold.length === 0) ? "PASS" : "FAIL",
          `the repeats answered HTTP ${repeats.map((r) => r.status).join(" and ")}; ledger entries for that booking: ${b2Entries}; confirmed entries for that time: ${day5.filter((r) => r.stage === "confirmed").length}; notifications: ${told(dupTold)}`,
        );
      }
    } else {
      record("Two customers with pages open for one time, paying in the order they arrived", "FAIL", `first: ${describe(A2)}; second: ${describe(B2)}`);
    }

    }

    if (!SHORT) {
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

    }

    if (!SHORT) {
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
    if (dTold !== null) {
      record("…and the owner gets the usual new-booking notification, once, with no clash alert", titled(dTold, NEW_BOOKING_TITLE).length === 1 && clash(dTold).length === 0 ? "PASS" : "FAIL", `notifications: ${told(dTold)}`);
    }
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

    }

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
    if (amendA?.accepted && amTold !== null) {
      record("The owner is alerted when a customer's amendment creates a clash", clash(amTold).length >= 1 ? "PASS" : "FAIL", `ledger: ${aNew?.conflict ? "flagged as a clash" : "not flagged"}; notifications: ${told(amTold)}`);
    }

    // ── The same customer changes their booking and starts payment again ─────────────────────
    // (What the website does today: the earlier unpaid page is closed and a new one made. Here the time moves by 15 minutes.)
    await section("The same customer changing their booking", async () => {
    const kWho = { email: nextEmail(), own: { quoteTransactionId: `wo-${crypto.randomUUID()}`, ...(T.booking.mobileNumber ? { mobileNumber: "07700900199" } : {}) } };
    const K1 = await openPage(D[9], "10:00", "K", kWho);
    await sleep(2500);
    const markK = tail.text.length;
    const K2 = K1.ok ? await openPage(D[9], "10:15", "K", { ...kWho, replaces: K1.checkoutId }) : null;
    await sleep(4000);
    const k1Page = K1.ok ? await pageStatus(K1.checkoutId) : describe(K1);
    let day9 = await claimsOn(D[9]);
    const k1Hold = K1.ok ? day9.find((r) => r.checkoutId === K1.checkoutId) : null;
    const k2Hold = K2?.ok ? day9.find((r) => r.checkoutId === K2.checkoutId) : null;
    const kNotes = reservationLogs(tail, markK).filter((l) => /\] shadow /.test(l)).length;
    record(
      "A customer who changes their booking (10:00 → 10:15) and starts payment again gets a new payment page, and their earlier unpaid page is closed (as today)",
      K2?.ok && k1Page !== "open" ? "PASS" : "FAIL",
      `new page: ${K2 ? describe(K2) : `not run (${describe(K1)})`}; earlier page: ${k1Page}`,
    );
    record(
      "…and on the ledger the hold moves to the new page: the replaced page no longer holds the time",
      k2Hold?.live && !k1Hold?.live ? "PASS" : "FAIL",
      `replaced page: ${k1Hold ? (k1Hold.live ? "still holding the time" : k1Hold.stage) : "no entry"}; new page: ${k2Hold ? (k2Hold.live ? "holding" : k2Hold.stage) : "not recorded as holding"}; clash notes in the Worker log: ${kNotes} (the new page is first checked while the old one is still open, so one note is expected)`,
    );
    const tK = Date.now();
    const payK = K2?.ok ? await payPage(K2.checkoutId, "replace-k") : { ok: false, error: "no page", paymentReference: "" };
    const kTold = await alertsSince(tK);
    day9 = await claimsOn(D[9]);
    const kPaid = payK.ok ? day9.find((r) => r.stage === "confirmed" && r.paymentReference && r.paymentReference === payK.paymentReference) ?? day9.find((r) => r.stage === "confirmed") : null;
    record(
      "…and when they pay, their booking is not reported as clashing with their own replaced page",
      payK.ok && kPaid && !kPaid.conflict && clash(kTold).length === 0 ? "PASS" : "FAIL",
      payK.ok ? `ledger: ${kPaid ? (kPaid.conflict ? `flagged as a clash ("${kPaid.conflict.reason}")` : "confirmed, not flagged") : "no entry found"}; notifications: ${told(kTold)}` : payK.error,
    );
    });

    // ── A job given to another driver ───────────────────────────────────────────────────────
    // A fictional driver with a saved profile. His email is a plus-address of the staging tester inbox, and the
    // staging Worker can only email that inbox.
    const entryOf = async (day, ref) => (ref ? (await claimsOn(day)).find((r) => r.stage === "confirmed" && r.paymentReference === ref) : null);
    const who = (e) => (e ? `driver "${e.driver}", vehicle "${e.vehicle}"` : "no entry");
    const answer = (r) => (r ? `HTTP ${r.status}${r.json?.error ? ` (${String(r.json.error).slice(0, 90)})` : ""}` : "not run");
    await section("A job given to another driver", async () => {
    const DRIVER = { first: "Wotest", email: `${tUser}+wo40@${tDomain}`, mobile: "07700900140", make: "Skoda", model: "Superb", colour: "Grey", reg: "WO40 TST" };
    const profile = await api("POST", "/driver/vehicle", { owner: true, body: { createNew: true, displayName: DRIVER.first, email: DRIVER.email, mobile: DRIVER.mobile, make: DRIVER.make, model: DRIVER.model, colour: DRIVER.colour, registration: DRIVER.reg } });
    const profiles = (await api("GET", "/driver/vehicle/profiles", { owner: true })).json?.profiles ?? [];
    const profileKey = String(profiles.find((p) => String(p?.displayName ?? "").toLowerCase() === DRIVER.first.toLowerCase())?.profileKey ?? "");
    const jobFor = async (day, ref) => {
      for (let i = 0; i < 8; i++) {
        const r = await api("GET", `/driver/jobs?date=${day}`, { owner: true });
        const job = (r.json?.jobs ?? []).find((j) => j?.paymentReference && j.paymentReference === ref);
        if (job?.token) return job;
        await sleep(4000);
      }
      return null;
    };
    const assign = (token) =>
      api("POST", "/driver/assign", { owner: true, body: { token, driverFirstName: DRIVER.first, driverEmail: DRIVER.email, driverMobile: DRIVER.mobile, driverCarMake: DRIVER.make, driverCarModel: DRIVER.model, driverCarColour: DRIVER.colour, driverReg: DRIVER.reg, driverPayAmount: "20", ...(profileKey ? { driverProfileKey: profileKey } : {}) } });
    const G1 = await openPage(D[10], "10:00", "G1");
    const payG1 = G1.ok ? await payPage(G1.checkoutId, "driver-g1") : { ok: false, error: describe(G1), paymentReference: "" };
    const G2 = await openPage(D[11], "10:00", "G2");
    const payG2 = G2.ok ? await payPage(G2.checkoutId, "driver-g2") : { ok: false, error: describe(G2), paymentReference: "" };
    if (payG1.ok && payG2.ok) {
      // (a) The driver accepts from the link in the assignment email.
      const g1Owner = await entryOf(D[10], payG1.paymentReference);
      const job1 = await jobFor(D[10], payG1.paymentReference);
      const as1 = job1 ? await assign(job1.token) : null;
      const acceptToken = as1?.json?.acceptUrl ? new URL(as1.json.acceptUrl).searchParams.get("token") || "" : "";
      if (acceptToken.length >= 4) secrets.push(acceptToken);
      const g1Pending = await entryOf(D[10], payG1.paymentReference);
      const acc1 = acceptToken ? await api("POST", "/driver-accept/confirm", { body: { token: acceptToken, action: "accept" } }) : null;
      await sleep(4000);
      const g1Accepted = await entryOf(D[10], payG1.paymentReference);
      const sent1 = as1?.status === 200 ? "sent" : as1?.status === 502 ? "not sent from staging (the job was still offered to the driver)" : "";
      record(
        "Reassignment: while the other driver has not answered yet, the job's time stays with the owner on the ledger",
        job1 && acceptToken && g1Pending && g1Owner && g1Pending.driver === g1Owner.driver ? "PASS" : "FAIL",
        `driver profile saved: ${answer(profile)}; job found: ${job1 ? "yes" : "no"}; offered to the driver: ${answer(as1)}${sent1 ? `, assignment email ${sent1}` : ""}; ledger: ${who(g1Pending)}`,
      );
      record(
        "Reassignment: when the other driver accepts from the emailed link, the ledger moves the job's time from the owner to that driver",
        acc1?.status === 200 && g1Accepted && g1Owner && g1Accepted.driver !== g1Owner.driver ? "PASS" : "FAIL",
        `driver's acceptance: ${answer(acc1)}${acc1?.json?.assignmentStatus ? `, ${acc1.json.assignmentStatus}` : ""}; ledger before: ${who(g1Owner)}; after: ${who(g1Accepted)}`,
      );

      // (b) The driver accepts inside the driver portal (signed in through his own "My Jobs" link).
      const access = acc1?.json?.portalUrl ? new URL(acc1.json.portalUrl).searchParams.get("access") || "" : "";
      if (access.length >= 4) secrets.push(access);
      const exchanged = access ? await api("POST", "/driver/portal/exchange", { body: { access } }) : null;
      const session = String(exchanged?.json?.sessionToken ?? "");
      if (session.length >= 4) secrets.push(session);
      const g2Owner = await entryOf(D[11], payG2.paymentReference);
      const job2 = await jobFor(D[11], payG2.paymentReference);
      const as2 = job2 ? await assign(job2.token) : null;
      const acc2 = session && job2 && as2 && (as2.status === 200 || as2.status === 502) ? await api("POST", "/driver/assignment", { headers: { "X-Driver-Session": session }, body: { token: job2.token, action: "accept" } }) : null;
      await sleep(4000);
      const g2Accepted = await entryOf(D[11], payG2.paymentReference);
      if (acc2) {
        record(
          "Reassignment: when the other driver accepts in the driver portal, the ledger moves the job's time from the owner to that driver",
          acc2.status === 200 && g2Accepted && g2Owner && g2Accepted.driver !== g2Owner.driver ? "PASS" : "FAIL",
          `driver's acceptance: ${answer(acc2)}; ledger before: ${who(g2Owner)}; after: ${who(g2Accepted)}`,
        );
      } else {
        record("Reassignment: acceptance inside the driver portal could not be tested", "INFO", `driver portal sign-in: ${access ? answer(exchanged) : "no My Jobs link was issued"}; job found: ${job2 ? "yes" : "no"}; offered to the driver: ${answer(as2)}`);
      }

      // (c) The owner takes that job back.
      const back = job2 && acc2?.status === 200 ? await api("POST", "/driver/deassign", { owner: true, body: { token: job2.token } }) : null;
      if (back) {
        await sleep(4000);
        const g2Back = await entryOf(D[11], payG2.paymentReference);
        record(
          "Reassignment: when the owner takes the job back, the ledger moves its time back to the owner",
          back.status === 200 && g2Back && g2Owner && g2Back.driver === g2Owner.driver ? "PASS" : "FAIL",
          `taking the job back: ${answer(back)}; ledger before the driver had it: ${who(g2Owner)}; while he had it: ${who(g2Accepted)}; after taking it back: ${who(g2Back)}`,
        );
      }
      const others = await Promise.all([pageStatus(X.checkoutId), pageStatus(W.checkoutId)]);
      record("Giving a job to another driver and taking it back closes no customer's payment page", others.every((x) => x === "open") ? "PASS" : "FAIL", `two other customers' open pages: ${others.join(", ")}`);
    } else {
      record("Reassignment could not be tested: the two test bookings did not complete", "FAIL", `${payG1.ok ? "" : payG1.error} ${payG2.ok ? "" : payG2.error}`.trim());
    }
    });

    // ── The owner's own edit of a booking's time (Owner Dashboard → Edit booking) ───────────────
    await section("The owner's own edit", async () => {
      const E1 = await openPage(D[12], "10:00", "E1");
      const payE1 = E1.ok ? await payPage(E1.checkoutId, "edit-e1") : { ok: false, error: describe(E1), paymentReference: "" };
      const E2 = await openPage(D[12], "16:00", "E2");
      const payE2 = E2.ok ? await payPage(E2.checkoutId, "edit-e2") : { ok: false, error: describe(E2), paymentReference: "" };
      need(payE1.ok && payE2.ok, `the owner-edit test bookings did not complete: ${payE1.ok ? "" : payE1.error} ${payE2.ok ? "" : payE2.error}`);
      const ownerEdit = (time) => api("POST", "/paid-bookings/edit", { owner: true, body: { paymentReference: payE1.paymentReference, tripTime: time, keepAgreedFare: true } });
      const e1Before = await entryOf(D[12], payE1.paymentReference);
      const edit1 = await ownerEdit("13:00");
      await sleep(4000);
      const day12 = await claimsOn(D[12]);
      const e1Old = day12.find((r) => r.id === e1Before?.id);
      const e1New = day12.find((r) => r.stage === "confirmed" && r.paymentReference === payE1.paymentReference && r.id !== e1Before?.id);
      record(
        "The owner moves a booking to a free time (10:00 → 13:00): the change is saved as today, the old time is released on the ledger and the new time recorded",
        edit1.status === 200 && e1Old?.stage === "released" && e1New && !e1New.conflict && londonTime(e1New.startMs + 30 * 60_000) === "13:00" ? "PASS" : "FAIL",
        `edit: ${answer(edit1)}; old entry: ${e1Old?.stage ?? "not found"}; new entry: ${e1New ? `${e1New.stage} from ${londonTime(e1New.startMs)}${e1New.conflict ? ", flagged" : ", not flagged"}` : "not found"}`,
      );
      const tE = Date.now();
      const edit2 = await ownerEdit("16:00");
      const eTold = await alertsSince(tE);
      const day12b = await claimsOn(D[12]);
      const e1Clash = day12b.find((r) => r.stage === "confirmed" && r.paymentReference === payE1.paymentReference);
      record(
        "The owner moves it into a time another paid booking has (13:00 → 16:00): saved as today, recorded at the new time as a clash, and the owner is alerted once",
        edit2.status === 200 && e1Clash?.conflict && londonTime(e1Clash.startMs + 30 * 60_000) === "16:00" && (eTold === null || clash(eTold).length === 1) ? "PASS" : "FAIL",
        `edit: ${answer(edit2)}; ledger: ${e1Clash ? `${e1Clash.stage} from ${londonTime(e1Clash.startMs)}${e1Clash.conflict ? `, flagged ("${e1Clash.conflict.reason}")` : ", not flagged"}` : "no confirmed entry"}; notifications: ${told(eTold)}`,
      );
    });

    if (!SHORT) {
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
    const tH = Date.now();
    const payH = H.ok ? await payPage(H.checkoutId, "broken-h") : { ok: false, error: "no page", paymentReference: "" };
    record("Ledger failing: the payment completes and the booking is confirmed", payH.ok ? "PASS" : "FAIL", payH.ok ? `pay button "${payH.label}"; confirmation shown` : payH.error);
    const hTold = payH.ok ? await alertsSince(tH) : null;
    if (hTold !== null) {
      record("Ledger failing: the owner still gets the usual new-booking notification, and nothing else", titled(hTold, NEW_BOOKING_TITLE).length === 1 && hTold.length === 1 ? "PASS" : "FAIL", `notifications: ${told(hTold)}`);
    }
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
    tail = startTail("shadow");
    await sleep(15_000);
    let day4 = await claimsOn(D[4]);
    // Only entries still holding time count: released ones from earlier runs can sit on a "free" day.
    const before = day4.filter((r) => r.stage !== "released").length;
    const beforeList = entryList(day4);
    const again = await api("POST", "/owner/reservations/activation", { owner: true, body: { dryRun: false } });
    await sleep(3000);
    day4 = await claimsOn(D[4]);
    const hClaim = day4.find((r) => r.stage === "confirmed" && r.paymentReference && r.paymentReference === payH.paymentReference);
    record(
      "After the failure: the booking taken meanwhile was not on the ledger; running the activation step again puts it on record at its amended time",
      before === 0 && again.status === 200 && hClaim ? "PASS" : "FAIL",
      `entries for that day before: ${before} (${beforeList}); activation step HTTP ${again.status} (recorded ${again.json?.paidBookings?.claimed ?? "?"} bookings, held ${again.json?.openPaymentPages?.held ?? "?"} open pages); booking now on the ledger: ${hClaim ? `yes, ${londonTime(hClaim.startMs)} to ${londonTime(hClaim.endMs)}` : "no"}`,
    );
    // The activation step was run twice in this test. A booking that was already on record must appear once.
    const day5End = await claimsOn(D[5]);
    const onRecord = day5End.filter((r) => r.stage === "confirmed");
    const perBooking = new Map();
    for (const r of onRecord) perBooking.set(r.paymentReference, (perBooking.get(r.paymentReference) ?? 0) + 1);
    const most = Math.max(0, ...perBooking.values());
    record("Running the activation step again does not duplicate bookings already on record", perBooking.size >= 1 && most === 1 ? "PASS" : "FAIL", `${perBooking.size} paid booking(s) on that day; most entries for one booking: ${most}`);

    // ── Reservation expiry, continued: wait until the two 45-minute holds made earlier have really lapsed ──
    const xHold1 = (await claimsOn(D[7])).find((r) => r.id === xHold0?.id);
    const wHold1 = (await claimsOn(D[8])).find((r) => r.id === wHold0?.id);
    const lapseAt = Math.max(xHold1?.expiresAtMs ?? 0, wHold1?.expiresAtMs ?? 0, xHold0?.expiresAtMs ?? 0, wHold0?.expiresAtMs ?? 0);
    need(lapseAt > 0, "the expiry test's holds were not found on the ledger");
    if (Date.now() < Math.min(xHold0?.expiresAtMs ?? 0, wHold0?.expiresAtMs ?? 0) - 30_000) {
      const unchanged = xHold1?.expiresAtMs === xHold0?.expiresAtMs && wHold1?.expiresAtMs === wHold0?.expiresAtMs;
      record(
        "Nothing in this run so far (other bookings, a failing ledger, the activation step run again) lengthened or shortened those two holds",
        unchanged && xHold1?.live && wHold1?.live ? "PASS" : "FAIL",
        `first: ${xHold1 ? `${xHold1.stage}, ends ${londonTime(xHold1.expiresAtMs ?? 0)}` : "not found"} (was ${londonTime(xHold0?.expiresAtMs ?? 0)}); second: ${wHold1 ? `${wHold1.stage}, ends ${londonTime(wHold1.expiresAtMs ?? 0)}` : "not found"} (was ${londonTime(wHold0?.expiresAtMs ?? 0)})`,
      );
    }
    // ── Refunds (Stripe test mode). This phase only, a separate staging config sets the two SumUp-named settings
    // the refund engine requires to dummy values; the next deploy removes them. SumUp itself is never called:
    // the staging Worker blocks its address, and these are Stripe payments.
    await section("Refunds", async () => {
      need(CONFIGS.refunds, "the refund config is missing");
      const sumUpSettings = async () => (await api("GET", "/payment-status")).json?.sumUpConfigured;
      const before = await sumUpSettings();
      const R1 = await openPage(D[13], "10:00", "R1");
      const payR1 = R1.ok ? await payPage(R1.checkoutId, "refund-r1") : { ok: false, error: describe(R1), paymentReference: "" };
      const R2 = await openPage(D[13], "14:00", "R2");
      const payR2 = R2.ok ? await payPage(R2.checkoutId, "refund-r2") : { ok: false, error: describe(R2), paymentReference: "" };
      need(payR1.ok && payR2.ok, `the refund test bookings did not complete: ${payR1.ok ? "" : payR1.error} ${payR2.ok ? "" : payR2.error}`);
      const r1Entry = await entryOf(D[13], payR1.paymentReference);
      const r2Entry = await entryOf(D[13], payR2.paymentReference);
      stopTail(tail);
      tail = null;
      await deploy("refunds");
      try {
      await waitFor("the refund config", async () => (await sumUpSettings()) === true && (await modeNow()) === "shadow");
      tail = startTail("refunds");
      await sleep(15_000);
      record("Refund config deployed: watch-only, and the two dummy SumUp-named settings present for this phase only", before === false ? "PASS" : "FAIL", `SumUp-named settings before: ${before ? "present" : "absent"}; during: present`);

      const refund = (ref, actionKind, key, extra = {}) =>
        api("POST", "/bookings/refund", { owner: true, body: { paymentReference: ref, confirmOwnerKey: OWNER_KEY, actionKind, idempotencyKey: key, reasonCategory: "other", ownerNotes: "Watch-only staging refund test", ...extra } });
      const money = (r) => (r?.json ? `HTTP ${r.status}; ok ${r.json.ok}; refunded now £${r.json.refundAmountValue ?? "?"}; refunded in total £${r.json.cumulativeRefunded ?? "?"}; payment ${r.json.paymentStatus ?? "?"}; booking ${r.json.operationalStatus ?? r.json.status ?? "?"}${r.json.alreadyProcessed ? "; already processed" : ""}${r.json.error ? `; error: ${String(r.json.error).slice(0, 120)}` : ""}` : `HTTP ${r?.status}`);

      // Full refund and cancel.
      const k1 = crypto.randomUUID();
      const tR = Date.now();
      const full = await refund(payR1.paymentReference, "cancel_full_refund", k1);
      await sleep(5000);
      const rTold = await alertsSince(tR, 8000);
      const r1After = (await claimsOn(D[13])).find((r) => r.id === r1Entry?.id);
      record(
        "Full refund and cancel (Stripe test mode): the refund goes through and the booking is cancelled",
        full.status === 200 && full.json?.ok === true && Number(full.json?.cumulativeRefunded) > 0 ? "PASS" : "FAIL",
        `${money(full)}; notifications: ${told(rTold)}`,
      );
      record("…and the refunded booking's time is released on the ledger", r1After?.stage === "released" ? "PASS" : "FAIL", `ledger entry: ${r1After?.stage ?? "not found"}`);

      // The same request again (a double tap or a retried request): no second refund.
      const again = await refund(payR1.paymentReference, "cancel_full_refund", k1);
      record(
        "Duplicate protection: the same refund request sent again refunds nothing more",
        // The engine answers a repeat with the ORIGINAL result, marked "already processed": the refunded total must not grow.
        (again.status === 200 || again.status === 409) && (again.json?.ok === false || (again.json?.alreadyProcessed === true && Number(again.json?.cumulativeRefunded) === Number(full.json?.cumulativeRefunded))) ? "PASS" : "FAIL",
        money(again),
      );

      // A partial refund that keeps the booking: its time stays on record.
      const part = await refund(payR2.paymentReference, "partial_refund_keep_active", crypto.randomUUID(), { amount: 10 });
      await sleep(4000);
      const r2After = (await claimsOn(D[13])).find((r) => r.id === r2Entry?.id);
      record(
        "Partial refund (£10) that keeps the booking: the refund goes through and the booking's time stays on record",
        part.status === 200 && part.json?.ok === true && r2After?.stage === "confirmed" && r2After.startMs === r2Entry?.startMs ? "PASS" : "FAIL",
        `${money(part)}; ledger entry: ${r2After ? `${r2After.stage} from ${londonTime(r2After.startMs)}` : "not found"}`,
      );

      // After the refund the freed time can be booked again (the site's own clash rule needs a minute to catch up).
      await sleep(75_000);
      const markN = tail.text.length;
      const N = await openPage(D[13], "10:00", "N");
      await sleep(3000);
      const nHold = N.ok ? await holdOf(D[13], N) : null;
      record(
        "After the refund and cancellation, the next customer for that time gets a payment page and holds the freed time cleanly",
        N.ok && nHold?.live && reservationLogs(tail, markN).filter((l) => /\] shadow /.test(l)).length === 0 ? "PASS" : "FAIL",
        `${describe(N)}; ledger: ${nHold ? nHold.stage : "not holding"}`,
      );

      } finally {
        // Back to the watch-only config, whatever happened above: the dummy settings are removed.
        stopTail(tail);
        tail = null;
        await deploy("shadow");
        await waitFor("the watch-only config without the dummy settings", async () => (await sumUpSettings()) === false && (await modeNow()) === "shadow");
        tail = startTail("shadow");
        await sleep(10_000);
      }
      record("The dummy SumUp-named settings are removed again (watch-only config redeployed)", (await sumUpSettings()) === false ? "PASS" : "FAIL", "SumUp-named settings now: absent");
    });

    const waitMs = lapseAt + 75_000 - Date.now();
    console.log(`WAITING    ${Math.max(0, Math.ceil(waitMs / 60_000))} minutes for the 45-minute holds to lapse (they end at ${londonTime(lapseAt)} UK time)`);
    stopTail(tail);
    tail = null;
    for (let left = waitMs; left > 0; left -= 240_000) {
      await sleep(Math.min(left, 240_000));
      // Keeps the test device's connection in use, so nothing sent during the wait is lost.
      if (device?.closed) await device.reopen().catch(() => undefined);
    }
    tail = startTail("shadow");
    await sleep(15_000);
    const waited = Math.round((Date.now() - (xHold0?.createdAtMs ?? Date.now())) / 60_000);
    const xLapsed = (await claimsOn(D[7])).find((r) => r.id === xHold0?.id);
    const wLapsed = (await claimsOn(D[8])).find((r) => r.id === wHold0?.id);
    const state = (h) => (h ? (h.live ? `${h.stage}, still holding` : `${h.stage}, no longer holding`) : "no longer listed");
    record(`Reservation expiry: ${waited} minutes after the pages were opened, neither unpaid page holds its time on the ledger any more`, !xLapsed?.live && !wLapsed?.live ? "PASS" : "FAIL", `first: ${state(xLapsed)}; second: ${state(wLapsed)}`);
    const pagesNow = await Promise.all([pageStatus(X.checkoutId), Y.ok ? pageStatus(Y.checkoutId) : "not made", pageStatus(W.checkoutId)]);
    record("…and the customers' own payment pages are untouched: all still open, as today", pagesNow.every((x) => x === "open") ? "PASS" : "FAIL", `the three unpaid pages: ${pagesNow.join(", ")}`);

    // A new customer asks for the time the lapsed hold used to cover.
    const markZ = tail.text.length;
    const Z = await openPage(D[7], "10:00", "Z");
    await sleep(3000);
    const zHold = Z.ok ? await holdOf(D[7], Z) : null;
    const zNotes = reservationLogs(tail, markZ).filter((l) => /\] shadow /.test(l)).length;
    record(
      "After the hold lapsed, a new customer asking for that time gets a payment page and is recorded as holding it cleanly (no clash noted)",
      Z.ok && zHold?.live && zHold.stage === "held" && zNotes === 0 ? "PASS" : "FAIL",
      `${describe(Z)}; ledger: ${zHold ? (zHold.live ? `${zHold.stage}, holding` : zHold.stage) : "not recorded as holding"}; clash notes in the Worker log: ${zNotes}`,
    );

    // The first customer comes back and pays on the page that is still open: a late payment.
    const tX = Date.now();
    const payX = await payPage(X.checkoutId, "expiry-x");
    const xTold = await alertsSince(tX);
    const d7 = await claimsOn(D[7]);
    const xPaid = payX.ok ? d7.find((r) => r.stage === "confirmed" && r.paymentReference && r.paymentReference === payX.paymentReference) ?? d7.find((r) => r.stage === "confirmed") : null;
    record("A late payment is never refused: the customer whose hold lapsed can still pay and is confirmed", payX.ok && xPaid ? "PASS" : "FAIL", payX.ok ? `pay button "${payX.label}"; confirmation shown; ledger: ${xPaid ? xPaid.stage : "no entry found"}` : payX.error);
    record(
      "…and because another customer now holds that time, the late payment is flagged as a clash and the owner is alerted once",
      payX.ok && xPaid?.conflict && (xTold === null || clash(xTold).length === 1) ? "PASS" : "FAIL",
      `ledger: ${xPaid ? (xPaid.conflict ? `flagged ("${xPaid.conflict.reason}")` : "not flagged") : "no entry found"}; notifications: ${told(xTold)}`,
    );

    // A late payment for a time nobody else asked for: nothing to alert about.
    const tW = Date.now();
    const payW = await payPage(W.checkoutId, "expiry-w");
    const wTold = await alertsSince(tW);
    const d8 = await claimsOn(D[8]);
    const wPaid = payW.ok ? d8.find((r) => r.stage === "confirmed" && r.paymentReference && r.paymentReference === payW.paymentReference) ?? d8.find((r) => r.stage === "confirmed") : null;
    record(
      "A late payment for a time nobody else wants is confirmed with no clash flag and no clash alert",
      payW.ok && wPaid && !wPaid.conflict && clash(wTold).length === 0 ? "PASS" : "FAIL",
      payW.ok ? `ledger: ${wPaid ? `${wPaid.stage}${wPaid.conflict ? `, flagged ("${wPaid.conflict.reason}")` : ", not flagged"}` : "no entry found"}; notifications: ${told(wTold)}` : payW.error,
    );

    // The new customer then pays as well: two paid bookings now share the time.
    const tZ = Date.now();
    const payZ = Z.ok ? await payPage(Z.checkoutId, "expiry-z") : { ok: false, error: describe(Z), paymentReference: "" };
    const zTold = await alertsSince(tZ);
    const d7b = await claimsOn(D[7]);
    const zPaid = payZ.ok ? d7b.find((r) => r.stage === "confirmed" && r.paymentReference && r.paymentReference === payZ.paymentReference) : null;
    record(
      "What the owner is told when the new customer then pays as well (the moment two paid bookings share that time)",
      "INFO",
      payZ.ok ? `ledger: ${zPaid ? `${zPaid.stage}${zPaid.conflict ? `, flagged ("${zPaid.conflict.reason}")` : ", not flagged"}` : "no entry found"}; confirmed entries for that time: ${d7b.filter((r) => r.stage === "confirmed").length}; notifications: ${told(zTold)}` : payZ.error,
    );

    }

    } // end of the full / short run (not in outage-only mode)

    // ── Owner notifications over the whole run ──────────────────────────────────────────────
    await sleep(5000);
    const logged = allLogs(tail);
    const failedSends = pushFailures(logged);
    const blocked = blockedCalls(logged);
    if (device) {
      const titles = device.messages.map((m) => `"${m.notice?.title ?? "(unreadable)"}"`);
      record("Owner notifications received and read by the test device in this run", titles.length && !titles.includes('"(unreadable)"') ? "PASS" : "FAIL", tally(titles) || "none");
    }
    record("Notifications the staging Worker tried to send and could not", failedSends.length === 0 ? "PASS" : "FAIL", failedSends.length ? tally(failedSends) : "none logged");
    record("Outside addresses the staging Worker's own guard refused to call during this run", "INFO", blocked.length ? tally(blocked) : "none logged");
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
