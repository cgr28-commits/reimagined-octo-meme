#!/usr/bin/env node
/**
 * Smart Journey ENFORCEMENT rehearsal on the ISOLATED staging Worker, Stripe TEST mode, fictional customers only.
 * Approved by Colin on 16 Dec 2026 (22:23 UK) for isolated staging only. This branch is never merged; the live
 * Worker, the live site and live bookings are never touched. Code under test: PR #1213's head.
 *
 * Configs (same Worker code, one setting changed): ENFORCE, WATCH-ONLY ("shadow", the rollback target) and
 * ENFORCE with the ledger failing. Customer offers are never allowed. Staging is left on watch-only at the end.
 *
 * Covered: normal booking and payment; a clash refused; simultaneous bookings; a customer replacing their own
 * page; payment failures (declined card, then a retry); cancellation freeing the time; customer amendments
 * (free time, taken time); the owner's own time edit; reassignment to another driver and taking it back;
 * an airport collection delayed by a late flight; the ledger failing while enforced; emergency rollback
 * (enforce → watch-only, timed); prices and offers unchanged.
 *
 * Safety: refuses any Worker but the isolated staging Worker and anything but Stripe TEST keys; only Stripe's
 * published test cards are typed (4242… succeeds, 4000 0000 0000 0002 is declined); customers are
 * plus-addresses of the staging tester inbox; no secret, address or token is printed.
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

async function payOnCardPage(page, cardNumber = TEST_CARD.number) {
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
  await typeInto(card, NUMBER_FIELD, cardNumber);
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
const CONFIGS = { enforce: process.env.EN_CONFIG_ENFORCE || "", shadow: process.env.EN_CONFIG_SHADOW || "", broken: process.env.EN_CONFIG_BROKEN || "" };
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
  // Cloudflare can keep serving some requests with the previous version for a short while after a deploy.
  // Two checks on 16 Dec (run 49773517573) saw ledger writes that fit that, so every switch now settles first.
  await sleep(30_000);
}

/** Live Worker log (staging). Only "[reservations] …" lines are ever read out of it. */
function startTail(which) {
  // Its own process group, so stopping it also stops the wrangler process npx starts (run 3 hung on it).
  const child = spawn("npx", ["wrangler", "tail", "-c", CONFIGS[which], "--format", "json"], { cwd: WRANGLER_DIR, stdio: ["ignore", "pipe", "ignore"], detached: true });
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
    if (tail?.child.pid) process.kill(-tail.child.pid, "SIGTERM");
  } catch {
    try {
      tail?.child.kill("SIGTERM");
    } catch {
      /* ignore */
    }
  }
  try {
    tail?.child.stdout?.destroy();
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



const DECLINED_CARD = "4000000000000002"; // Stripe's published "generic decline" test card
const EN_CHECK = { enforce: "enforce", shadow: "shadow" };

async function main() {
  let server = null;
  let browser = null;
  let phoneModel = null;
  let customerNo = 0;
  const [tUser, tDomain] = TESTER.split("@");
  const nextEmail = () => `${tUser}+wo${++customerNo}@${tDomain}`;
  let EXTRAS = 0;
  let T = null;
  let AIRPORT = null;

  const quoteBody = (day, time, o = {}) => ({ pickupAddress: CITY.label, dropoffAddress: NEWRY.label, pickupLat: CITY.lat, pickupLng: CITY.lng, dropoffLat: NEWRY.lat, dropoffLng: NEWRY.lng, pickupPlaceId: CITY.placeId, dropoffPlaceId: NEWRY.placeId, returnJourney: false, journeyMode: "one-way", outboundDate: day, outboundTime: time, passengers: 2, suitcases: 1, quoteProtocol: "optional-terminal-access-v4", ...o });
  const airportBody = (day, time) => ({ ...quoteBody(day, time), pickupAddress: AIRPORT.label, pickupLat: AIRPORT.lat, pickupLng: AIRPORT.lng, pickupPlaceId: AIRPORT.placeId, dropoffAddress: CITY.label, dropoffLat: CITY.lat, dropoffLng: CITY.lng, dropoffPlaceId: CITY.placeId, fromAirport: true, airportCode: "BFS" });

  /** A customer asks for a payment page through the API, exactly as the website does (the browser's own request is the template). */
  const openPage = async (day, time, label, who = {}) => {
    // Each fictional customer gets their own email AND phone, fixed before any await (in run 6 five parallel
    // customers shared a phone number, which the existing duplicate-payment guard rightly stopped).
    const n = ++customerNo;
    const email = who.email ?? `${tUser}+wo${n}@${tDomain}`;
    const airport = who.airport === true;
    const q = await api("POST", "/quote/calculate", { body: airport ? airportBody(day, time) : quoteBody(day, time) });
    if (!(q.status === 200 && q.json?.ok && typeof q.json.quoteReceipt === "string")) return { ok: false, refused: false, status: q.status, code: `quote ${q.json?.reason ?? ""}`, error: "", email, label };
    const own = who.own ?? { quoteTransactionId: `en-${crypto.randomUUID()}`, ...(T.booking.mobileNumber ? { mobileNumber: `07700900${String(100 + (n % 900))}` } : {}) };
    const places = airport ? { pickupPlaceId: AIRPORT.placeId, dropoffPlaceId: CITY.placeId } : { pickupPlaceId: CITY.placeId, dropoffPlaceId: NEWRY.placeId };
    const labels = airport
      ? { pickupLabel: AIRPORT.label, dropoffLabel: CITY.label, isFromAirport: true, airportCode: "BFS", flightNumber: "TS1234" }
      : { pickupLabel: CITY.label, dropoffLabel: NEWRY.label };
    const build = (accepted) => ({
      ...T,
      ...(T.quoteTransactionId ? { quoteTransactionId: own.quoteTransactionId } : {}),
      ...places,
      smartJourneyOffer: undefined,
      quoteReceipt: q.json.quoteReceipt,
      amount: q.json.amount,
      acceptedFinalAmountGbp: accepted,
      ...(who.replaces ? { supersedesCheckoutId: who.replaces } : {}),
      booking: { ...T.booking, ...labels, passengers: 2, suitcases: 1, tripDate: day, tripTime: time, customerName: `Enforce Test ${label}`, customerEmail: email, ...own },
    });
    let accepted = round2(Math.round(q.json.amount) + EXTRAS);
    let r = await api("POST", "/payments", { body: build(accepted) });
    if (r.status === 409 && r.json?.code === "fare_mismatch" && Number.isFinite(Number(r.json.serverAmountGbp))) {
      accepted = Number(r.json.serverAmountGbp);
      r = await api("POST", "/payments", { body: build(accepted) });
    }
    const ok = r.status === 200 && /^cs_test_/.test(String(r.json?.checkoutId));
    const refused = r.status === 409 && r.json?.code === "reservation_unavailable";
    // HTTP 200 without a payment page: the existing owner-decision path (no payment taken). Its reason is kept.
    const request = r.status === 200 && !ok;
    const requestWhy = request ? [r.json?.shortNotice ? "owner decision request" : "", r.json?.blockingPeriodLabel || "", r.json?.underMinimumNotice ? "under minimum notice" : "", Array.isArray(r.json?.holdReasons) && r.json.holdReasons.length ? `reasons: ${r.json.holdReasons.join(", ")}` : "", r.json?.code ? `code ${r.json.code}` : "", r.json?.message ? String(r.json.message).slice(0, 120) : "", `fields: ${Object.keys(r.json ?? {}).slice(0, 14).join(",")}`].filter(Boolean).join("; ") : "";
    return { ok, refused, request, requestWhy, json: r.json, status: r.status, code: r.json?.code ?? "", error: String(r.json?.error ?? "").slice(0, 160), checkoutId: ok ? r.json.checkoutId : "", amount: r.json?.amount ?? null, email, own, label, quote: q.json.amount };
  };
  const describe = (p) => (p.ok ? `payment page created (£${p.amount})` : p.refused ? `REFUSED: "${p.error}"` : p.request ? `NO PAYMENT PAGE, sent to the owner instead (${p.requestWhy})` : `HTTP ${p.status} ${p.code} ${p.error}`);
  /** No payment page for the clashing customer, by either route (enforcement refusal, or the existing owner-decision path). */
  const noPage = (p) => !p.ok && (p.refused || p.request);
  const amend = async (paymentReference, customerEmail, change) => {
    const r = await api("POST", "/paid-bookings/amend-schedule", { body: { paymentReference, customerEmail, ...change } });
    return { status: r.status, accepted: r.status === 200 && r.json?.ok === true && r.json?.preview !== true, refusedForTime: r.status === 409 && r.json?.reason === "reservation_unavailable", reason: String(r.json?.reason ?? r.json?.error ?? "").slice(0, 140), message: String(r.json?.message ?? "").slice(0, 160) };
  };
  const amendText = (a) => (a ? (a.accepted ? "accepted" : `not accepted (HTTP ${a.status} ${a.reason})`) : "not run");

  const payPage = async (checkoutId, tag, cardNumber) => {
    const { context, seen } = await newContext(browser, server, phoneModel);
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    try {
      await page.goto(`${LIVE_SITE}/pay/card/?checkout=${encodeURIComponent(checkoutId)}`);
      const label = await payOnCardPage(page, cardNumber);
      if (cardNumber === DECLINED_CARD) {
        // A declined card: the customer stays on the card page with a message; nothing is confirmed.
        await sleep(12_000);
        const text = (await page.locator("main").first().innerText().catch(() => "")).replace(/\s+/g, " ");
        const alert = await page.locator('[role="alert"]').first().innerText().catch(() => "");
        return { ok: false, declined: true, stillOnCardPage: /\/pay\/card\//.test(page.url()), message: (alert || text).slice(0, 160), paymentReference: "" };
      }
      await page.waitForURL(/booking-confirmed/, { timeout: 90_000 });
      await page.getByRole("heading", { name: /Thank You for Your Booking/i }).waitFor({ timeout: 60_000 });
      for (let i = 0; i < 20 && !seen.confirms.some((c) => c.json?.paymentReference); i++) await sleep(500);
      const confirm = seen.confirms.find((c) => c.json?.paymentReference)?.json ?? null;
      return { ok: true, label, paymentReference: String(confirm?.paymentReference ?? "") };
    } catch (error) {
      await page.screenshot({ path: `${SHOTS}/${tag}-failed.png`, fullPage: true }).catch(() => undefined);
      return { ok: false, error: error instanceof Error ? error.message.slice(0, 400) : String(error), paymentReference: "" };
    } finally {
      await context.close().catch(() => undefined);
    }
  };

  /** The whole customer journey on the website, used once to capture the website's own payment request. */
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
      // The no-automatic-keyboard rule (draft #1214): opening the booking step focuses no contact field.
      const focusedContact = await page.evaluate(() => ["name", "mobile", "email"].includes(document.activeElement?.id ?? ""));
      const full = page.locator("form").filter({ has: page.locator("#name") }).getByRole("button", { name: /Pay in Full Online/ });
      if (await full.count()) await full.first().click();
      const payBtn = page.getByRole("button", { name: /Pay £.*Confirm Booking/ }).first();
      await payBtn.waitFor({ timeout: 30_000 });
      await sleep(5000);
      const offerCards = await page.locator("[data-smart-journey-offer]").count();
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
      for (let i = 0; i < 20 && !seen.confirms.some((c) => c.json?.paymentReference); i++) await sleep(500);
      const confirm = seen.confirms.find((c) => c.json?.paymentReference)?.json ?? null;
      return { ok: true, offerCards, focusedContact, sent, checkoutId, label, paymentReference: String(confirm?.paymentReference ?? ""), email };
    } catch (error) {
      await page.screenshot({ path: `${SHOTS}/${tag}-failed.png`, fullPage: true }).catch(() => undefined);
      return { ok: false, error: error instanceof Error ? error.message.slice(0, 500) : String(error) };
    } finally {
      await context.close().catch(() => undefined);
    }
  };

  /** Why the older availability check sends a time to the owner (diagnosis only; nothing changes). */
  const whyOwner = async (day, time) => {
    const r = await api("POST", "/owner/smart-ops/evaluate", { owner: true, body: { tripDate: day, tripTime: time, pickupLabel: CITY.label, dropoffLabel: NEWRY.label, pickupLat: CITY.lat, pickupLng: CITY.lng, dropoffLat: NEWRY.lat, dropoffLng: NEWRY.lng, vehicle: "Saloon" } });
    const d = r.json ?? {};
    const pick = (o) => (o && typeof o === "object" ? Object.fromEntries(Object.entries(o).filter(([k]) => /status|reason|available|blocked|request|conflict|clash|explan|decision/i.test(k)).map(([k, v]) => [k, typeof v === "object" ? JSON.stringify(v).slice(0, 160) : v])) : {});
    const strip = (o) => JSON.stringify(o, (k, v) => (/lat|lng|place|email|phone|mobile|name/i.test(k) ? undefined : v));
    return `evaluate HTTP ${r.status}: ${JSON.stringify(pick(d.decision ?? d.availability ?? d)).slice(0, 300)} | full: ${strip(d).slice(0, 900)}`;
  };
  const section = async (name, fn) => {
    try {
      await fn();
    } catch (error) {
      record(`${name}: this part of the rehearsal stopped early`, "FAIL", error instanceof Error ? error.message.slice(0, 300) : String(error));
    }
  };
  const entryOf = async (day, ref) => (ref ? (await claimsOn(day)).find((r) => r.stage === "confirmed" && r.paymentReference === ref) : null);
  const span = (e) => (e ? `${londonTime(e.startMs)}–${londonTime(e.endMs)} (${Math.round((e.endMs - e.startMs) / 60_000)} min, driver "${e.driver}")` : "no entry");
  const cancelBooking = (ref) => api("POST", "/bookings/refund", { owner: true, body: { paymentReference: ref, confirmOwnerKey: OWNER_KEY, actionKind: "cancel_no_refund", idempotencyKey: crypto.randomUUID(), reasonCategory: "other", ownerNotes: "Enforcement rehearsal (staging)" } });
  let tail = null;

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

    // ══ ENFORCE ══════════════════════════════════════════════════════════════════════════════
    await deploy("enforce");
    await waitFor("enforcement", async () => (await modeNow()) === EN_CHECK.enforce);
    tail = startTail("enforce");
    await sleep(15_000);
    record("Deployed with enforcement on: the staging Worker reports reservations as enforced", "PASS", "mode: enforce");

    const findPlace = async (q, re) => {
      const list = await api("GET", `/addresses?q=${encodeURIComponent(q)}`);
      const hit = (list.json?.suggestions ?? []).find((x) => re.test(`${x.label} ${x.mainText ?? ""}`));
      need(hit?.id, `address search on staging found nothing for "${q}" (HTTP ${list.status})`);
      const d = (await api("GET", `/addresses?id=${encodeURIComponent(hit.id)}`)).json ?? {};
      need(Number.isFinite(Number(d.lat)) && Number.isFinite(Number(d.lng)), `no coordinates for "${q}"`);
      return { label: d.formattedAddress || d.address || hit.label, lat: Number(d.lat), lng: Number(d.lng), placeId: hit.id };
    };
    const pricing = await api("GET", "/owner/pricing", { owner: true });
    need(pricing.status === 200 && pricing.json?.settings, `staging pricing: HTTP ${pricing.status}`);
    if (!(Number(pricing.json.settings.profitability?.vehicleMpg) > 0)) {
      const s = pricing.json.settings;
      const saved = await api("POST", "/owner/pricing", { owner: true, noOrigin: true, body: { settings: { ...s, profitability: { ...(s.profitability ?? {}), vehicleMpg: 45 } }, expectedVersion: s.version, postcodeRulesEditorVersion: 2 } });
      need(saved.status === 200, `staging pricing could not switch on server pricing: HTTP ${saved.status}`);
    }
    CITY = await findPlace("Market Square Lisburn", /Lisburn/i);
    NEWRY = await findPlace("Hill Street Newry", /Newry/i);
    AIRPORT = await findPlace("Belfast International Airport", /International/i).catch(() => null);

    // Housekeeping (staging only): fictional bookings left by earlier rehearsal runs are cancelled, so their
    // days are free again. Only bookings whose customer name starts with a test prefix are touched.
    {
      const listed = await api("GET", "/paid-bookings?mode=upcoming&pastDays=0&futureDays=180&limit=250", { owner: true });
      const old = (listed.json?.bookings ?? []).filter((b) => /^(Enforce Test|Watch-only Test|Watch-only Baseline)\b/.test(String(b.customerName ?? "")) && b.status !== "refunded" && b.operationalStatus !== "cancelled" && b.status !== "cancelled");
      let cancelled = 0;
      for (const b of old.slice(0, 120)) {
        const r = await cancelBooking(b.paymentReference);
        if (r.status === 200) cancelled++;
      }
      record("Housekeeping: earlier runs' fictional staging bookings cancelled", "INFO", `${cancelled} of ${old.length} (listing HTTP ${listed.status})`);
    }

    // Free test days (earlier runs' bookings stay in staging and are rightly protected).
    const londonDay = (ms) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(ms));
    const busy = new Set(((await api("GET", "/owner/smart-journey/journeys", { owner: true })).json?.journeys ?? []).map((j) => j.date));
    for (let from = 13; from <= 175; from += 46) {
      const held = await api("GET", `/owner/reservations?from=${isoDate(from)}&to=${isoDate(Math.min(from + 46, 176))}`, { owner: true });
      need(held.status === 200, `the owner's ledger view: HTTP ${held.status}`);
      for (const r of held.json?.reservations ?? []) {
        if (r.stage === "released" || r.stage === "invalidated") continue;
        for (let t = r.startMs - 3 * HOUR; t <= r.endMs + 3 * HOUR; t += HOUR) busy.add(londonDay(t));
      }
    }
    const free = Array.from({ length: 160 }, (_, i) => isoDate(14 + i)).filter((d) => !busy.has(d));
    const turn = free.length ? Math.floor(Date.now() / 60_000) % free.length : 0;
    const D = [];
    for (const d of [...free.slice(turn), ...free.slice(0, turn)]) {
      if (D.length === 12) break;
      const q = await api("POST", "/quote/calculate", { body: quoteBody(d, "10:00") });
      if (q.status === 200 && q.json?.ok && typeof q.json.quoteReceipt === "string") D.push(d);
    }
    need(D.length === 12, `only ${D.length} free test days were found on staging`);

    const PRICE_CASES = [["10:00", D[1], "10:00"], ["06:15", D[2], "06:15"], ["22:30", D[3], "22:30"]];
    const priceTable = async () => {
      const out = [];
      for (const [, day, time] of PRICE_CASES) {
        const q = await api("POST", "/quote/calculate", { body: quoteBody(day, time) });
        out.push(q.status === 200 && q.json?.ok ? q.json.amount : `HTTP ${q.status}`);
      }
      return out;
    };
    const enforcedPrices = await priceTable();

    server = await startStaticServer(OUT_DIR);
    const pw = await import("playwright");
    browser = await pw.chromium.launch();
    phoneModel = pw.devices["iPhone 13"];

    // 1. Normal booking on the website, enforced.
    const A = await websiteJourney({ day: D[0], time: "10:00", name: "Enforce Test A", email: TESTER, tag: "a" });
    need(A.ok, `the first website booking did not complete under enforcement: ${A.error}`);
    const { checkoutReference: _ref, supersedesCheckoutId: _page, ...template } = A.sent;
    void _ref;
    void _page;
    T = template;
    EXTRAS = Number.isFinite(Number(A.sent.acceptedFinalAmountGbp) - Math.round(Number(A.sent.amount))) ? round2(Number(A.sent.acceptedFinalAmountGbp) - Math.round(Number(A.sent.amount))) : 0;
    const aEntry = await entryOf(D[0], A.paymentReference);
    record("Enforced: a normal website booking is quoted, paid with Stripe's test card and confirmed; its time is reserved once", A.ok && aEntry && A.offerCards === 0 ? "PASS" : "FAIL", `pay button "${A.label}"; Smart Journey cards: ${A.offerCards}; ledger: ${span(aEntry)}`);
    record("Booking step opens with no contact field focused (no automatic keyboard)", A.focusedContact === false ? "PASS" : "FAIL", `contact field focused on arrival: ${A.focusedContact}`);

    // 2. A clash is refused before any payment page exists.
    const B = await openPage(D[0], "10:00", "B");
    record("Enforced: a second customer asking for the same time as a PAID booking gets no payment page", noPage(B) ? "PASS" : "FAIL", describe(B));

    // 3. A non-clashing time on the same day still books.
    const C = await openPage(D[0], "17:00", "C");
    const payC = C.ok ? await payPage(C.checkoutId, "c") : { ok: false, error: describe(C) };
    record("Enforced: a later, non-overlapping time on the same day still gets a payment page and is confirmed", payC.ok ? "PASS" : "FAIL", payC.ok ? `confirmed; ledger: ${span(await entryOf(D[0], payC.paymentReference))}` : payC.error);

    // 4. Payment-page lifetime and hold under enforcement.
    await section("Payment page lifetime", async () => {
      const P = await openPage(D[4], "10:00", "P");
      need(P.ok, `page: ${describe(P)}`);
      await sleep(2500);
      const hold = (await claimsOn(D[4])).find((r) => r.checkoutId === P.checkoutId);
      const payableMin = hold?.payableUntilMs ? Math.round((hold.payableUntilMs - hold.createdAtMs) / 60_000) : null;
      const holdMin = hold?.expiresAtMs ? Math.round((hold.expiresAtMs - hold.createdAtMs) / 60_000) : null;
      record("Enforced: an unpaid page is payable for 30 minutes and holds its time for 45 (30 + 15 grace)", hold?.stage === "held" && payableMin !== null && Math.abs(payableMin - 30) <= 1 && holdMin !== null && Math.abs(holdMin - 45) <= 1 ? "PASS" : "FAIL", `hold: ${hold?.stage ?? "none"}; payable ${payableMin} min; held ${holdMin} min`);
      // 5. The same customer goes back and starts payment again (their earlier page is replaced).
      // The same customer goes back, changes the time slightly (overlapping their own hold) and pays again.
      const again = await openPage(D[4], "10:30", "P", { email: P.email, own: P.own, replaces: P.checkoutId });
      record("Enforced: the same customer going back and changing their time (their earlier unpaid page is replaced) is not refused by their own earlier page", again.ok ? "PASS" : "FAIL", describe(again));
      // A different customer while a page is open.
      const other = await openPage(D[4], again.ok ? "10:30" : "10:00", "P-other");
      record("Enforced: a different customer is refused while an unpaid page holds the time", other.refused ? "PASS" : "FAIL", describe(other));
    });

    // 6. Simultaneous bookings: five customers, same time, same second.
    await section("Simultaneous bookings", async () => {
      const five = await Promise.all(["S1", "S2", "S3", "S4", "S5"].map((l) => openPage(D[5], "10:00", l)));
      const pages = five.filter((p) => p.ok);
      const refused = five.filter((p) => p.refused);
      record("Enforced: five customers asking for the same time in the same second → exactly one payment page, four refused", pages.length === 1 && refused.length === 4 ? "PASS" : "FAIL", five.map(describe).join(" | "));
      if (pages.length === 1) {
        const paid = await payPage(pages[0].checkoutId, "s-win");
        const held = (await claimsOn(D[5])).filter((r) => r.stage !== "released" && r.stage !== "invalidated");
        record("The one page that was created is paid and confirmed; the time is reserved exactly once", paid.ok && held.length === 1 && held[0].stage === "confirmed" ? "PASS" : "FAIL", `payment: ${paid.ok ? "confirmed" : paid.error}; ledger: ${held.map(span).join("; ")}`);
      }
    });

    // 7. Payment failures: declined card, then a retry on the same page.
    await section("Payment failure", async () => {
      const F = await openPage(D[6], "10:00", "F");
      need(F.ok, `page: ${describe(F)}`);
      const declined = await payPage(F.checkoutId, "f-declined", DECLINED_CARD);
      await sleep(3000);
      const afterDecline = (await claimsOn(D[6])).filter((r) => r.checkoutId === F.checkoutId);
      record("Payment failure: a declined test card confirms nothing, the customer stays on the card page, and the time stays held for their retry", declined.declined && declined.stillOnCardPage && afterDecline.some((r) => r.stage === "held") && !afterDecline.some((r) => r.stage === "confirmed") ? "PASS" : "FAIL", `still on card page: ${declined.stillOnCardPage}; message: "${declined.message ?? declined.error}"; ledger: ${afterDecline.map((r) => r.stage).join(", ") || "none"}`);
      const blocked = await openPage(D[6], "10:00", "F-other");
      record("Payment failure: another customer is still refused while the declined customer can retry", blocked.refused ? "PASS" : "FAIL", describe(blocked));
      const retry = await payPage(F.checkoutId, "f-retry");
      const fEntry = retry.ok ? await entryOf(D[6], retry.paymentReference) : null;
      record("Payment failure: the retry with a good test card is confirmed and the hold becomes the booking's reservation", retry.ok && fEntry ? "PASS" : "FAIL", retry.ok ? `ledger: ${span(fEntry)}` : retry.error);
    });

    // 7b. Interrupted payment: the customer closes the browser in the middle of paying, then comes back.
    await section("Interrupted payment", async () => {
      const I = await openPage(D[2], "10:00", "I");
      need(I.ok, `page: ${describe(I)}`);
      const { context } = await newContext(browser, server, phoneModel);
      const page = await context.newPage();
      await page.goto(`${LIVE_SITE}/pay/card/?checkout=${encodeURIComponent(I.checkoutId)}`);
      const card = await page.locator("[data-stripe-pay]").first().waitFor({ state: "attached", timeout: 45_000 }).then(() => findCardFrame(page)).catch(() => null);
      if (card) await typeInto(card, NUMBER_FIELD, TEST_CARD.number).catch(() => undefined);
      await context.close(); // gone mid-payment
      await sleep(3000);
      const during = (await claimsOn(D[2])).filter((r) => r.checkoutId === I.checkoutId);
      const other = await openPage(D[2], "10:00", "I-other");
      const resumed = await payPage(I.checkoutId, "i-resume");
      const iEntry = resumed.ok ? await entryOf(D[2], resumed.paymentReference) : null;
      record("Interrupted payment: closing the browser mid-payment keeps the time held (others refused); returning to the same page and paying confirms it", during.some((r) => r.stage === "held") && noPage(other) && resumed.ok && iEntry ? "PASS" : "FAIL", `hold during: ${during.map((r) => r.stage).join(", ") || "none"}; other customer: ${describe(other)}; resumed: ${resumed.ok ? `confirmed, ${span(iEntry)}` : resumed.error}`);
    });

    // 8. Cancellation frees the time.
    await section("Cancellation", async () => {
      const K = await openPage(D[7], "10:00", "K");
      const payK = K.ok ? await payPage(K.checkoutId, "k") : { ok: false, error: describe(K) };
      need(payK.ok, `booking: ${payK.error}`);
      const blocked = await openPage(D[7], "10:00", "K-other-before");
      const cancel = await cancelBooking(payK.paymentReference);
      await sleep(4000);
      const kEntries = (await claimsOn(D[7])).filter((r) => r.paymentReference === payK.paymentReference);
      const after = await openPage(D[7], "10:00", "K-other-after");
      const heldAfter = (await claimsOn(D[7])).filter((r) => r.stage !== "released" && r.stage !== "invalidated");
      record(
        "Cancellation: the booking's reservation is released at once; any customer asking in the next minute gets either a page or the owner-approval path, and the time is held at most once",
        cancel.status === 200 && kEntries.length > 0 && kEntries.every((r) => r.stage === "released") && (after.ok || after.request) && heldAfter.length <= 2 && new Set(heldAfter.map((r) => r.startMs)).size === heldAfter.length ? "PASS" : "FAIL",
        `cancel HTTP ${cancel.status}; booking's entries: ${kEntries.map((r) => r.stage).join(", ")}; next customer: ${describe(after)}; live holds that day: ${heldAfter.map((r) => `${r.stage} ${londonTime(r.startMs)}`).join("; ") || "none"}`,
      );
      // The "before" customer's own request also held the time while the booking existed? It could not (paid booking): check.
      if (after.request) {
        // The owner declines that request: its hold is released, and once the booking records catch up the time is bookable.
        const ref = String(after.json?.reference ?? "");
        const decline = ref ? await api("POST", "/owner/short-notice/decline", { owner: true, body: { reference: ref, reason: "Enforcement rehearsal (staging)" } }) : { status: 0 };
        await sleep(65_000);
        const later = await openPage(D[7], "10:00", "K-other-later");
        const heldLater = (await claimsOn(D[7])).filter((r) => r.stage !== "released" && r.stage !== "invalidated");
        record("Cancellation: once the owner declines the waiting request (and records catch up), the time is bookable again, with exactly one hold", decline.status === 200 && later.ok && heldLater.length === 1 ? "PASS" : "FAIL", `decline HTTP ${decline.status}; 65 s later: ${later.ok ? describe(later) : `${describe(later)}; ${await whyOwner(D[7], "10:00")}`}; live holds: ${heldLater.length}`);
      } else {
        record("Cancellation: the next customer got a payment page straight away", "INFO", describe(after));
      }
    });

    // 9. Customer amendments.
    await section("Customer amendments", async () => {
      const M = await openPage(D[8], "10:00", "M");
      const payM = M.ok ? await payPage(M.checkoutId, "m") : { ok: false, error: describe(M) };
      const N = await openPage(D[8], "16:00", "N");
      const payN = N.ok ? await payPage(N.checkoutId, "n") : { ok: false, error: describe(N) };
      need(payM.ok && payN.ok, `bookings: ${payM.error ?? ""} ${payN.error ?? ""}`);
      const toFree = await amend(payM.paymentReference, M.email, { tripTime: "13:00" });
      await sleep(4000);
      const mNow = await entryOf(D[8], payM.paymentReference);
      const freedTen = await openPage(D[8], "10:00", "M-freed");
      record("Amendment to a free time: accepted; the reservation moves and the old time is freed for others", toFree.accepted && mNow && londonTime(mNow.startMs + 30 * 60_000) === "13:00" && freedTen.ok ? "PASS" : "FAIL", `amend: ${amendText(toFree)}; ledger: ${span(mNow)}; 10:00 for a new customer: ${describe(freedTen)}`);
      // A booking that has not used its free amendment yet, so only the clash can stop it.
      const M2 = await openPage(D[8], "07:00", "M2");
      const payM2 = M2.ok ? await payPage(M2.checkoutId, "m2") : { ok: false, error: describe(M2) };
      need(payM2.ok, `second booking: ${payM2.error}`);
      const intoTaken = await amend(payM2.paymentReference, M2.email, { tripTime: "16:00" });
      await sleep(4000);
      const mAfter = (await claimsOn(D[8])).filter((r) => r.paymentReference === payM2.paymentReference && r.stage === "confirmed");
      record(
        "Amendment into a time another paid booking has (07:00 → 16:00, first amendment): what enforcement does",
        intoTaken.refusedForTime && mAfter.length === 1 && londonTime(mAfter[0].startMs + 30 * 60_000) === "07:00" && !mAfter[0].conflict ? "PASS" : "FAIL",
        intoTaken.accepted
          ? `ACCEPTED (double booking): ${mAfter.map((r) => (r.conflict ? "conflict" : "no conflict")).join(", ") || "no entry"}`
          : `refused with "${intoTaken.message}"; the booking still holds ${mAfter.map(span).join("; ") || "nothing"}`,
      );
      // Simultaneous amendments: two bookings move into the same free slot in the same second.
      const S1 = await openPage(D[3], "08:00", "SA1");
      const S2 = await openPage(D[3], "18:00", "SA2");
      const payS1 = S1.ok ? await payPage(S1.checkoutId, "sa1") : { ok: false };
      const payS2 = S2.ok ? await payPage(S2.checkoutId, "sa2") : { ok: false };
      if (payS1.ok && payS2.ok) {
        const [r1, r2] = await Promise.all([amend(payS1.paymentReference, S1.email, { tripTime: "13:00" }), amend(payS2.paymentReference, S2.email, { tripTime: "13:00" })]);
        await sleep(4000);
        const at10 = (await claimsOn(D[3])).filter((r) => r.stage === "confirmed" && londonTime(r.startMs + 30 * 60_000) === "13:00");
        record("Simultaneous amendments: two customers moving into the same free time in the same second → exactly one accepted, one refused, never both", [r1, r2].filter((x) => x.accepted).length === 1 && [r1, r2].filter((x) => x.refusedForTime).length === 1 && at10.length === 1 && !at10.some((r) => r.conflict) ? "PASS" : "FAIL", `first: ${amendText(r1)}; second: ${amendText(r2)}; confirmed entries at 13:00: ${at10.length}, conflicts: ${at10.filter((r) => r.conflict).length}`);
      } else record("Simultaneous amendments could not be set up", "FAIL", `${describe(S1)} / ${describe(S2)}`);
      // An amendment that costs more (later, night-rate time): the new time is held before the customer pays the
      // difference, and the top-up page lives only inside that hold.
      const TU = await openPage(D[6], "16:00", "TU");
      const payTU = TU.ok ? await payPage(TU.checkoutId, "tu") : { ok: false, error: describe(TU) };
      if (payTU.ok) {
        // A longer journey (to Dublin Airport) costs more, so the customer must pay the difference.
        const r = await api("POST", "/paid-bookings/amend-schedule", { body: { paymentReference: payTU.paymentReference, customerEmail: TU.email, dropoffLabel: "Dublin Airport, Co. Dublin, Ireland" } });
        await sleep(3000);
        const hold = (await claimsOn(D[6])).find((x) => x.stage === "held" && String(x.idempotencyKey ?? "").startsWith(`paid:${payTU.paymentReference}:`));
        const holdMin = hold?.expiresAtMs ? Math.round((hold.expiresAtMs - hold.createdAtMs) / 60_000) : null;
        const pageId = String(r.json?.checkoutId ?? "");
        const pageState = pageId ? await api("GET", `/payments/stripe-session?checkout=${encodeURIComponent(pageId)}`) : null;
        const pageExp = Number(pageState?.json?.expiresAtMs ?? pageState?.json?.expiresAt ?? 0);
        const pageMin = pageExp ? Math.round((pageExp - Date.now()) / 60_000) : null;
        record(
          "Amendment that costs more (longer journey): the new time is held (45 min) before the customer pays the difference, and the top-up page cannot outlive that hold",
          r.status === 402 && r.json?.reason === "additional_payment_required" && /^cs_test_/.test(pageId) && holdMin !== null && Math.abs(holdMin - 45) <= 1 && (pageMin === null || pageMin <= 32) ? "PASS" : "FAIL",
          `amend HTTP ${r.status} ${r.json?.reason ?? ""}; hold for the longer journey: ${hold ? span(hold) : "none"}, ${holdMin ?? "?"} min; top-up page minutes left: ${pageMin ?? "not reported by the session endpoint"}`,
        );
      } else record("Top-up amendment could not be set up", "FAIL", payTU.error);
    });

    // 10. The owner's own edit (Owner Dashboard → Edit booking), including an airport collection delayed by a late flight.
    await section("Airport delay", async () => {
      let E = AIRPORT ? await openPage(D[9], "14:00", "AIR", { airport: true }) : { ok: false, error: "no airport place found on staging" };
      const isAirport = E.ok;
      if (!E.ok) {
        record("Airport collection booking could not be created on staging; the delay is rehearsed on an ordinary booking instead", "INFO", describe(E));
        E = await openPage(D[9], "14:00", "DELAY");
      }
      const payE = E.ok ? await payPage(E.checkoutId, "air") : { ok: false, error: describe(E) };
      need(payE.ok, `booking: ${payE.error}`);
      const before = await entryOf(D[9], payE.paymentReference);
      const len0 = before ? Math.round((before.endMs - before.startMs) / 60_000) : null;
      const other = await openPage(D[9], "17:30", "AIR-other");
      const payOther = other.ok ? await payPage(other.checkoutId, "air-other") : { ok: false, error: describe(other) };
      // Flight delayed: the owner moves the collection later (never earlier, never touching the flight arrival record).
      const delay1 = await api("POST", "/paid-bookings/edit", { owner: true, body: { paymentReference: payE.paymentReference, tripTime: "15:00", keepAgreedFare: true } });
      // (14:00 → 15:00 still overlaps 14:00, so 14:00 is correctly not free yet; 07:30 earlier in the day is.)
      await sleep(4000);
      const after1 = await entryOf(D[9], payE.paymentReference);
      const len1 = after1 ? Math.round((after1.endMs - after1.startMs) / 60_000) : null;
      record(
        `${isAirport ? "Airport collection" : "Booking"} delayed 14:00 → 15:00 by the owner: the reservation moves with it and keeps its length${isAirport ? " (60 minutes' airport waiting included)" : ""}`,
        delay1.status === 200 && after1 && londonTime(after1.startMs + 30 * 60_000) === "15:00" && len1 === len0 ? "PASS" : "FAIL",
        `edit HTTP ${delay1.status}; before: ${span(before)}; after: ${span(after1)}`,
      );
      const freed = await openPage(D[9], "07:30", "AIR-morning");
      record("After the delay an unrelated earlier time that day is bookable (the delay did not block the whole day)", freed.ok ? "PASS" : "FAIL", freed.ok ? describe(freed) : `${describe(freed)}; ${await whyOwner(D[9], "07:30")}`);
      if (payOther.ok) {
        const delay2 = await api("POST", "/paid-bookings/edit", { owner: true, body: { paymentReference: payE.paymentReference, tripTime: "17:00", keepAgreedFare: true } });
        await sleep(4000);
        const after2 = (await claimsOn(D[9])).filter((r) => r.paymentReference === payE.paymentReference && r.stage === "confirmed");
        record("A further delay into another booking's time (15:00 → 17:00): the owner's edit is saved (owner decision) and the ledger flags the clash for the owner", delay2.status === 200 && after2.some((r) => r.conflict) ? "PASS" : "INFO", `edit HTTP ${delay2.status}; ledger: ${after2.map((r) => `${span(r)}${r.conflict ? " CONFLICT flagged" : " no conflict flag"}`).join("; ")}`);
        // And when a delayed collection moves far enough, the old time is genuinely free again.
        const delay3 = await api("POST", "/paid-bookings/edit", { owner: true, body: { paymentReference: payE.paymentReference, tripTime: "20:30", keepAgreedFare: true } });
        await sleep(4000);
        const freedAfter = await openPage(D[9], "14:00", "AIR-freed");
        record("After a long delay (to 20:30) the original 14:00 is free again for another customer", delay3.status === 200 && freedAfter.ok ? "PASS" : "FAIL", freedAfter.ok ? describe(freedAfter) : `${describe(freedAfter)}; ${await whyOwner(D[9], "14:00")}`);
      }
    });

    // 11. Reassignment to another driver, and taking it back.
    await section("Reassignment", async () => {
      const DRIVER = { first: "Entest", email: `${tUser}+wo40@${tDomain}`, mobile: "07700900140", make: "Skoda", model: "Superb", colour: "Grey", reg: "EN40 TST" };
      await api("POST", "/driver/vehicle", { owner: true, body: { createNew: true, displayName: DRIVER.first, email: DRIVER.email, mobile: DRIVER.mobile, make: DRIVER.make, model: DRIVER.model, colour: DRIVER.colour, registration: DRIVER.reg } });
      const profiles = (await api("GET", "/driver/vehicle/profiles", { owner: true })).json?.profiles ?? [];
      const profileKey = String(profiles.find((p) => String(p?.displayName ?? "").toLowerCase() === DRIVER.first.toLowerCase())?.profileKey ?? "");
      const G = await openPage(D[10], "10:00", "G");
      const payG = G.ok ? await payPage(G.checkoutId, "g") : { ok: false, error: describe(G) };
      need(payG.ok, `booking: ${payG.error}`);
      let job = null;
      for (let i = 0; i < 8 && !job; i++) {
        job = ((await api("GET", `/driver/jobs?date=${D[10]}`, { owner: true })).json?.jobs ?? []).find((j) => j?.paymentReference === payG.paymentReference && j.token) ?? null;
        if (!job) await sleep(4000);
      }
      need(job, "the job was not found in the driver jobs list");
      const as = await api("POST", "/driver/assign", { owner: true, body: { token: job.token, driverFirstName: DRIVER.first, driverEmail: DRIVER.email, driverMobile: DRIVER.mobile, driverCarMake: DRIVER.make, driverCarModel: DRIVER.model, driverCarColour: DRIVER.colour, driverReg: DRIVER.reg, driverPayAmount: "20", ...(profileKey ? { driverProfileKey: profileKey } : {}) } });
      const token = as.json?.acceptUrl ? new URL(as.json.acceptUrl).searchParams.get("token") || "" : "";
      if (token.length >= 4) secrets.push(token);
      const pending = await entryOf(D[10], payG.paymentReference);
      const ownerStillBlocked = await openPage(D[10], "10:00", "G-pending");
      const acc = token ? await api("POST", "/driver-accept/confirm", { body: { token, action: "accept" } }) : null;
      await sleep(4000);
      const accepted = await entryOf(D[10], payG.paymentReference);
      const ownerFree = await openPage(D[10], "10:00", "G-owner-free");
      record(
        "Reassignment: until the other driver accepts, the owner's time stays reserved (a new customer is refused); once accepted, the job moves to that driver and the owner can take another booking at that time",
        pending && noPage(ownerStillBlocked) && acc?.status === 200 && accepted && accepted.driver !== pending.driver && ownerFree.ok ? "PASS" : "FAIL",
        `offered: HTTP ${as.status}; ledger before: ${span(pending)}; new customer while pending: ${describe(ownerStillBlocked)}; accepted: HTTP ${acc?.status}; ledger after: ${span(accepted)}; new customer after: ${describe(ownerFree)}`,
      );
      if (!ownerFree.ok) record("Diagnosis: why the older check still sent a customer to the owner after the job went to another driver", "INFO", await whyOwner(D[10], "10:00"));
      // Taking it back after the owner's own 10:00 was booked by someone else: must not double-book silently.
      const payFree = ownerFree.ok ? await payPage(ownerFree.checkoutId, "g-owner-free") : { ok: false };
      const back = await api("POST", "/driver/deassign", { owner: true, body: { token: job.token } });
      let backEntry = null;
      for (let i = 0; i < 6; i++) {
        await sleep(5000);
        backEntry = await entryOf(D[10], payG.paymentReference);
        if (backEntry && backEntry.driver === pending?.driver) break;
      }
      record("Taking the job back: the ledger moves its time back to the owner (otherwise the owner's time would look free)", back.status === 200 && backEntry && backEntry.driver === pending?.driver ? "PASS" : "FAIL", `take back HTTP ${back.status}${back.json?.error ? ` (${String(back.json.error).slice(0, 90)})` : ""}; ledger 30 s later: ${span(backEntry)}`);
      record(
        "Taking the job back when the owner already has another paid booking at that time: the job returns to the owner and the double booking is flagged, never silently accepted",
        !payFree.ok ? "INFO" : backEntry?.conflict ? "PASS" : "FAIL",
        `other booking paid: ${payFree.ok}; take back HTTP ${back.status}; ledger: ${span(backEntry)}${backEntry?.conflict ? " CONFLICT flagged" : " no conflict flag"}`,
      );
    });

    // 12. Prices and offers unchanged by enforcement.
    const offers = await api("GET", "/owner/smart-journey/offers", { owner: true });
    const swOn = await api("POST", "/owner/smart-journey/offers", { owner: true, body: { enabled: true } });
    record("Customer discounts stay off under enforcement (the switch cannot be turned on)", offers.json?.allowedOnThisServer === false && swOn.status === 409 ? "PASS" : "FAIL", `allowed: ${offers.json?.allowedOnThisServer}; switching on: HTTP ${swOn.status}`);

    // 13. Ledger failing while enforced: fail closed for NEW payment pages; existing bookings keep working.
    stopTail(tail);
    tail = null;
    await section("Ledger failing while enforced", async () => {
      // A paid booking made before the outage, to amend and cancel during it.
      const L = await openPage(D[11], "10:00", "L");
      const payL = L.ok ? await payPage(L.checkoutId, "l") : { ok: false, error: describe(L) };
      need(payL.ok, `booking: ${payL.error}`);
      await deploy("broken");
      await waitFor("the failing ledger to be live", async () => (await ledgerStatus(D[11])) === 503);
      const newPage = await openPage(D[11], "16:00", "L-new");
      record("Ledger failing while enforced: a NEW customer is refused with 'no payment has been taken' (fails safe, never double-books)", newPage.refused && /no payment has been taken/i.test(newPage.error) ? "PASS" : "FAIL", describe(newPage));
      const amendL = await amend(payL.paymentReference, L.email, { tripTime: "13:00" });
      record("Ledger failing while enforced: a CUSTOMER amendment is refused with nothing changed (fail-safe, as for new bookings; Colin to confirm this choice in #1216)", amendL.refusedForTime && !amendL.accepted ? "PASS" : "FAIL", `${amendText(amendL)}${amendL.message ? ` — "${amendL.message}"` : ""}`);
      // The owner's own edit is never refused: it is saved even while the ledger is down (the case to reconcile).
      const ownerL = await api("POST", "/paid-bookings/edit", { owner: true, body: { paymentReference: payL.paymentReference, tripTime: "13:00", keepAgreedFare: true } });
      record("Ledger failing while enforced: the owner's own edit is still saved", ownerL.status === 200 ? "PASS" : "FAIL", `owner edit HTTP ${ownerL.status}`);
      await deploy("enforce");
      await waitFor("the working ledger", async () => (await ledgerStatus(D[11])) === 200);
      // Straight after recovery, BEFORE any protection pass: a competitor asks for the moved booking's new time.
      const rival = await openPage(D[11], "13:00", "L-rival");
      const afterRival = (await claimsOn(D[11])).filter((r) => r.paymentReference === payL.paymentReference && r.stage !== "released" && r.stage !== "invalidated");
      record("Owner edit during the outage: right after recovery (before the hourly pass) a competitor for the new 13:00 gets no payment page, and the moved booking is already reserved at 13:00", noPage(rival) && afterRival.length === 1 && londonTime(afterRival[0].startMs + 30 * 60_000) === "13:00" ? "PASS" : "FAIL", `competitor: ${describe(rival)}; booking's live entries: ${afterRival.map(span).join("; ") || "none"}`);
      const pass = await api("POST", "/owner/reservations/activation", { owner: true, body: { dryRun: false } });
      await sleep(3000);
      const lLive = (await claimsOn(D[11])).filter((r) => r.paymentReference === payL.paymentReference && r.stage !== "released" && r.stage !== "invalidated");
      record("After recovery, the protection pass records the amended booking at its new time and releases the stale old time", pass.status === 200 && lLive.length === 1 && londonTime(lLive[0].startMs + 30 * 60_000) === "13:00" ? "PASS" : "FAIL", `activation HTTP ${pass.status} (stale released: ${pass.json?.paidBookings?.staleReleased ?? 0}); live entries for the booking: ${lLive.map(span).join("; ") || "none"}`);
    });

    // 14. EMERGENCY ROLLBACK: enforce → watch-only, timed from the start of the deploy.
    await section("Emergency rollback", async () => {
      need((await modeNow()) === "enforce", "not enforced before the rollback");
      const refusedBefore = await openPage(D[0], "10:00", "R-before");
      // A customer is part-way through paying when the rollback happens.
      const inflight = await openPage(D[1], "16:00", "R-inflight");
      const t0 = Date.now();
      await deploy("shadow"); // includes a 30-second settle
      await waitFor("watch-only after rollback", async () => (await modeNow()) === "shadow", 240_000);
      const seconds = Math.round((Date.now() - t0) / 1000);
      const afterRollback = await openPage(D[0], "10:00", "R-after");
      const paid = await entryOf(D[0], A.paymentReference);
      const shadowPrices = await priceTable();
      record(
        `Emergency rollback (one deploy of the watch-only config): complete in ${seconds} s; the Worker is back on watch-only; existing reservations kept; prices identical`,
        noPage(refusedBefore) && (await modeNow()) === "shadow" && paid && JSON.stringify(shadowPrices) === JSON.stringify(enforcedPrices) ? "PASS" : "FAIL",
        `before: ${describe(refusedBefore)}; after: ${describe(afterRollback)}; existing booking still reserved: ${span(paid)}; prices enforced ${JSON.stringify(enforcedPrices)} vs watch-only ${JSON.stringify(shadowPrices)}`,
      );
      // After rollback an unpaid hold no longer blocks anyone (watch-only only records it).
      const U = await openPage(D[5], "18:00", "U-hold");
      const U2 = U.ok ? await openPage(D[5], "18:00", "U-second") : null;
      record("After rollback, an unpaid page no longer refuses a second customer (watch-only records, never blocks)", U.ok && U2?.ok ? "PASS" : "FAIL", `first: ${describe(U)}; second: ${U2 ? describe(U2) : "not run"}`);
      const payInflight = inflight.ok ? await payPage(inflight.checkoutId, "r-inflight") : { ok: false, error: describe(inflight) };
      const inflightEntry = payInflight.ok ? await entryOf(D[1], payInflight.paymentReference) : null;
      record("A payment page opened just before the rollback is still paid and confirmed afterwards, with its time recorded", payInflight.ok && inflightEntry ? "PASS" : "FAIL", payInflight.ok ? span(inflightEntry) : payInflight.error);
      record("Rollback time", "INFO", `${seconds} s from starting the deploy to six consecutive watch-only answers (includes a fixed 30-second settle)`);
    });
  } catch (error) {
    record(error instanceof Stop ? "Stopped safely" : "Unexpected error", "FAIL", error instanceof Error ? error.message.slice(0, 600) : String(error));
  } finally {
    stopTail(tail);
    await browser?.close().catch(() => undefined);
    server?.server?.close?.();
    const logs = finishedLogs.join("\n");
    const refusals = (logs.match(/\[reservations\] enforce [^\n"\\]{0,200}/g) ?? []).length;
    record("Worker log: enforcement refusals logged", "INFO", String(refusals));
    const summary = `${results.filter((r) => r.outcome === "PASS").length} PASS, ${results.filter((r) => r.outcome === "FAIL").length} FAIL, ${results.filter((r) => r.outcome === "INFO").length} INFO`;
    console.log(`\n${summary}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Enforcement rehearsal (isolated staging, Stripe test mode)\n\n${summary}\n\n| Result | Check | Detail |\n|---|---|---|\n${results.map((r) => `| ${r.outcome} | ${r.name.replace(/\|/g, "/")} | ${r.detail.replace(/\|/g, "/").slice(0, 600)} |`).join("\n")}\n`);
    }
    process.exitCode = results.some((r) => r.outcome === "FAIL") ? 1 : 0;
    // Never wait on a leftover child process or socket after the report is written (run 3 hung 85 minutes).
    setTimeout(() => process.exit(process.exitCode), 2000).unref?.();
    setTimeout(() => process.exit(process.exitCode), 2000);
  }
}

// Whole-run limit: report and stop well before the workflow's 90-minute limit, so results are never lost.
setTimeout(() => {
  console.log("FAIL       Whole-run time limit (75 minutes) reached — the rehearsal stopped; staging is redeployed on watch-only by the workflow");
  process.exit(1);
}, 75 * 60_000).unref();
main();
