#!/usr/bin/env node
/**
 * Smart Journey BELFAST–DUBLIN PILOT rehearsal on the ISOLATED staging Worker, Stripe TEST mode, fictional customers
 * only. Colin asked for the remaining staging tests of PR #1218 on 17 Dec 2026 (06:03 UK), and on 17 Dec (22:38 UK)
 * for the COMPLETE rehearsal to be repeated with both fixes together. This branch is never merged; the live Worker,
 * the live site and live bookings are never touched. Code under test: PR #1218's head with #1226 (reservation
 * length) and #1227 (emergency stop kept in the reservation ledger) merged in.
 *
 * Added for the two fixes: a return booking whose return-leg estimate is replaced by its measured time at payment;
 * a paid journey made longer and then shorter by an owner edit (the reservation follows both ways); the owner's
 * correction route (dry run); the emergency stop under simultaneous payment requests on separate connections,
 * raced against the stop and in the instant after it, with the Cloudflare location that answered each one; the
 * stop read back from every location at once; ordinary quotes and an ordinary payment during the stop.
 *
 * Covered: pilot off → no offers; pilot on → a Dublin Airport → Belfast passenger on an empty drive gets a pilot
 * fare, Lisburn → Newry does not; paying a pilot fare with Stripe's test card; an ordinary booking cannot take the
 * pilot booking's time; the source job removed → open page withdrawn and the old link refused; the emergency stop
 * (no offers, old links refused, a payment already in progress honoured); premium dates; the report; normal prices
 * unchanged with the pilot on or off. Staging is left with the pilot off, offers off and on watch-only.
 *
 * Safety: refuses any Worker but the isolated staging Worker and anything but Stripe TEST keys; only Stripe's
 * published test card is typed; customers are plus-addresses of the staging tester inbox; nothing secret is printed.
 */
import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import http from "node:http";
import https from "node:https";
import { appendFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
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

// Which Cloudflare location answered each request (the last part of the cf-ray header). Staging's settings and
// the owner's journeys live in KV, where a change shows at once only at the location that made it.
const COLOS = new Map();
/**
 * How this script talks to the staging Worker.
 *
 * Staging's settings and the owner's journeys are kept in KV, where a change shows at once only at the Cloudflare
 * location that made it (others can serve the earlier value for up to a minute). Node's own fetch drops idle
 * connections after a few seconds, so consecutive requests were answered by up to four locations, and the script
 * sometimes read a setting it had just changed as unchanged (runs of 17 and 18 Dec).
 *
 * So: ONE kept-alive connection carries every ordinary request, including the test browser's (it behaves like one
 * customer's or the owner's own connection, and always reads what it just wrote). Steps that are ABOUT different
 * locations ask for `fresh`: each such request opens its own new connection and is routed independently.
 */
const KEEP = new https.Agent({ keepAlive: true, maxSockets: 1, keepAliveMsecs: 15_000 });
function workerRequest(method, url, headers, body, { fresh = false, attempt = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const hasBody = body !== undefined && body !== null && body.length !== 0;
    const req = https.request(url, { method, agent: fresh ? false : KEEP, headers: { ...headers, ...(fresh ? { Connection: "close" } : {}), ...(hasBody ? { "Content-Length": Buffer.byteLength(body) } : {}) } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, buffer: Buffer.concat(chunks), contentType: String(res.headers["content-type"] ?? ""), ray: String(res.headers["cf-ray"] ?? "") }));
      res.on("error", reject);
    });
    req.on("error", (error) => {
      // A kept-alive connection the other end closed while it was idle: the request never arrived. Send it once more.
      if (!fresh && attempt === 0 && req.reusedSocket && (error.code === "ECONNRESET" || error.code === "EPIPE")) return resolve(workerRequest(method, url, headers, body, { fresh, attempt: 1 }));
      // A read that got no answer in two minutes changes nothing, so it is asked once more on a new connection, and said so.
      if (method === "GET" && attempt === 0 && /timed out after/.test(String(error.message))) {
        console.log(`INFO       Test setup: a read got no answer in 120 s and was asked again — ${new URL(url).pathname}`);
        return resolve(workerRequest(method, url, headers, body, { fresh: true, attempt: 1 }));
      }
      return reject(error);
    });
    req.setTimeout(120_000, () => req.destroy(new Error(`request timed out after 120 s with no answer: ${method} ${new URL(url).pathname}`)));
    if (hasBody) req.write(body);
    req.end();
  });
}
async function api(method, route, { body, owner, noOrigin, headers: extra, fresh } = {}) {
  const headers = noOrigin ? { Accept: "application/json" } : { Accept: "application/json", Origin: SITE_ORIGIN };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (owner) headers["X-Owner-Key"] = OWNER_KEY;
  if (extra) Object.assign(headers, extra);
  const r = await workerRequest(method, `${WORKER}${route}`, headers, body === undefined ? undefined : JSON.stringify(body), { fresh: fresh === true });
  const colo = r.ray.split("-").pop() || "?";
  COLOS.set(colo, (COLOS.get(colo) ?? 0) + 1);
  const text = r.buffer.toString("utf8");
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  // Diagnostics only (21 Dec, run 50907004616: quotes answered HTTP 500 with nothing to say why): what a 5xx said and where.
  if (r.status >= 500) {
    const said = text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 220);
    SERVER_ERRORS.push(`${new Date().toISOString().slice(11, 19)} ${method} ${route.split("?")[0]} HTTP ${r.status} at ${colo}${fresh ? " (own connection)" : ""}: ${said || "(empty)"}`);
  }
  return { status: r.status, json, colo };
}
const SERVER_ERRORS = [];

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
// Staging's place-details lookup has answered "Address not found" to the test runner since 20 Dec ~19:47 UTC (the live
// site answers normally). Address lookup is not what this rehearsal tests, so a 404 for one of its own test places is
// answered with fixed coordinates, and counted.
const SUGGESTION_LABELS = new Map();
const PLACE_FALLBACKS = [
  [/Lisburn/i, 54.5106, -6.0447, "Market Square, Lisburn BT28 1AG, UK"],
  [/Newry/i, 54.1746, -6.3383, "Hill St, Newry BT34, UK"],
  [/Belfast International|Aldergrove/i, 54.6575, -6.2158, "Belfast International Airport, Airport Rd, Aldergrove BT29 4AB, UK"],
  [/Dublin Airport/i, 53.4264, -6.2499, "Dublin Airport, Co. Dublin, Ireland"],
  [/City Hall/i, 54.5966, -5.9301, "Belfast City Hall, Donegall Square N, Belfast BT1 5GS, UK"],
  [/Glengormley/i, 54.6798, -5.952, "Glengormley, Newtownabbey BT36, UK"],
];
let placeFallbacksUsed = 0;
async function newContext(browser, server, device, slowMs = 0) {
  // slowMs: a slow mobile connection — every website and Worker request waits this long first.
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
    if (slowMs) await sleep(slowMs);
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
      const reply = await workerRequest(request.method(), request.url(), headers, body && body.length ? body : undefined);
      const upstream = { status: reply.status, headers: { get: (name) => (name.toLowerCase() === "content-type" ? reply.contentType || null : null) } };
      let upstreamText = reply.buffer.toString("utf8");
      {
        const u = new URL(request.url());
        if (u.pathname.endsWith("/addresses") && u.searchParams.get("q") && reply.status === 200) {
          try { for (const x of JSON.parse(upstreamText).suggestions ?? []) SUGGESTION_LABELS.set(String(x.id), `${x.label ?? ""} ${x.mainText ?? ""}`); } catch { /* ignore */ }
        }
        const pid = u.searchParams.get("id");
        if (u.pathname.endsWith("/addresses") && pid && reply.status === 404) {
          const label = SUGGESTION_LABELS.get(pid) ?? u.searchParams.get("suggestionName") ?? "";
          const f = PLACE_FALLBACKS.find(([re]) => re.test(label));
          if (f) {
            placeFallbacksUsed++;
            return route.fulfill({ status: 200, headers: { ...cors, "content-type": "application/json" }, body: JSON.stringify({ address: f[3], formattedAddress: f[3], displayAddress: f[3], placeName: f[3].split(",")[0], placeId: pid, lat: f[1], lng: f[2], countryCode: /Dublin/.test(f[3]) ? "IE" : "GB" }) });
          }
        }
      }
      if (request.method() === "POST" && /\/payments$/.test(new URL(request.url()).pathname)) {
        let j = null;
        try { j = JSON.parse(upstreamText); } catch { j = null; }
        seen.paymentAnswers = [...(seen.paymentAnswers ?? []), { status: upstream.status, code: j?.code ?? null, error: String(j?.error ?? "").slice(0, 160), hasCheckout: Boolean(j?.checkoutId), shortNotice: Boolean(j?.shortNotice) }];
      }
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
      if (slowMs) await sleep(slowMs);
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
const CONFIGS = { enforce: process.env.EN_CONFIG_ENFORCE || "", shadow: process.env.EN_CONFIG_SHADOW || "" };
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
/**
 * Why the Worker refused Smart Journey payments since a point in its log: its own words, without references.
 * "decision: pilot_stopped" comes from the first check; "claim: ..." from the reservation ledger's refusal.
 */
const refusalReasons = (tail, from = 0) => {
  if (!tail) return [];
  const text = tail.text.slice(from);
  const out = [];
  for (const m of text.matchAll(/\[smart-journey\] checkout refused: ([a-z_:]+)/g)) out.push(`decision: ${m[1]}`);
  for (const m of text.matchAll(/\[reservations\] enforce smart-journey [^:"\\]{0,80}: ([^"\\]{0,140})/g)) out.push(`claim: ${m[1].trim()}`);
  return out;
};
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
  // A different starting test address each run (allowed: +wo1..+wo40), so an earlier run's unpaid page for the
  // same address doesn't trip the existing payment-in-progress guard.
  let customerNo = Math.floor(Math.random() * 12);
  const [tUser, tDomain] = TESTER.split("@");
  // Each fictional customer gets an allowed test address (+wo1..+wo40) not yet used in this run, picked at random,
  // so addresses from earlier runs (whose unpaid pages the payment guard remembers) rarely come back.
  // Each fictional address is used at most once per test day: the payment guard treats the same address, day and
  // journey as one customer, so a reused address would meet its own earlier page (run 18, 19 Dec). Calls with no
  // day get an address used nowhere else in the run. (The staging allowlist holds 80: a Worker setting is capped at 5 KB.)
  const usedNos = new Map(); // n → Set of days ("*" = any)
  // How many plus-addresses the workflow allowed for this run (+wo1..+woN): 40 unless it says more.
  const ADDRESSES = Math.max(40, Number(process.env.PREVIEW_TEST_ADDRESSES) || 40);
  const freshNo = (day = "*") => {
    const free = (n) => { const d = usedNos.get(n); return !d || (day !== "*" && !d.has("*") && !d.has(day)); };
    const pick = (n) => { if (!usedNos.has(n)) usedNos.set(n, new Set()); usedNos.get(n).add(day); return n; };
    for (let i = 0; i < 400; i++) {
      const n = 1 + Math.floor(Math.random() * ADDRESSES);
      if (!usedNos.has(n)) return pick(n);
    }
    for (let n = 1; n <= ADDRESSES; n++) if (free(n)) return pick(n);
    throw new Stop(`test data: no fictional customer address left for ${day} (all ${ADDRESSES} used)`);
  };
  const nextEmail = (day) => `${tUser}+wo${freshNo(day)}@${tDomain}`;
  let EXTRAS = 0;
  let T = null;
  let AIRPORT = null;

  const quoteBody = (day, time, o = {}) => ({ pickupAddress: CITY.label, dropoffAddress: NEWRY.label, pickupLat: CITY.lat, pickupLng: CITY.lng, dropoffLat: NEWRY.lat, dropoffLng: NEWRY.lng, pickupPlaceId: CITY.placeId, dropoffPlaceId: NEWRY.placeId, returnJourney: false, journeyMode: "one-way", outboundDate: day, outboundTime: time, passengers: 2, suitcases: 1, quoteProtocol: "optional-terminal-access-v4", ...o });
  const airportBody = (day, time) => ({ ...quoteBody(day, time), pickupAddress: AIRPORT.label, pickupLat: AIRPORT.lat, pickupLng: AIRPORT.lng, pickupPlaceId: AIRPORT.placeId, dropoffAddress: CITY.label, dropoffLat: CITY.lat, dropoffLng: CITY.lng, dropoffPlaceId: CITY.placeId, fromAirport: true, airportCode: "BFS" });

  let customerRetries = 0;
  /** A customer asks for a payment page through the API, exactly as the website does (the browser's own request is the template). */
  const openPage = async (day, time, label, who = {}) => {
    // Each fictional customer gets their own email AND phone, fixed before any await (in run 6 five parallel
    // customers shared a phone number, which the existing duplicate-payment guard rightly stopped).
    const n = ++customerNo;
    const email = who.email ?? nextEmail(day);
    const airport = who.airport === true;
    const q = who.quote ? who.quote : await api("POST", "/quote/calculate", { body: airport ? airportBody(day, time) : quoteBody(day, time) });
    if (!(q.status === 200 && q.json?.ok && typeof q.json.quoteReceipt === "string")) return { ok: false, refused: false, status: q.status, code: `quote ${q.json?.reason ?? ""}`, error: "", email, label };
    const own = who.own ?? { quoteTransactionId: `en-${crypto.randomUUID()}`, ...(T.booking.mobileNumber ? { mobileNumber: `07700900${String(100 + (n % 900))}` } : {}) };
    const places = who.places ?? (airport ? { pickupPlaceId: AIRPORT.placeId, dropoffPlaceId: CITY.placeId } : { pickupPlaceId: CITY.placeId, dropoffPlaceId: NEWRY.placeId });
    const labels = who.labels ? who.labels : airport
      ? { pickupLabel: AIRPORT.label, dropoffLabel: CITY.label, isFromAirport: true, airportCode: "BFS", flightNumber: "TS1234" }
      : { pickupLabel: CITY.label, dropoffLabel: NEWRY.label };
    const build = (accepted) => ({
      ...T,
      ...(T.quoteTransactionId ? { quoteTransactionId: own.quoteTransactionId } : {}),
      ...places,
      smartJourneyOffer: who.offerToken,
      quoteReceipt: q.json.quoteReceipt,
      amount: q.json.amount,
      acceptedFinalAmountGbp: accepted,
      ...(who.replaces ? { supersedesCheckoutId: who.replaces } : {}),
      // The captured request carries Lisburn's and Newry's map positions: a booking for other places needs its own.
      booking: { ...T.booking, ...labels, ...(who.at ? { pickupLat: who.at[0].lat, pickupLng: who.at[0].lng, dropoffLat: who.at[1].lat, dropoffLng: who.at[1].lng } : {}), passengers: 2, suitcases: 1, tripDate: day, tripTime: time, customerName: `Pilot Test ${label}`, customerEmail: email, ...own },
    });
    let accepted = round2((who.offerPrice ?? Math.round(q.json.amount)) + EXTRAS);
    let r = await api("POST", "/payments", { body: build(accepted), fresh: who.fresh === true });
    if (r.status === 409 && r.json?.code === "fare_mismatch" && Number.isFinite(Number(r.json.serverAmountGbp))) {
      accepted = Number(r.json.serverAmountGbp);
      r = await api("POST", "/payments", { body: build(accepted), fresh: who.fresh === true });
    }
    const ok = r.status === 200 && /^cs_test_/.test(String(r.json?.checkoutId));
    const refused = r.status === 409 && (r.json?.code === "reservation_unavailable" || r.json?.code === "smart_journey_unavailable");
    // HTTP 200 without a payment page: the existing owner-decision path (no payment taken). Its reason is kept.
    const request = r.status === 200 && !ok;
    // An earlier run's payment for the same fictional email, route, day and time can answer first (the payment guard's
    // own rule). Only then, and only for a customer this script made up here, is it asked again as someone else.
    if (r.status === 409 && r.json?.code === "payment_in_progress" && !who.email && !who.own && (who.tries ?? 0) < 4) {
      customerRetries++;
      return openPage(day, time, label, { ...who, tries: (who.tries ?? 0) + 1 });
    }
    const requestWhy = request ? [r.json?.shortNotice ? "owner decision request" : "", r.json?.blockingPeriodLabel || "", r.json?.underMinimumNotice ? "under minimum notice" : "", Array.isArray(r.json?.holdReasons) && r.json.holdReasons.length ? `reasons: ${r.json.holdReasons.join(", ")}` : "", r.json?.code ? `code ${r.json.code}` : "", r.json?.message ? String(r.json.message).slice(0, 120) : "", `fields: ${Object.keys(r.json ?? {}).slice(0, 14).join(",")}`].filter(Boolean).join("; ") : "";
    return { ok, refused, request, requestWhy, json: r.json, status: r.status, code: r.json?.code ?? "", error: String(r.json?.error ?? "").slice(0, 160), checkoutId: ok ? r.json.checkoutId : "", amount: r.json?.amount ?? null, email, own, label, quote: q.json.amount, colo: r.colo };
  };
  const describe = (p) => (p.ok ? `payment page created (£${p.amount})` : p.refused ? `REFUSED: "${p.error}"` : p.request ? `NO PAYMENT PAGE, sent to the owner instead (${p.requestWhy})` : `HTTP ${p.status} ${p.code} ${p.error}`);
  /** No payment page for the clashing customer, by either route (enforcement refusal, or the existing owner-decision path). */
  const noPage = (p) => !p.ok && (p.refused || p.request);
  const amend = async (paymentReference, customerEmail, change) => {
    const r = await api("POST", "/paid-bookings/amend-schedule", { body: { paymentReference, customerEmail, ...change } });
    return { status: r.status, accepted: r.status === 200 && r.json?.ok === true && r.json?.preview !== true, refusedForTime: r.status === 409 && r.json?.reason === "reservation_unavailable", reason: String(r.json?.reason ?? r.json?.error ?? "").slice(0, 140), message: String(r.json?.message ?? "").slice(0, 160) };
  };
  const amendText = (a) => (a ? (a.accepted ? "accepted" : `not accepted (HTTP ${a.status} ${a.reason})`) : "not run");

  const payPage = async (checkoutId, tag, cardNumber, opts = {}) => {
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
      if (opts.bespoke) {
        // An owner-issued quotation returns to its own quotation page, not the website's booking confirmation.
        await page.waitForURL((u) => !/\/pay\/card\//.test(String(u)), { timeout: 90_000 });
        return { ok: true, label, paymentReference: "" };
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
  const websiteJourney = async ({ day, time, name, email, tag, br = null, device = null, slowMs = 0, from = ["Market Square Lisburn", /Lisburn/i], to = ["Hill Street Newry", /Newry/i], pilot = false, stopAtCardPage = false }) => {
    let step = "opening the website";
    const { context, seen } = await newContext(br ?? browser, server, device ?? phoneModel, slowMs);
    const page = await context.newPage();
    // What this customer's own page was quoted and offered: the fare they pay must be exactly that one.
    const shown = { normal: null, offer: null };
    page.on("response", async (r) => {
      try {
        if (r.request().method() !== "POST") return;
        if (/\/quote\/calculate(?:\?|$)/.test(r.url())) shown.normal = Number((await r.json()).amount) || shown.normal;
        if (/\/quote\/smart-journey(?:\?|$)/.test(r.url())) shown.offer = (await r.json()).offer?.priceGbp ?? shown.offer;
      } catch {
        /* a page that moved on */
      }
    });
    page.setDefaultTimeout(slowMs ? 60_000 : 30_000);
    try {
      await page.goto(`${LIVE_SITE}/`, { waitUntil: "load", timeout: 120_000 });
      step = "entering the addresses";
      for (const [id, text, pick] of [["pickup", from[0], from[1]], ["dropoff", to[0], to[1]]]) {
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
      step = "getting the price";
      await page.getByRole("button", { name: /Get My Fixed Price/ }).last().click();
      await page.getByRole("button", { name: /Continue (?:with|to booking)|BOOK THIS TRANSFER/i }).first().waitFor({ timeout: 60_000 });
      let offerCards = 0;
      let offerShownMs = null;
      let chosenLabel = "";
      let quotePanels = 0;
      let quotePanelText = "";
      if (pilot) {
        // #1308: the Smart Journey fare is on the QUOTE SCREEN, before Book and before any details, and chosen there.
        step = "waiting for the Smart Journey fare on the quote screen";
        const t = Date.now();
        const panel = page.locator("[data-smart-journey-quote-offer]:visible").first();
        await panel.waitFor({ timeout: 30_000 });
        offerShownMs = Date.now() - t;
        quotePanels = await page.locator("[data-smart-journey-quote-offer]:visible").count();
        quotePanelText = (await panel.innerText()).replace(/\s+/g, " ").trim();
        const book = panel.locator("[data-smart-journey-book]");
        await book.evaluate((el) => el.scrollIntoView({ block: "center" }));
        await book.click();
      } else {
        // An ordinary booking: whatever the quote screen shows, the customer goes on with the normal Book button.
        await sleep(5000);
        quotePanels = await page.locator("[data-smart-journey-quote-offer]:visible").count();
        const next = page.getByRole("button", { name: /Continue to booking/i }).first();
        await next.evaluate((el) => el.scrollIntoView({ block: "center" }));
        await next.click();
      }
      step = "opening the booking step";
      await page.locator("#name").waitFor();
      // The no-automatic-keyboard rule (draft #1214): opening the booking step focuses no contact field.
      const focusedContact = await page.evaluate(() => ["name", "mobile", "email"].includes(document.activeElement?.id ?? ""));
      const full = page.locator("form").filter({ has: page.locator("#name") }).getByRole("button", { name: /Pay in Full Online/ });
      if (await full.count()) await full.first().click();
      const payBtn = page.getByRole("button", { name: /Pay £.*Confirm Booking/ }).first();
      await payBtn.waitFor({ timeout: 30_000 });
      step = "answering the booking questions";
      // Dublin Airport pickups ask about Meet & Greet: the fictional customer answers "No" (normal fare only).
      const noMeetGreet = page.locator('[data-booking-meet-greet] input[name="booking-meet-greet"]').nth(1);
      if (await noMeetGreet.count()) await noMeetGreet.check();
      const noAccess = page.locator('[data-access-option="no-meet-greet"] input');
      for (let i = 0; i < (await noAccess.count()); i++) await noAccess.nth(i).check();
      if (pilot) {
        // Chosen on the quote screen: shown as already chosen at payment, never chosen again.
        step = "checking the chosen Smart Journey fare at payment";
        await page.locator("[data-smart-journey-selected]").first().waitFor({ timeout: 10_000 });
        offerCards = await page.locator("[data-smart-journey-offer]").count();
        chosenLabel = (await page.getByRole("button", { name: /Pay £.*Confirm Booking/ }).first().innerText()).trim();
      } else {
        await sleep(3000);
        offerCards = await page.locator("[data-smart-journey-offer]").count();
      }
      await page.locator("#name").fill(name);
      await page.locator("#mobile").fill(`07700900${String(100 + Math.floor(Math.random() * 899))}`);
      await page.locator("#email").fill(email);
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      const ack = page.getByRole("checkbox", { name: "I confirm the updated price." });
      if (await ack.count()) await ack.check();
      await payBtn.click();
      try {
        await page.waitForURL(/\/pay\/card\//, { timeout: 60_000 });
      } catch (e) {
        const alert = await page.locator('[role="alert"]').first().innerText().catch(() => "");
        const where = page.url().replace(/[?#].*$/, "");
        throw new Error(`no card page: /payments answers: ${JSON.stringify(seen.paymentAnswers ?? [])}; payment requests sent: ${seen.payments.length}; url ${where}; message: ${alert.slice(0, 120)}`);
      }
      const sent = seen.payments.at(-1);
      need(sent && typeof sent === "object", "the browser's payment request was not seen");
      const checkoutId = new URL(page.url()).searchParams.get("checkout") || "";
      need(/^cs_test_/.test(checkoutId), "the payment page is not a Stripe TEST session");
      step = "the card payment page";
      if (stopAtCardPage) {
        await page.locator("[data-stripe-pay]").first().waitFor({ state: "attached", timeout: 60_000 });
        const pay = page.getByRole("button", { name: /^Pay\b/ });
        await pay.waitFor({ state: "visible", timeout: 90_000 });
        const cardLabel = (await pay.innerText()).trim();
        return { ok: true, cardPageOnly: true, offerCards, quotePanels, quotePanelText, offerShownMs, chosenLabel, shown, focusedContact, sent, checkoutId, label: cardLabel, paymentReference: "", email, amount: sent?.acceptedFinalAmountGbp ?? null };
      }
      const label = await payOnCardPage(page);
      await page.waitForURL(/booking-confirmed/, { timeout: 90_000 });
      await page.getByRole("heading", { name: /Thank You for Your Booking/i }).waitFor({ timeout: 60_000 });
      for (let i = 0; i < 20 && !seen.confirms.some((c) => c.json?.paymentReference); i++) await sleep(500);
      const confirm = seen.confirms.find((c) => c.json?.paymentReference)?.json ?? null;
      return { ok: true, offerCards, quotePanels, quotePanelText, offerShownMs, chosenLabel, shown, focusedContact, sent, checkoutId, label, paymentReference: String(confirm?.paymentReference ?? ""), email, amount: sent?.acceptedFinalAmountGbp ?? null };
    } catch (error) {
      await page.screenshot({ path: `${SHOTS}/${tag}-failed.png`, fullPage: true }).catch(() => undefined);
      const alert = await page.locator('[role="alert"]').first().innerText().catch(() => "");
      const text = (await page.locator("main").first().innerText().catch(() => "")).replace(/\s+/g, " ").replace(/\S+@\S+/g, "[email]").slice(0, 300);
      return { ok: false, error: `stopped at: ${step}; ${error instanceof Error ? error.message.slice(0, 200) : String(error)}${alert ? `; message: ${alert.slice(0, 160)}` : ""}; page: ${text}` };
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
  // A focused run (scripts/rehearsal-focus.txt, one section name a line) checks a script fix quickly. It never counts as a full pass.
  const FOCUS = readFileSync("scripts/rehearsal-focus.txt", "utf8").split("\n").map((x) => x.trim()).filter(Boolean);
  if (FOCUS.length) record("FOCUSED RUN, not a full rehearsal", "INFO", FOCUS.join("; "));
  // The Worker's log feed can drop part-way through a long run (22 Dec: three checks then had no reasons to read). Before a
  // part that reads it, it is opened again and proved to be listening by a request that must show up in it.
  let logRestarts = 0;
  const NEEDS_LOG = new Set(["Paying a pilot fare", "Emergency stop", "Mobile customer journeys", "Whole service area"]);
  const freshLog = async () => {
    for (let i = 0; i < 4; i++) {
      stopTail(tail);
      tail = startTail("enforce");
      logRestarts++;
      for (let k = 0; k < 10; k++) {
        await sleep(3000);
        await api("GET", "/owner/smart-journey/pilot", { owner: true, fresh: true });
        if (tail.text.includes("/owner/smart-journey/pilot")) return true;
      }
    }
    record("Test setup: the Worker's log feed could not be opened", "INFO", "checks that read the Worker's reasons will say so");
    return false;
  };
  const section = async (name, fn) => {
    if (NEEDS_LOG.has(name) && tail && (!FOCUS.length || FOCUS.includes(name))) await freshLog();
    if (FOCUS.length && !FOCUS.includes(name)) return;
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
  /** Earlier fictional bookings now cancelled, against the ledger: at the start, and again at the end of the run. */
  let stuckCancelledCheck = null;
  const runStartedMs = Date.now();
  /** The pilot booking paid in P3: it must stand through the emergency stop. */
  let pilotPaid = null;
  /** The paid owner quotation's journeys: re-checked at the end of the run, after its hold would have lapsed. */
  let ownerQuotePaid = null;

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
      // The place-details lookup is an outside service and sometimes answers without coordinates: ask up to 4 times.
      let d = {};
      let last = null;
      for (let i = 0; i < 4; i++) {
        last = await api("GET", `/addresses?id=${encodeURIComponent(hit.id)}`);
        d = last.json ?? {};
        if (Number.isFinite(Number(d.lat)) && Number.isFinite(Number(d.lng))) break;
        await sleep(3000 * (i + 1));
      }
      if (!(Number.isFinite(Number(d.lat)) && Number.isFinite(Number(d.lng)))) {
        // Address lookup is not what this rehearsal tests: fall back to fixed coordinates for its own test places,
        // and say so (20 Dec: staging's place details kept answering without coordinates from the test runner).
        const FIXED = { "Market Square Lisburn": [54.5106, -6.0447, "Market Square, Lisburn BT28 1AG, UK"], "Hill Street Newry": [54.1746, -6.3383, "Hill St, Newry BT34, UK"], "Belfast International Airport": [54.6575, -6.2158, "Belfast International Airport, Airport Rd, Aldergrove BT29 4AB, UK"], "Dublin Airport": [53.4264, -6.2499, "Dublin Airport, Co. Dublin, Ireland"], "Belfast City Hall": [54.5966, -5.9301, "Belfast City Hall, Donegall Square N, Belfast BT1 5GS, UK"], "Glengormley": [54.6798, -5.952, "Glengormley, Newtownabbey BT36, UK"] };
        const f = FIXED[q];
        record(`Test setup: place details for "${q}" came back without coordinates`, "INFO", `HTTP ${last?.status}; keys: ${Object.keys(d).slice(0, 12).join(",")}; ${String(d.error ?? d.reason ?? "").slice(0, 120)}${f ? "; fixed coordinates used" : ""}`);
        need(!!f, `no coordinates for "${q}"`);
        return { label: f[2], lat: f[0], lng: f[1], placeId: hit.id };
      }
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
      // The "upcoming" list reads every booking staging has ever held in one request, and is capped at 180 days and 250
      // bookings whatever is asked for. From a far Cloudflare location it now takes over 120 s (22 Dec, runs 51092460624,
      // 51117249111, 51117272525). The calendar view of the same endpoint is read in two-week blocks instead: every day to
      // the end of the period, each request still held to the same 120 s, and a full block is split until nothing is cut off, and a failed one stops the run.
      const listDays = async (days) => {
        const started = Date.now();
        const byRef = new Map();
        const read = async (a, b) => {
          const r = await api("GET", `/paid-bookings?mode=range&from=${isoDate(a)}&to=${isoDate(b)}&limit=400`, { owner: true });
          need(r.status === 200 && Array.isArray(r.json?.bookings), `staging bookings, days ${a} to ${b}: HTTP ${r.status}`);
          if (r.json.bookings.length >= 400) {
            // Full: some could be missing. Read each half on its own until nothing is cut off.
            need(b > a, `staging bookings on day ${a}: 400 or more on one day, so some would be missed`);
            const mid = Math.floor((a + b) / 2);
            await read(a, mid);
            return read(mid + 1, b);
          }
          for (const x of r.json.bookings) byRef.set(String(x.paymentReference), x);
        };
        for (let k = 0; k <= days; k += 14) await read(k, Math.min(k + 13, days));
        return { status: 200, seconds: Math.round((Date.now() - started) / 1000), json: { bookings: [...byRef.values()] } };
      };
      const listed = await listDays(180);
      const old = (listed.json?.bookings ?? []).filter((b) => /^(Pilot Test|Enforce Test|Watch-only Test|Watch-only Baseline)\b/.test(String(b.customerName ?? "")) && b.status !== "refunded" && b.operationalStatus !== "cancelled" && b.status !== "cancelled");
      let cancelled = 0;
      const refusals = [];
      for (const b of old.slice(0, 120)) {
        const r = await cancelBooking(b.paymentReference);
        if (r.status === 200) cancelled++;
        else refusals.push(`${b.tripDate} HTTP ${r.status} ${String(r.json?.code ?? r.json?.error ?? "").slice(0, 80)}`);
      }
      if (refusals.length) record("Housekeeping: not cancelled", "INFO", refusals.slice(0, 12).join(" | "));
      record("Housekeeping: earlier runs' fictional staging bookings cancelled", "INFO", `${cancelled} of ${old.length} (${listed.json.bookings.length} bookings listed in ${listed.seconds} s)`);
      // Does a cancellation really let go of the time? Every fictional test booking now cancelled, against the live
      // entries in the ledger over the next year (reference tails only; fictional data). Checked again at the end of the
      // run, after the hourly repair (:30) has run on staging.
      stuckCancelledCheck = async (label, final) => {
        await sleep(5000);
        const again = await listDays(330);
        const isTestB = (b) => /^(Pilot Test|Enforce Test|Watch-only Test|Watch-only Baseline)\b/.test(String(b.customerName ?? ""));
        const gone = new Set((again.json?.bookings ?? []).filter((b) => isTestB(b) && (b.operationalStatus === "cancelled" || b.status === "cancelled")).map((b) => String(b.paymentReference)));
        const live = [];
        for (let k = 0; k < 330; k += 60) live.push(...((await api("GET", `/owner/reservations?from=${isoDate(k)}&to=${isoDate(Math.min(k + 59, 330))}`, { owner: true })).json?.reservations ?? []));
        const stuck = live.filter((r) => r.stage !== "released" && r.stage !== "invalidated" && r.endMs > Date.now() && gone.has(String(r.paymentReference)));
        record(
          label,
          stuck.length === 0 ? "PASS" : final ? "FAIL" : "INFO",
          `cancelled test bookings: ${gone.size}; live ledger entries still under one of them: ${stuck.length}${stuck.length ? " — " + stuck.slice(0, 8).map((r) => {
            const bk = (again.json?.bookings ?? []).find((b) => String(b.paymentReference) === String(r.paymentReference)) ?? {};
            const iso = (v) => (v ? String(typeof v === "number" ? new Date(v).toISOString() : v).slice(0, 16) : "?");
            return `${r.stage} …${String(r.paymentReference).slice(-6)} ${String(r.idempotencyKey ?? "").split(":")[0]} trip ${bk.tripDate ?? "?"} ${bk.tripTime ?? ""}; booking ${bk.status ?? "?"}/${bk.operationalStatus ?? "?"} paid ${iso(bk.createdAt ?? bk.paidAt)} cancelled ${iso(bk.cancelledAt ?? bk.refundedAt ?? bk.updatedAt)} via ${bk.cancellation?.actionKind ?? bk.refundActionKind ?? "?"}; entry made ${iso(r.createdAtMs)} confirmed ${iso(r.confirmedAtMs ?? r.updatedAtMs)} entry ${new Date(r.startMs).toISOString().slice(0, 16)}`;
          }).join(" | ") : ""}`,
        );
      };
      await stuckCancelledCheck("Cancelled bookings let go of their time: start of run (earlier fictional bookings now cancelled, against the ledger)", false);
      // Owner-approval requests left open by earlier runs' fictional customers (they sit in the diary as
      // tentative jobs and can leave a test day with no fit). Only test customers' requests are archived.
      const open = await api("GET", "/owner/short-notice", { owner: true });
      const isTest = (r) => /^(Pilot Test|Enforce Test|Watch-only Test|Watch-only Baseline)\b/.test(String(r?.booking?.customerName ?? r?.customerName ?? ""));
      const leftover = (open.json?.bookings ?? []).filter(isTest);
      let archived = 0;
      for (const r of leftover.slice(0, 200)) {
        const x = await api("POST", "/owner/short-notice/remove-from-dashboard", { owner: true, body: { reference: r.reference } });
        if (x.status === 200) archived++;
      }
      const otherOpen = (open.json?.bookings ?? []).filter((r) => !isTest(r)).length;
      // Rehearsal owner journeys left by earlier runs.
      const js = (await api("GET", "/owner/smart-journey/journeys", { owner: true })).json?.journeys ?? [];
      let removedJobs = 0;
      for (const j of js.filter((j) => /^Pilot rehearsal/.test(String(j.label ?? "")))) {
        const d = await api("DELETE", `/owner/smart-journey/journeys?id=${encodeURIComponent(j.id)}`, { owner: true });
        if (d.status === 200) removedJobs++;
      }
      record("Housekeeping: earlier runs' fictional owner-approval requests archived and rehearsal journeys removed", "INFO", `requests archived ${archived} of ${leftover.length} (open requests from non-test customers left alone: ${otherOpen}); rehearsal journeys removed ${removedJobs}`);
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
    // Also skip staging's Christmas–New Year surcharge period and days with open owner-approval requests.
    for (const r of (await api("GET", "/owner/short-notice", { owner: true })).json?.bookings ?? []) {
      for (const d of [r?.booking?.tripDate, r?.booking?.returnDate]) if (typeof d === "string") busy.add(d);
    }
    const seasonal = (d) => { const md = d.slice(5); return md >= "12-14" || md <= "01-03"; };
    const free0 = Array.from({ length: 320 }, (_, i) => isoDate(14 + i)).filter((d) => !busy.has(d) && !seasonal(d));
    // Only days whose owner diary is completely empty (no bookings, requests or journeys of any kind, the day
    // either side included), so nothing left by earlier runs can change a fit.
    // ...and no reservation of any kind in the ledger that day either: an earlier run's unpaid page still holds
    // time for up to 45 minutes and is not in the diary. Requiring both makes back-to-back runs independent:
    // no waiting between runs, and no day an earlier run left anything on (18 Dec 2026).
    const diaryEmpty = async (d) => {
      const r = await api("GET", `/owner/smart-journey/diary?from=${d}&to=${d}`, { owner: true });
      if (!(r.status === 200 && !(r.json?.segments ?? []).some((x) => x.type === "commitment"))) return false;
      const l = await api("GET", `/owner/reservations?from=${d}&to=${d}`, { owner: true });
      return l.status === 200 && !(l.json?.reservations ?? []).some((x) => x.stage !== "released" && x.stage !== "invalidated" && x.endMs > Date.now());
    };
    const free = [];
    for (const d of free0) {
      if (free.length >= 40) break;
      if (await diaryEmpty(d)) free.push(d);
    }
    record("Test days: only days whose owner diary is empty", "INFO", `${free.length} clean days found of ${free0.length} candidates`);
    // Seven clean days inside the owner journeys' 60-day protection window are set aside FIRST (six for the owner's
    // journeys, the farthest for the owner-issued quotation); the pilot days come from the rest.
    const withinWindow = (d) => Date.parse(`${d}T12:00:00Z`) < Date.now() + 55 * 86_400_000;
    const early = free.filter(withinWindow).slice(0, 7);
    const ownerQuoteDay = early.length === 7 ? early[6] : null;
    const journeyDays = early.slice(0, 6);
    const rest = free.filter((d) => !early.includes(d));
    // Pilot days inside the 60-day window first: a pilot fare rests on an owner journey, and owner journeys are only
    // protected in the ledger for 60 days ahead, so a fare on a later day has no protected source.
    // Two clean days inside the journey-time audit's 180-day window are set aside for the reservation-length checks
    // (runs 30, 32 and 33: with staging's diary crowded, the days left over for them were 190+ days ahead, beyond what
    // the audit reads, so its rows were missing). The latest such days outside the pilot's 60-day window are taken.
    const auditable = (d) => Date.parse(`${d}T12:00:00Z`) < Date.now() + 170 * 86_400_000;
    const outside = rest.filter((d) => !withinWindow(d) && auditable(d));
    // Prefer days outside the pilot's window; if fewer than two, take the latest days inside it.
    const lenDays = [...outside.slice(-2), ...rest.filter(withinWindow).slice(-(2 - Math.min(2, outside.length)) || rest.length)].slice(0, 2);
    const restIn = rest.filter((d) => withinWindow(d) && !lenDays.includes(d));
    const restOut = rest.filter((d) => !withinWindow(d) && !lenDays.includes(d));
    const turn = restIn.length ? Math.floor(Date.now() / 60_000) % restIn.length : 0;
    const D = [];
    for (const d of [...restIn.slice(turn), ...restIn.slice(0, turn), ...restOut]) {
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
    // A different allowed test address each run, so an earlier run's unpaid page for the same customer never trips the
    // existing "payment already in progress" guard (it did in two runs on 17 Dec).
    // Email and time chosen at random (the existing payment guard is keyed on email + route + date + time, and
    // the day and address used to follow the clock minute, so the same pair came back across runs).
    const firstEmail = `${tUser}+wo${31 + Math.floor(Math.random() * 10)}@${tDomain}`;
    const firstTime = ["09:00", "09:15", "09:45", "10:00", "10:15", "10:45", "11:15"][Math.floor(Math.random() * 7)];
    const A = await websiteJourney({ day: D[0], time: firstTime, name: "Pilot Test A", email: firstEmail, tag: "a" });
    need(A.ok, `the first website booking did not complete under enforcement: ${A.error}`);
    const { checkoutReference: _ref, supersedesCheckoutId: _page, ...template } = A.sent;
    void _ref;
    void _page;
    T = template;
    EXTRAS = Number.isFinite(Number(A.sent.acceptedFinalAmountGbp) - Math.round(Number(A.sent.amount))) ? round2(Number(A.sent.acceptedFinalAmountGbp) - Math.round(Number(A.sent.amount))) : 0;
    const aEntry = await entryOf(D[0], A.paymentReference);
    record("Enforced: a normal website booking is quoted, paid with Stripe's test card and confirmed; its time is reserved once", A.ok && aEntry && A.offerCards === 0 ? "PASS" : "FAIL", `pay button "${A.label}"; Smart Journey panels on the quote screen: ${A.quotePanels}; cards at payment: ${A.offerCards}; ledger: ${span(aEntry)}`);
    record("Booking step opens with no contact field focused (no automatic keyboard)", A.focusedContact === false ? "PASS" : "FAIL", `contact field focused on arrival: ${A.focusedContact}`);
    // #1297 (21 Dec 2026): a payment request re-sent under the reference of a journey ALREADY PAID (as a stored draft
    // or a crafted request could) must never release that booking's reservation. The Worker now ignores a
    // browser-sent reference; whatever it answers, the paid booking's entry must still be confirmed afterwards.
    {
      const paidKey = aEntry?.idempotencyKey ?? "";
      const paidRef = /^chk:(.+):outbound$/.exec(paidKey)?.[1] ?? "";
      const again = paidRef ? await api("POST", "/payments", { body: { ...A.sent, checkoutReference: paidRef } }) : null;
      await sleep(1500);
      const stillPaid = await entryOf(D[0], A.paymentReference);
      const sameRef = again?.json?.checkoutReference && again.json.checkoutReference === paidRef;
      record(
        "Repeated payment request under a paid booking's reference (#1297): the paid booking keeps its reservation; the Worker never reuses the browser's reference",
        paidRef && stillPaid && !sameRef ? "PASS" : "FAIL",
        `paid entry key found: ${Boolean(paidRef)}; re-sent request answered HTTP ${again?.status ?? "-"} ${again?.json?.code ?? ""}; reference reused: ${Boolean(sameRef)}; paid entry afterwards: ${stillPaid ? span(stillPaid) + " confirmed" : "MISSING"}`,
      );
    }

    // ══ RESERVATION LENGTH (#1226) ═════════════════════════════════════════════════════════════
    // A booking's reservation must be the booking's own time: at payment, and whenever the journey changes.
    // Fictional bookings on clean days; the read-only audit is the one used on production.
    const nonD = rest.filter((x) => !D.includes(x));
    // Every clean day not used by the pilot steps is handed out once, so no two parts of the run share a day.
    // The owner's journeys need days inside their 60-day protection window; the owner-issued quotation takes the
    // farthest of those; everything else (reservation length, emergency stop) takes what is left.
    const pool = [...nonD];
    // The whole-area part (and the onward fares in it) has a day to itself: taken out before any other part is given one.
    // Never one of the reservation-length days: that part leaves a customer request waiting there (13:26 Lisburn → Newry),
    // and an onward fare is rightly refused while such a request is open (run 51283009779).
    const areaAt = pool.findLastIndex((d) => !lenDays.includes(d));
    const AREA_DAY = areaAt >= 0 ? pool.splice(areaAt, 1)[0] : null;
    const spare0 = pool.length >= 6 ? pool : [...pool].reverse();
    // The reservation-length checks use spare[0] and spare[1]: the days set aside inside the audit window come first.
    const spare = [...lenDays.filter((d) => !D.includes(d)), ...spare0.filter((d) => !lenDays.includes(d))];
    record("Test days handed out", "INFO", `pilot ${D.length}; owner journeys ${journeyDays.length}; owner quotation ${ownerQuoteDay ? 1 : 0}; spare ${spare.length}`);
    // #1296: one page is opened now and left unpaid; it is looked at again near the end, once Stripe has closed it.
    let windowPage = null;
    const sessionOf = (id) => api("GET", `/payments/stripe-session?checkout=${encodeURIComponent(id)}`);
    await section("Payment window: opened", async () => {
      const day = spare[0];
      const before = (await claimsOn(day)).length;
      const q = await api("POST", "/quote/calculate", { body: quoteBody(day, "21:45") });
      need(q.status === 200, `quote HTTP ${q.status}`);
      await sleep(2000);
      const afterQuote = (await claimsOn(day)).length;
      const page = await openPage(day, "21:45", "WIN-1", { quote: q });
      need(page.ok, describe(page));
      const openedAt = Date.now();
      const s1 = await sessionOf(page.checkoutId);
      const mins = s1.json?.reservedUntil ? (Date.parse(s1.json.reservedUntil) - openedAt) / 60_000 : null;
      const entry = (await claimsOn(day)).find((r) => r.checkoutId === page.checkoutId);
      windowPage = { day, id: page.checkoutId, untilMs: Date.parse(s1.json?.reservedUntil ?? "") };
      record("Payment window: a quote reserves nothing; the payment page reserves the time and is payable for 30 minutes", afterQuote === before && entry?.stage === "held" && mins !== null && mins >= 29 && mins <= 32 ? "PASS" : "FAIL", `entries before the quote ${before}, after ${afterQuote}; page: ${entry?.stage} ${span(entry)}; reserved for ${mins === null ? "not said" : mins.toFixed(1)} min`);
    });

    await section("Reservation length", async () => {
      need(spare.length >= 3, `only ${spare.length} spare clean days for the reservation-length bookings`);
      const mins = (e) => (e ? Math.round((e.endMs - e.startMs) / 60_000) : null);
      const hhmmOf = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
      const auditRows = async (paymentReference) => {
        const audit = await api("GET", "/owner/smart-journey/durations?measure=0", { owner: true });
        need(audit.status === 200, `the read-only audit: HTTP ${audit.status}`);
        const sum = audit.json?.summary ?? {};
        lastAuditNote = `audit rows ${(audit.json?.rows ?? []).length}; list limit reached ${sum.listLimitReached ?? "?"}; test days ${spare[0]}, ${spare[1]} (${Math.round((Date.parse(`${spare[0]}T12:00:00Z`) - Date.now()) / 86_400_000)} and ${Math.round((Date.parse(`${spare[1]}T12:00:00Z`) - Date.now()) / 86_400_000)} days ahead; the audit reads 180)`;
        return (audit.json?.rows ?? []).filter((r) => r.kind === "booking" && String(paymentReference).endsWith(String(r.ref)));
      };
      let lastAuditNote = "";
      const confirmedOf = async (day, ref) => (await claimsOn(day)).filter((r) => r.paymentReference === ref && r.stage === "confirmed").sort((a, b) => a.startMs - b.startMs);
      const row = (r) => (r ? `audit "${r.verdict}", road time ${r.protectedJourneyMinutes} min (${r.source}), reservation holds ${r.reservedJourneyMinutes} min of driving` : `no audit row (${lastAuditNote})`);

      // L1. A return booking. At checkout only the outbound road time is known, so the return leg is held on a
      // cautious estimate. The return's own road time is measured when the booking is paid: the reservation takes it.
      {
        const day = spare[0];
        const q = await api("POST", "/quote/calculate", { body: quoteBody(day, "09:30", { returnJourney: true, journeyMode: "return", returnDate: day, returnTime: "17:30" }) });
        need(q.status === 200 && q.json?.ok && typeof q.json.quoteReceipt === "string", `return quote: HTTP ${q.status} ${q.json?.reason ?? ""}`);
        const own = {
          quoteTransactionId: `en-${crypto.randomUUID()}`,
          ...(T.booking.mobileNumber ? { mobileNumber: `07700900${String(100 + Math.floor(Math.random() * 900))}` } : {}),
          returnJourney: true,
          returnDate: day,
          returnTime: "17:30",
          ...("journeyMode" in T.booking ? { journeyMode: "return" } : {}),
        };
        const page = await openPage(day, "09:30", "LEN-1", { quote: q, own });
        need(page.ok, `return booking: ${describe(page)}`);
        const held = (await claimsOn(day)).filter((r) => r.checkoutId === page.checkoutId && r.stage === "held").sort((a, b) => a.startMs - b.startMs);
        const paid = await payPage(page.checkoutId, "len-1");
        need(paid.ok, `return booking payment: ${paid.error}`);
        await sleep(3000);
        const now = await confirmedOf(day, paid.paymentReference);
        const rows = await auditRows(paid.paymentReference);
        const out = rows.find((x) => x.leg === "outbound");
        const back = rows.find((x) => x.leg === "return");
        const moved = held.length === 2 && now.length === 2 ? mins(now[1]) - mins(held[1]) : null;
        const direction = moved === null ? "could not compare" : moved > 0 ? `the return's checkout estimate was ${moved} min too SHORT and was lengthened at payment` : moved < 0 ? `the return's checkout estimate was ${-moved} min too LONG and was shortened at payment` : "on staging the return's measured time equalled its checkout estimate, so there was nothing to correct on this booking";
        record(
          "Return booking (Lisburn ⇄ Newry): once paid, each leg's reservation is exactly the booking's own stored road time (the return leg has its own measured time)",
          held.length === 2 && now.length === 2 && rows.length === 2 && rows.every((x) => x.verdict === "ok") && back?.source === "stored" ? "PASS" : "FAIL",
          `outbound: held ${mins(held[0])} min → confirmed ${mins(now[0])} min; ${row(out)} | return: held ${mins(held[1])} min → confirmed ${mins(now[1])} min; ${row(back)} | ${direction}`,
        );
      }

      // L2 / L3. The journey itself changes after payment (the owner edits the drop-off, same pickup time, price
      // kept). Longer first: the case that could leave a drive under-protected. Then shorter again.
      let lenRef = "";
      let lenRow = null;
      {
        const day = spare[1];
        const B = await openPage(day, "10:00", "LEN-2");
        const paidB = B.ok ? await payPage(B.checkoutId, "len-2") : { ok: false, error: describe(B) };
        need(paidB.ok, `booking for the edit: ${paidB.error}`);
        await sleep(3000);
        const e0 = (await confirmedOf(day, paidB.paymentReference))[0];
        const r0 = (await auditRows(paidB.paymentReference))[0];
        // The same lookup the pilot steps use, so it is known to work on staging.
        const FAR = await findPlace("Dublin Airport", /Dublin Airport/i);
        const edit = (dropoffLabel) => api("POST", "/paid-bookings/edit", { owner: true, body: { paymentReference: paidB.paymentReference, dropoffLabel, keepAgreedFare: true } });
        const longer = await edit(FAR.label);
        await sleep(3500);
        const e1 = (await confirmedOf(day, paidB.paymentReference))[0];
        const r1 = (await auditRows(paidB.paymentReference))[0];
        record(
          "A journey that becomes LONGER after payment (owner changes the drop-off from Newry to Dublin Airport, same pickup time): the reservation grows to the booking's new journey time, so the drive is not under-protected",
          longer.status === 200 && e0 && e1 && mins(e1) > mins(e0) && r1?.verdict === "ok" ? "PASS" : "FAIL",
          `edit HTTP ${longer.status}${longer.status === 200 ? "" : ` ${String(longer.json?.error ?? "").slice(0, 120)}`}; reservation ${mins(e0)} min → ${mins(e1)} min; before: ${row(r0)}; after: ${row(r1)}`,
        );
        // The added time is protected in practice: a booking that would have fitted beside the short drive is refused.
        const d0 = Number(r0?.protectedJourneyMinutes);
        const d1 = Number(r1?.protectedJourneyMinutes);
        // A time inside the longer drive's reservation and well clear of the shorter one (when the two differ
        // enough, late enough for the car to be back in Lisburn after the shorter drive).
        const rivalTime = Number.isFinite(d0) && Number.isFinite(d1) && d1 - d0 >= 20 ? hhmmOf(10 * 60 + (d1 >= 2 * d0 + 5 ? Math.round(2 * d0) + 50 : Math.round(d0) + 60 + Math.min(40, Math.floor((d1 - d0) / 2)))) : null;
        if (rivalTime) {
          const rival = await openPage(day, rivalTime, "LEN-rival-1");
          record(`The added time is protected: another Lisburn → Newry booking at ${rivalTime} (inside the longer drive, clear of the shorter one) gets no payment page`, noPage(rival) ? "PASS" : "FAIL", describe(rival));
        } else record("The added time is protected", "INFO", `not tested: the two road times were too close (${d0} and ${d1} min)`);
        const shorter = await edit(NEWRY.label);
        await sleep(3500);
        const e2 = (await confirmedOf(day, paidB.paymentReference))[0];
        const r2 = (await auditRows(paidB.paymentReference))[0];
        record(
          "A journey that becomes SHORTER (drop-off changed back to Newry): the reservation shrinks to the booking's new journey time, so no time is blocked for nothing",
          shorter.status === 200 && e1 && e2 && mins(e2) < mins(e1) && r2?.verdict === "ok" ? "PASS" : "FAIL",
          `edit HTTP ${shorter.status}${shorter.status === 200 ? "" : ` ${String(shorter.json?.error ?? "").slice(0, 120)}`}; reservation ${mins(e1)} min → ${mins(e2)} min; after: ${row(r2)}`,
        );
        if (rivalTime) {
          const rival2 = await openPage(day, rivalTime, "LEN-rival-2");
          record(`With the shorter drive, ${rivalTime} is free again: the other booking's payment page opens`, rival2.ok ? "PASS" : "INFO", describe(rival2));
        }
        lenRef = String(paidB.paymentReference).slice(-8);
        lenRow = r2;
      }

      // L4. The owner's correction route for reservations confirmed before the fix: owner only, dry run by
      // default, and nothing to correct on a booking that is already right.
      {
        const minutes = Math.round(Number(lenRow?.protectedJourneyMinutes));
        need(/^[A-Za-z0-9_-]{8}$/.test(lenRef) && Number.isInteger(minutes), "no booking to try the correction route on");
        const ask = (expectMinutes, owner = true) => api("POST", "/owner/smart-journey/durations/resize", { owner, body: { resizes: [{ ref: lenRef, leg: "outbound", expectMinutes }] } });
        const dry = await ask(minutes);
        const wrong = await ask(minutes + 7);
        const noKey = await ask(minutes, false);
        record(
          "Owner's correction route (#1226): owner only, a dry run unless told to apply, nothing to correct on a booking already right, and a figure the owner did not approve is refused",
          dry.status === 200 && dry.json?.dryRun === true && dry.json?.rows?.[0]?.outcome === "already_correct" && wrong.json?.rows?.[0]?.outcome === "refused" && wrong.json?.rows?.[0]?.reason === "not_the_approved_minutes" && noKey.status === 401 ? "PASS" : "FAIL",
          `dry run HTTP ${dry.status}: ${dry.json?.rows?.[0]?.outcome ?? "?"} (dryRun ${dry.json?.dryRun}); other figure: ${wrong.json?.rows?.[0]?.outcome ?? "?"} ${wrong.json?.rows?.[0]?.reason ?? ""}; without the owner key: HTTP ${noKey.status}`,
        );
      }
    });

    // ══ OWNER-ISSUED QUOTATION: measured before its payment hold (#1226, 18 Dec 2026) ══
    // Before: an owner-quoted payment gave the ledger no road time, so its hold was the fixed 2-hour allowance
    // (too long for a short drive, too short for a long one) until payment measured the road. Now the road is
    // measured BEFORE the hold. Proof: the hold at checkout already equals what the booking holds once paid.
    // ══ CANCELLATIONS, FAILED PAYMENTS AND AIRPORT WAITING (Colin, 20 Dec 10:18) ═══════════════════════
    // Each on the one clean day no other part of the run uses (spare[3]); times far apart, so the three never touch.
    await section("Cancellation, failed payment, airport waiting", async () => {
      const day = spare[3];
      need(!!day, "no fourth spare clean day for these three scenarios");
      const confirmedOf = async (d, ref) => (await claimsOn(d)).filter((r) => r.paymentReference === ref && r.stage === "confirmed").sort((x, y) => x.startMs - y.startMs);
      // 1. Cancellation frees the time; until then nobody else can take it.
      const C1 = await openPage(day, "08:00", "CAN-1");
      const paidC1 = C1.ok ? await payPage(C1.checkoutId, "can-1") : { ok: false, error: describe(C1) };
      need(paidC1.ok, `the booking to cancel: ${paidC1.error}`);
      await sleep(3000);
      const c1Entry = (await confirmedOf(day, paidC1.paymentReference))[0];
      const before = await openPage(day, "08:15", "CAN-2");
      const cancelled = await cancelBooking(paidC1.paymentReference);
      await sleep(3000);
      const c1After = await confirmedOf(day, paidC1.paymentReference);
      // The customer sent to the owner before the cancellation (CAN-2) is waiting for his decision: once the time is
      // free, that waiting request holds it, so a newcomer is refused meanwhile (by design: #1283's check 7). The owner
      // declines it here; its time is then free.
      const waitingRef = String(before.json?.reference ?? "");
      let waitingNote = "no waiting request";
      if (before.request && waitingRef) {
        await sleep(3000);
        const held = (await claimsOn(day)).some((r) => r.stage === "requested" && String(r.idempotencyKey ?? "").includes(`${waitingRef}-HOLD`));
        const dec = await api("POST", "/owner/short-notice/decline", { owner: true, body: { reference: waitingRef } });
        waitingNote = `waiting request held the freed time: ${held ? "yes" : "no"}; declined HTTP ${dec.status}`;
      }
      // The website's diary check reads a copy kept up to a minute at each location: until it catches up, a customer
      // for the freed time is sent to the owner for a decision (no payment taken, nobody lost). Asked again every 15 s.
      const cancelledAt = Date.now();
      let after = await openPage(day, "08:15", "CAN-3", { fresh: true });
      const firstAfter = after;
      for (let i = 0; i < 8 && !after.ok && !after.refused; i++) {
        await sleep(15_000);
        after = await openPage(day, "08:15", `CAN-3-${i + 2}`, { fresh: true });
      }
      const freedAfterS = Math.round((Date.now() - cancelledAt) / 1000);
      // While the website's diary copy catches up (up to a minute), the first newcomer is sent to the owner, and that
      // request takes the freed time (the ledger already shows it free): later newcomers are then rightly refused. The
      // time went to the next customer either way (21 Dec, run 36).
      const firstRef = String(firstAfter.json?.reference ?? "");
      const firstHolds = !firstAfter.ok && firstAfter.request && firstRef
        ? (await claimsOn(day)).some((r) => r.stage === "requested" && String(r.idempotencyKey ?? "").includes(`${firstRef}-HOLD`))
        : false;
      const nextCustomerGotIt = after.ok || firstHolds;
      // Diagnostics: every entry on that day still holding time near 08:15, whatever its stage or reference.
      const near = (await claimsOn(day)).filter((r) => r.stage !== "released" && r.stage !== "invalidated");
      const nearText = near.map((r) => `${r.stage} ${span(r)} ref …${String(r.paymentReference ?? "").slice(-6)} key ${String(r.idempotencyKey ?? "").replace(/[A-Za-z0-9_-]{8,}/g, (m) => "…" + m.slice(-6)).slice(0, 60)} exp ${r.expiresAtMs ? Math.round((r.expiresAtMs - Date.now()) / 60000) + "m" : "none"}`).join(" | ");
      record("Cancellation diagnostics: entries still live on the cancellation day just after the check", "INFO", nearText || "none");
      record(
        "Cancellation: a paid booking's time is protected until it is cancelled; the cancellation frees it at once in the ledger, and within about a minute the next customer can book that time",
        c1Entry && noPage(before) && cancelled.status === 200 && c1After.length === 0 && nextCustomerGotIt ? "PASS" : "FAIL",
        `entry ${span(c1Entry)}; rival before: ${describe(before)}; cancel HTTP ${cancelled.status}; entries after: ${c1After.length}; ${waitingNote}; first newcomer: ${describe(firstAfter)}${firstHolds ? " (their request now holds the freed time)" : ""}; last newcomer: ${describe(after)} (${freedAfterS} s after the cancellation; the diary copy can take up to a minute)`,
      );

      // 2. A failed payment: nothing is confirmed, the page keeps the time while the customer can still pay, and a
      // second attempt on the same page confirms exactly once.
      const P1 = await openPage(day, "13:00", "DEC-1");
      need(P1.ok, `the page for the failed payment: ${describe(P1)}`);
      const declined = await payPage(P1.checkoutId, "dec-1", DECLINED_CARD);
      await sleep(3000);
      const confirmedAfterDecline = (await claimsOn(day)).filter((r) => r.stage === "confirmed" && londonTime(r.startMs + 30 * 60_000) === "13:00");
      const rivalDuring = await openPage(day, "13:00", "DEC-2");
      const retry = await payPage(P1.checkoutId, "dec-1-retry");
      await sleep(3000);
      const finalEntries = retry.ok ? await confirmedOf(day, retry.paymentReference) : [];
      record(
        "Failed payment: a declined card confirms nothing; the time stays held for that customer while the page is payable; paying again on the same page confirms it once",
        declined.declined && declined.stillOnCardPage && confirmedAfterDecline.length === 0 && noPage(rivalDuring) && retry.ok && finalEntries.length === 1 ? "PASS" : "FAIL",
        `declined: ${declined.declined} (${declined.message ?? declined.error ?? ""}); confirmed after decline: ${confirmedAfterDecline.length}; rival meanwhile: ${describe(rivalDuring)}; second attempt: ${retry.ok ? "paid" : retry.error}; entries: ${finalEntries.length}`,
      );

      // 3. Airport waiting: an airport collection holds the hour's waiting as well; a customer inside it is refused.
      need(!!AIRPORT, "Belfast International Airport could not be looked up on staging");
      const A1 = await openPage(day, "17:00", "AIR-1", { airport: true });
      const paidA1 = A1.ok ? await payPage(A1.checkoutId, "air-1") : { ok: false, error: describe(A1) };
      need(paidA1.ok, `the airport booking: ${paidA1.error}`);
      await sleep(3000);
      const aEntryAir = (await confirmedOf(day, paidA1.paymentReference))[0];
      const pickupMs = aEntryAir ? aEntryAir.startMs + 30 * 60_000 : 0;
      const afterPickupMin = aEntryAir ? Math.round((aEntryAir.endMs - pickupMs) / 60_000) : 0;
      // 50 minutes after the flight's pickup time: still inside the hour's waiting.
      const rivalInWait = await openPage(day, "17:50", "AIR-2");
      record(
        "Airport waiting: an airport collection holds 30 minutes before, the hour's waiting, the drive and 30 minutes after; a booking inside the waiting hour is refused",
        aEntryAir && londonTime(pickupMs) === "17:00" && afterPickupMin >= 60 + 30 + 5 && noPage(rivalInWait) ? "PASS" : "FAIL",
        `entry ${span(aEntryAir)} (${afterPickupMin} min after pickup); rival at 17:50: ${describe(rivalInWait)}`,
      );
    });

    await section("Owner-issued quotation", async () => {
      const day = ownerQuoteDay;
      need(day && TESTER, "a spare day about six weeks ahead and the preview tester inbox");
      const ownerDetail = async (reference) => (await api("GET", `/owner/bespoke-quotes/detail?reference=${encodeURIComponent(reference)}`, { owner: true })).json;
      let n = 0;
      const ownerAction = async (reference, action) => {
        const current = await ownerDetail(reference);
        return api("POST", "/owner/bespoke-quotes/action", { owner: true, body: { reference, expectedVersion: current?.request?.version, idempotencyKey: `pilot-rehearsal-${Date.now()}-${++n}`, action } });
      };
      // The preview allows a few test requests a day per tester inbox; every listed tester inbox is tried in turn
      // (as the sandbox journey does), so one busy inbox does not stop this step.
      // The preview allows a few quotation requests per email address per 24 hours. The workflow allows
      // "+woN" variants of the tester inbox (they all arrive in that inbox), so fresh ones are used, set aside for this run.
      const testers = Array.from({ length: 6 }, () => nextEmail());
      let customerEmail = testers[0] || TESTER;
      const requestFor = (email) => api("POST", "/bespoke-quotes/request", {
        body: {
          category: "event",
          customerName: "Pilot Test Owner Quote",
          customerEmail: email,
          customerPhone: "07700 900457",
          pickupAddress: "Belfast City Hall, Donegall Square, Belfast BT1 5GS",
          destinationAddress: "The SSE Arena, 2 Queens Quay, Belfast BT3 9QQ",
          date: day,
          time: "18:30",
          passengers: 2,
          eventTitle: `Pilot rehearsal owner quote ${Date.now()}`,
          eventDate: day,
          eventVenue: "The SSE Arena, Belfast",
          serviceLegs: ["to_event", "from_event"],
          returnJourney: true,
          returnDate: day,
          returnTime: "22:45",
          returnPickupAddress: "The SSE Arena, 2 Queens Quay, Belfast BT3 9QQ",
          returnDestinationAddress: "Belfast City Hall, Donegall Square, Belfast BT1 5GS",
          termsAccepted: true,
          privacyAcknowledged: true,
          termsVersion: "2026-10",
          turnstileToken: "XXXX.DUMMY.TOKEN.XXXX",
        },
      });
      let created = await requestFor(customerEmail);
      for (const next of testers.slice(1)) {
        if (created.status !== 429) break;
        customerEmail = next;
        created = await requestFor(customerEmail);
      }
      if (created.status === 429) {
        record("Owner-issued quotation measured before its hold", "INFO", `NOT RUN: the preview's daily limit of test requests is used up on all ${testers.length || 1} tester inbox(es)`);
        return;
      }
      need([200, 201].includes(created.status) && created.json?.reference, `request HTTP ${created.status}`);
      const reference = created.json.reference;
      const quoted = await ownerAction(reference, { type: "owner_issue_quote", amountGbp: 95, validityHours: 48, customerMessage: "Automated rehearsal. No real journey." });
      const token = decodeURIComponent(String(quoted.json?.customerLink || "").split("#t=")[1] || "");
      need(quoted.status === 200 && token, `quotation HTTP ${quoted.status}`);
      const checkout = await api("POST", "/bespoke-quotes/checkout", { body: { token } });
      const checkoutId = String(checkout.json?.checkoutId || "");
      need(checkout.status === 200 && /^cs_test_/.test(checkoutId), `checkout HTTP ${checkout.status} ${String(checkout.json?.error ?? "").slice(0, 120)}`);
      const mins = (e) => Math.round((e.endMs - e.startMs) / 60_000);
      const held = (await claimsOn(day)).filter((r) => r.checkoutId === checkoutId && r.stage === "held").sort((a, b) => a.startMs - b.startMs);
      const paid = await payPage(checkoutId, "owner-quote", undefined, { bespoke: true });
      need(paid.ok, `payment: ${paid.error}`);
      // Wait until the quotation is confirmed (as its own page and the webhook do), then read what the day holds.
      // The day was clean, so the confirmed entries at the held times are this booking's.
      let status = "";
      let confirmed = [];
      for (let i = 0; i < 20; i++) {
        await api("POST", "/bespoke-quotes/payment-status", { body: { token, checkoutId } });
        status = String((await ownerDetail(reference))?.request?.status ?? "");
        confirmed = (await claimsOn(day)).filter((r) => r.stage === "confirmed" && held.some((h) => h.startMs === r.startMs)).sort((a, b) => a.startMs - b.startMs);
        if (status === "CONFIRMED" && confirmed.length >= held.length) break;
        await sleep(3000);
      }
      // Repeated payment notifications (the page check, as the webhook and recovery sweep do) must not create a
      // second reservation for either journey.
      await Promise.all([1, 2, 3].map(() => api("POST", "/bespoke-quotes/payment-status", { body: { token, checkoutId } })));
      await sleep(3000);
      const afterRepeats = (await claimsOn(day)).filter((r) => r.stage === "confirmed" && held.some((h) => h.startMs === r.startMs));
      record(
        "Owner-issued quotation: repeated payment notifications create no duplicate reservation; both journeys stay confirmed with no expiry",
        confirmed.length === 2 && afterRepeats.length === 2 && afterRepeats.every((r) => r.expiresAtMs == null) ? "PASS" : "FAIL",
        `confirmed entries after three more notifications: ${afterRepeats.length} (expected 2); expiry on them: ${afterRepeats.map((r) => r.expiresAtMs ?? "none").join(", ")}`,
      );
      if (confirmed.length === 2) ownerQuotePaid = { day, held, paidAtMs: Date.now(), holdEndedBy: Math.max(...held.map((h) => Number(h.expiresAtMs) || 0)) };
      const same = held.length === 2 && confirmed.length === 2 && held.every((h, i) => h.startMs === confirmed[i].startMs && h.endMs === confirmed[i].endMs);
      record(
        "Owner-issued quotation (through the real staging checkout, Stripe test card): each journey's hold at checkout is already its measured drive plus waiting and margins, the same as once paid (before: the fixed 2-hour allowance)",
        same && held.every((h) => mins(h) !== 180) ? "PASS" : "FAIL",
        `held at checkout: ${held.map((h) => `${mins(h)} min`).join(", ") || "none"}; quotation ${status || "?"}; confirmed after payment: ${confirmed.map((c) => `${mins(c)} min`).join(", ") || "none"} (the old allowance would have held 180 min each)`,
      );
    });

    // PR #1307: the 5% return discount on the Down Royal form and on suggested event quotations.
    await section("Down Royal and event return discount", async () => {
      const EVENT = { eventId: "tour-down-royal-boxing-day-races-2026-rehearsal", day: "2026-12-26", venue: "Down Royal Racecourse, Maze, Lisburn BT27 5RW" };
      const HALL = "Belfast City Hall, Donegall Square, Belfast BT1 5GS";
      const MARKET = "Market Square, Lisburn BT28 1AG";
      const leg = (address, time) => ({ address, placeId: "", date: EVENT.day, time });
      const ask = async (legs) => {
        const r = await api("POST", "/bespoke-quotes/instant-quote", { body: { eventId: EVENT.eventId, passengers: 2, legs } });
        need(r.status === 200 && r.json?.enabled === true && r.json?.quote, `instant quote HTTP ${r.status} enabled ${r.json?.enabled}`);
        return r.json.quote;
      };
      // A free pair of times on staging's Boxing Day: earlier runs' paid test bookings stay there and are rightly protected.
      let quote = null;
      let times = null;
      const answers = [];
      for (const pair of [["11:00", "16:30"], ["09:00", "19:00"], ["07:00", "21:30"], ["13:00", "18:00"], ["10:00", "17:30"], ["12:00", "20:00"], ["08:00", "15:00"]]) {
        quote = await ask({ to_event: leg(HALL, pair[0]), from_event: leg(HALL, pair[1]) });
        answers.push(`${pair.join("/")} ${quote.mode}`);
        if (quote.mode === "book") { times = pair; break; }
      }
      if (!times) {
        // "unavailable" is a full diary. "request" is a journey that could not be measured or priced: another cause entirely.
        const road = await api("POST", "/quote/calculate", { body: { pickupAddress: HALL, dropoffAddress: EVENT.venue, returnJourney: false, journeyMode: "one-way", outboundDate: EVENT.day, outboundTime: "11:00", returnDate: "", returnTime: "", passengers: 2, suitcases: 0, vehicleType: "Standard Saloon (1–4 passengers)", quoteProtocol: "optional-terminal-access-v4" } });
        const held = (await claimsOn(EVENT.day)).filter((r) => !["released", "invalidated"].includes(r.stage)).map((r) => span(r));
        need(false, `no pair of times could be booked on staging for 26 December: ${answers.join(", ")}; the same journey on the homepage: HTTP ${road.status} ${road.json?.reason ?? ""}; time already held that day: ${held.join(", ") || "none"}`);
      }
      const apart = (f) => f.legs.reduce((s, l) => s + l.fareGbp, 0);
      // Exact, no allowance: each journey is the homepage's own single fare for the same trip, car and time (whole pounds shown),
      // and the total is 5% off those two fares to the penny, rounded once.
      const CAR = { saloon: "Standard Saloon (1–4 passengers)", estate: "Estate Car (1–4 passengers)" };
      const single = async (from, to, time, v) => {
        const r = await api("POST", "/quote/calculate", { body: { pickupAddress: from, dropoffAddress: to, returnJourney: false, journeyMode: "one-way", outboundDate: EVENT.day, outboundTime: time, returnDate: "", returnTime: "", passengers: 2, suitcases: 0, vehicleType: CAR[v], quoteProtocol: "optional-terminal-access-v4" } });
        need(r.status === 200 && r.json?.amount > 0, `homepage single fare: HTTP ${r.status}`);
        return { gbp: r.json.amount, drive: Number(r.json.diagnostics?.routeDurationMinutes ?? NaN) };
      };
      const exact = async (q, home) => {
        const seen = [];
        let good = true;
        for (const v of ["saloon", "estate"]) {
          const a = await single(HALL, EVENT.venue, times[0], v), b = await single(EVENT.venue, home, times[1], v);
          const f = q.fares[v], total = Math.round(round2((a.gbp + b.gbp) * 0.95));
          good = good && f.legs[0].fareGbp === Math.round(a.gbp) && f.legs[1].fareGbp === Math.round(b.gbp) && f.totalGbp === total && f.returnDiscount?.percent === 5 && round2(f.returnDiscount.savingGbp) === round2(apart(f) - f.totalGbp);
          seen.push(`${v}: homepage singles £${a.gbp} + £${b.gbp}, less 5% = £${total}; form £${f.totalGbp}`);
        }
        return { good, seen: seen.join("; ") };
      };
      const text = (q) => ["saloon", "estate"].map((v) => `${v} £${q.fares[v].legs.map((l) => l.fareGbp).join(" + £")} = £${q.fares[v].totalGbp}`).join("; ");
      const sameHome = await exact(quote, HALL);
      record("Down Royal return, same address: 5% off both vehicle fares together, Saloon and Estate", sameHome.good ? "PASS" : "FAIL", `${times.join(" / ")}: ${text(quote)} | ${sameHome.seen}`);
      const home = await api("POST", "/quote/calculate", { body: { pickupAddress: HALL, dropoffAddress: EVENT.venue, returnJourney: true, journeyMode: "return", outboundDate: EVENT.day, outboundTime: times[0], returnDate: EVENT.day, returnTime: times[1], passengers: 2, suitcases: 0, vehicleType: "Standard Saloon (1–4 passengers)", quoteProtocol: "optional-terminal-access-v4" } });
      record("Down Royal return: the same price as the homepage calculator's return", home.status === 200 && Math.abs(Math.round(home.json.amount) - quote.fares.saloon.totalGbp) < 0.01 ? "PASS" : "FAIL", `homepage £${home.json?.amount}; form £${quote.fares.saloon.totalGbp}`);
      const out = await ask({ to_event: leg(HALL, times[0]) });
      const back = await ask({ from_event: leg(HALL, times[1]) });
      const isSingle = (q, i, v) => q.mode === "book" && q.fares[v].totalGbp === quote.fares[v].legs[i].fareGbp && !q.fares[v].returnDiscount;
      record("Down Royal one way: the full single fare, no discount", ["saloon", "estate"].every((v) => isSingle(out, 0, v) && isSingle(back, 1, v)) ? "PASS" : "FAIL", `there ${text(out)} | home ${text(back)}`);

      const legs = { to_event: leg(HALL, times[0]), from_event: leg(MARKET, times[1]) };
      const mixed = await ask(legs);
      need(mixed.mode === "book", `different addresses: ${JSON.stringify(mixed).slice(0, 200)}`);
      const otherHome = await exact(mixed, MARKET);
      record("Down Royal return, different drop-off address: still 5% off both fares together", otherHome.good ? "PASS" : "FAIL", `${text(mixed)} | ${otherHome.seen}`);
      const fare = mixed.fares.estate;
      const book = (vehicle, expected, waiting = "down-royal-2026-12-22") => api("POST", "/bespoke-quotes/instant-book", { body: {
        category: "event", customerName: "Pilot Test Down Royal", customerEmail: nextEmail(), customerPhone: "07700 900461", passengers: 2, eventId: EVENT.eventId,
        eventTitle: "Down Royal Boxing Day Races 2026", eventVenue: "Down Royal Racecourse", eventDate: EVENT.day, legs, vehicle, expectedTotalGbp: expected, attemptKey: crypto.randomUUID(),
        termsAccepted: true, privacyAcknowledged: true, termsVersion: "2026-10", turnstileToken: "XXXX.DUMMY.TOKEN.XXXX", waitingPolicyVersion: waiting } });
      const full = await book("estate", apart(fare));
      const noPolicy = await book("estate", fare.totalGbp, null);
      record("Down Royal: the undiscounted total is refused before payment, and so is a page that never showed the 10-minute policy", full.status === 409 && full.json?.code === "price_changed" && noPolicy.json?.code === "page_outdated" ? "PASS" : "FAIL", `HTTP ${full.status} ${full.json?.code}; HTTP ${noPolicy.status} ${noPolicy.json?.code}`);
      const booked = await book("estate", fare.totalGbp);
      const id = String(booked.json?.checkoutId ?? "");
      need(booked.status === 201 && /^cs_test_/.test(id), `book HTTP ${booked.status} ${booked.json?.code ?? ""} ${String(booked.json?.error ?? "").slice(0, 120)}`);
      const held = (await claimsOn(EVENT.day)).filter((r) => r.checkoutId === id && r.stage === "held").sort((a, b) => a.startMs - b.startMs);
      const paid = await payPage(id, "down-royal", undefined, { bespoke: true });
      need(paid.ok, `payment: ${paid.error}`);
      const token = booked.json.token;
      let status = null;
      for (let i = 0; i < 20; i++) {
        status = (await api("POST", "/bespoke-quotes/payment-status", { body: { token, checkoutId: id } })).json;
        if (status?.quote?.status === "CONFIRMED" && status.paidBooking) break;
        await sleep(3000);
      }
      const label = Number(String(paid.label).replace(/[^\d.]/g, ""));
      // The amount Google Ads is given on the live site is the accepted payment on the record. Test-card payments are never
      // reported to Google Ads, by design, so here there must be no value at all.
      const saved = (await api("GET", `/owner/bespoke-quotes/detail?reference=${encodeURIComponent(booked.json.reference)}`, { owner: true })).json?.request;
      const accepted = (saved?.payments ?? []).filter((p) => p.outcome === "accepted");
      record("Down Royal, different addresses, Estate: paid on Stripe's test page for exactly the discounted price, and saved as exactly that", label === fare.totalGbp && status?.quote?.status === "CONFIRMED" && accepted.length === 1 && accepted[0].amountGbp === fare.totalGbp ? "PASS" : "FAIL", `form £${fare.totalGbp}; Stripe button "${paid.label}"; booking ${status?.quote?.status}; saved payment £${accepted.map((p) => p.amountGbp).join(", £")}`);
      record("Down Royal: a test-card payment is never reported to Google Ads", status?.quote?.status === "CONFIRMED" && status.paidBooking === undefined ? "PASS" : "FAIL", `Google Ads value: ${status?.paidBooking ? `£${status.paidBooking.valueGbp}` : "none"}`);
      const kept = (await claimsOn(EVENT.day)).filter((r) => r.stage === "confirmed" && held.some((h) => h.startMs === r.startMs && h.endMs === r.endMs));
      const drives = [(await single(HALL, EVENT.venue, times[0], "estate")).drive, (await single(EVENT.venue, MARKET, times[1], "estate")).drive];
      const mins = held.map((h) => Math.round((h.endMs - h.startMs) / 60_000));
      record("Down Royal: both journeys reserved on the one driver, each with its drive, 20 minutes' traffic, 10 minutes' waiting and the margins", held.length === 2 && kept.length === 2 && mins.every((m, i) => { const leg = saved?.instant?.legs?.[i]?.minutes; const drive = leg - 20 - 10; return m === 60 + leg && drive >= drives[i] - 0.05 && drive < drives[i] + 1.05; }) && saved?.instant?.trafficMinutes === 20 && saved.instant.waitingMinutes === 10 && held.every((h) => h.driver === "owner") ? "PASS" : "FAIL", `measured drives ${drives.join(" and ")} min; held ${held.map((h) => span(h)).join(", ")}; confirmed ${kept.length} of 2 (margins 60, traffic and waiting 30, the rest is the drive)`);
      const clash = await ask({ to_event: leg(HALL, times[0]) });
      const other = clash.mode === "unavailable" ? clash.legs[0].alternatives : [];
      const again = other.length ? await ask({ to_event: leg(HALL, other[0]) }) : null;
      record("Down Royal: the next customer is refused that time and offered others at the full fare", clash.mode === "unavailable" && (!again || (again.mode === "book" && again.fares.saloon.totalGbp === out.fares.saloon.totalGbp)) ? "PASS" : "FAIL", `${clash.mode}; other times ${other.join(", ") || "none that day"}; first at £${again?.fares?.saloon?.totalGbp ?? "-"}`);

      // A concert quotation, home to a different address: the fare suggested to the owner has the 5% in it.
      const day = isoDate(47);
      const asked = await api("POST", "/bespoke-quotes/request", { body: {
        category: "event", customerName: "Pilot Test Concert", customerEmail: nextEmail(), customerPhone: "07700 900462", pickupAddress: HALL, destinationAddress: "The SSE Arena, 2 Queens Quay, Belfast BT3 9QQ", date: day, time: "18:30", passengers: 2,
        eventTitle: `Pilot rehearsal concert ${Date.now()}`, eventDate: day, eventVenue: "The SSE Arena, Belfast", serviceLegs: ["to_event", "from_event"], returnJourney: true, returnDate: day, returnTime: "22:45",
        returnPickupAddress: "The SSE Arena, 2 Queens Quay, Belfast BT3 9QQ", returnDestinationAddress: MARKET, termsAccepted: true, privacyAcknowledged: true, termsVersion: "2026-10", turnstileToken: "XXXX.DUMMY.TOKEN.XXXX" } });
      need([200, 201].includes(asked.status) && asked.json?.reference, `concert request HTTP ${asked.status} ${String(asked.json?.error ?? "").slice(0, 100)}`);
      for (const vehicle of ["saloon", "estate"]) {
        const r = (await api("POST", "/owner/fare-recommendation", { owner: true, body: { source: "bespoke", reference: asked.json.reference, overrides: { vehicle, suitcases: 0 } } })).json?.recommendation;
        const sum = (r?.journeys ?? []).reduce((s, j) => s + j.fareGbp, 0);
        record(`Concert quotation, different address home, ${vehicle}: the suggested fare has 5% off both journeys together`, r?.status === "ready" && r.journeys.length === 2 && r.returnDiscount?.percent === 5 && Math.abs(r.recommendedFareGbp - sum * 0.95) <= 1.05 ? "PASS" : "FAIL", r ? `${r.status}: £${(r.journeys ?? []).map((j) => j.fareGbp).join(" + £")} → £${r.recommendedFareGbp} ${(r.missing ?? []).map((m) => m.code).join(",")}` : "no recommendation");
      }
    });

    // ══ BELFAST–DUBLIN PILOT ══════════════════════════════════════════════════════════════════
    const DUB = await findPlace("Dublin Airport", /Dublin Airport/i);
    const CH = await findPlace("Belfast City Hall", /City Hall/i);
    // The owner's base, fixed (an address search for "Glengormley" can return a different place from run to
    // run, which made the 07:00 job look hours long and left test days with no fit).
    const GLEN = { label: "Glengormley, Newtownabbey", lat: 54.6825, lng: -5.9522 };
    const glenFound = await findPlace("Glengormley", /Glengormley/i).catch(() => null);
    record("Test setup: owner base fixed at Glengormley", "INFO", glenFound ? `address search returned ${glenFound.lat.toFixed(3)}, ${glenFound.lng.toFixed(3)} (fixed base 54.683, -5.952)` : "address search returned nothing");
    const at = (p) => ({ label: p.label, lat: p.lat, lng: p.lng });
    const pilotQuoteBody = (day, time) => ({ ...quoteBody(day, time), pickupAddress: DUB.label, pickupLat: DUB.lat, pickupLng: DUB.lng, pickupPlaceId: DUB.placeId, dropoffAddress: CH.label, dropoffLat: CH.lat, dropoffLng: CH.lng, dropoffPlaceId: CH.placeId, fromAirport: true, airportCode: "DUB" });
    const pilotPlaces = { places: { pickupPlaceId: DUB.placeId, dropoffPlaceId: CH.placeId }, labels: { pickupLabel: DUB.label, dropoffLabel: CH.label, isFromAirport: true, airportCode: "DUB", flightNumber: "EI3330" } };
    const askOffer = async (body) => {
      const tq = Date.now();
      const q = await api("POST", "/quote/calculate", { body });
      const quoteMs = Date.now() - tq;
      need(q.status === 200 && q.json?.ok && typeof q.json.quoteReceipt === "string", `quote: HTTP ${q.status} ${q.json?.reason ?? ""}`);
      const to = Date.now();
      const o = await api("POST", "/quote/smart-journey", { owner: true, body: { quoteReceipt: q.json.quoteReceipt } });
      const offerMs = Date.now() - to;
      return { q, quoteMs, offerMs, timing: o.json?.timing ?? null, offer: o.json?.offer ?? null, reason: String(o.json?.reason ?? (o.json?.offer ? "offer" : `HTTP ${o.status}`)) };
    };
    const median = (xs) => { const a = [...xs].sort((x, y) => x - y); return a[Math.floor(a.length / 2)]; };
    const pilotSet = (body) => api("POST", "/owner/smart-journey/pilot", { owner: true, body });
    const pilotStop = (body = {}) => api("POST", "/owner/smart-journey/pilot/stop", { owner: true, body });
    const jobs = [];
    const jobWaits = [];
    let jobsNeverSeen = 0;
    let satFit = null;
    // The practice job drops off at Dublin Airport about 11:20. With the 15-minute same-airport gap (owner, 23 Dec 2026) the
    // passenger is met from 11:35: a landing at 11:10 keeps that inside the 30-minute limit for a changed time; 11:00 did not
    // (run 51410550009, rightly no offer).
    const addJob = async (day, time) => {
      const r = await api("POST", "/owner/smart-journey/journeys", { owner: true, body: { kind: "external_booking", label: "Pilot rehearsal OTS job", externalSource: "ots", date: day, time, from: at(GLEN), to: at(DUB), confirmed: true } });
      need(r.status === 201 && r.json?.journey?.id, `owner journey: HTTP ${r.status} ${JSON.stringify(r.json ?? {}).slice(0, 160)}`);
      jobs.push(r.json.journey.id);
      // KV answers from each location's cache for up to 60 s and takes one write a second per key. Asking for an
      // offer within a second of adding the job (as this script did) can be answered from a diary without it.
      // Wait until the diary this location serves shows the job (17 Dec evening runs).
      const t0 = Date.now();
      let seen = false;
      while (Date.now() - t0 < 75_000) {
        const dia = await api("GET", `/owner/smart-journey/diary?from=${day}&to=${day}`, { owner: true });
        if (dia.status === 200 && (dia.json?.segments ?? []).some((x) => x.type === "commitment" && x.commitment?.kind === "external_booking" && x.commitment?.date === day && x.commitment?.time === time)) { seen = true; break; }
        await sleep(2500);
      }
      const waited = Date.now() - t0;
      jobWaits.push(waited);
      if (!seen) jobsNeverSeen++;
      if (waited < 1300) await sleep(1300 - waited);
      return r.json.journey.id;
    };
    const removeJob = async (id) => {
      const r = await api("DELETE", `/owner/smart-journey/journeys?id=${encodeURIComponent(id)}`, { owner: true });
      await sleep(1300);
      return r;
    };
    // The payment guard keys a payment on email, route, day and time; with 80 fictional addresses an earlier run's
    // payment for the same pilot day and 11:00 can answer first ("payment_in_progress"), before the check under test.
    // Only then is the same request made again as another fictional customer (21 Dec); every retry is counted.
    let guardRetries = 0;
    const pilotPage = async (day, label, found, extra = {}) => {
      let r = await openPage(day, "11:10", label, { quote: found.q, offerToken: found.offer?.token, offerPrice: found.offer?.priceGbp, ...pilotPlaces, ...extra });
      for (let i = 2; i <= 4 && !r.ok && r.status === 409 && r.code === "payment_in_progress"; i++) {
        guardRetries++;
        r = await openPage(day, "11:10", `${label}-r${i}`, { quote: found.q, offerToken: found.offer?.token, offerPrice: found.offer?.priceGbp, ...pilotPlaces, ...extra, fresh: true });
      }
      return r;
    };
    /**
     * Wait until the pilot's state is the same at every Cloudflare location that answers here: eight reads on
     * separate connections, twice running. (Ordinary settings can take up to a minute to reach every location.)
     */
    const settleAll = async (what, check, ms = 100_000) => {
      const t0 = Date.now();
      let streak = 0;
      let last = [];
      while (Date.now() - t0 < ms) {
        last = await Promise.all(Array.from({ length: 8 }, () => api("GET", "/owner/smart-journey/pilot", { owner: true, fresh: true })));
        streak = last.every((r) => r.status === 200 && check(r.json)) ? streak + 1 : 0;
        if (streak >= 2) return Date.now() - t0;
        await sleep(3000);
      }
      throw new Stop(`${what}: not the same at every location after ${Math.round(ms / 1000)} s (answered by ${tally(last.map((r) => r.colo))})`);
    };
    const liveEverywhere = (j) => j?.offersLive === true && j?.central?.verified === true && j?.central?.stopped === false;
    /**
     * A customer opens a pilot payment page. A fare is only payable while the owner's diary is as it was when the
     * fare was offered; if the Worker's log says the diary changed in between (for example an earlier unpaid page
     * just lapsed), the customer asks for the fare again, as the website does. Anything else is returned as it is.
     */
    const payablePage = async (day, label, first = null) => {
      let found = first ?? (await askOffer(pilotQuoteBody(day, "11:10")));
      let page = null;
      let why = [];
      for (let i = 0; i < 3; i++) {
        need(found.offer, `${label}: no fare on ${day} (${found.reason})`);
        const from = tail ? tail.text.length : 0;
        page = await pilotPage(day, `${label}${i ? `-${i + 1}` : ""}`, found);
        if (page.ok || !(page.status === 409 && page.code === "smart_journey_unavailable")) break;
        await sleep(6000);
        why = refusalReasons(tail, from);
        if (!why.some((w) => /diary changed/i.test(w))) break;
        found = await askOffer(pilotQuoteBody(day, "11:10"));
      }
      return { page, found, why };
    };
    const enforcedNormal = await priceTable();
    // The same 340 days as before, asked for in two-week slices and added up: staging keeps every earlier run's offers (870+), which
    // took one request for the whole period close to or past its 120 s limit. Nothing is left out of the check.
    const fullReport = async () => {
      const sum = {};
      let status = 200;
      for (let d = 0; d <= 340; d += 14) {
        const asked = Date.now();
        const r = await api("GET", `/owner/smart-journey/pilot/report?from=${isoDate(d)}&to=${isoDate(Math.min(340, d + 13))}`, { owner: true });
        reportSlices.push(Date.now() - asked);
        if (r.status !== 200 || !r.json?.report) { status = r.status; break; }
        for (const [k, v] of Object.entries(r.json.report)) if (typeof v === "number") sum[k] = round2((sum[k] ?? 0) + v);
        // Offers this rehearsal asks for with the owner key are reported apart as tests (#1302): count them here as before.
        const t = r.json.report.testOffers;
        if (t) {
          sum.offersGenerated = round2((sum.offersGenerated ?? 0) + t.generated);
          sum.offersDisplayed = round2((sum.offersDisplayed ?? 0) + t.displayed);
        }
      }
      return { status, json: { report: status === 200 ? sum : null } };
    };
    const reportSlices = [];
    const reportAsked = Date.now();
    const displayedBefore = (await fullReport()).json.report.offersDisplayed;
    record("Owner's fares report answers on staging's long history", "INFO", `340 days in ${reportSlices.length} slices: ${((Date.now() - reportAsked) / 1000).toFixed(1)} s in all; slowest slice ${(Math.max(...reportSlices) / 1000).toFixed(1)} s`);

    try {
      const sj = await api("POST", "/owner/smart-journey/settings", { owner: true, body: { activated: true } });
      need(sj.status >= 200 && sj.status < 300, `Smart Journey settings: HTTP ${sj.status}`);
      const sw = await api("POST", "/owner/smart-journey/offers", { owner: true, body: { enabled: true } });
      need(sw.status === 200, `offer switch (staging only): HTTP ${sw.status} ${JSON.stringify(sw.json ?? {}).slice(0, 160)}`);
      await pilotStop({ resume: true });
      await pilotSet({ enabled: false });

      // P1. Pilot off: no offers anywhere.
      await addJob(D[1], "07:00");
      const off = await askOffer(pilotQuoteBody(D[1], "11:10"));
      record("Pilot off: a Dublin Airport → Belfast quote that fits an empty drive gets the normal quote only", !off.offer && off.reason === "pilot_off" ? "PASS" : "FAIL", `offer: ${off.offer ? "yes" : "no"}; reason: ${off.reason}`);

      // P2. Pilot on: offered on the corridor; Lisburn → Newry is not.
      // The corridor steps below use the "Belfast–Dublin only" area (#1299 adds the whole service area, tested later).
      const on = await pilotSet({ enabled: true, area: "belfast_dublin" });
      need(on.status === 200 && on.json?.pilotLive === true, `pilot on: HTTP ${on.status}`);
      const onEverywhereMs = await settleAll("pilot on", liveEverywhere);
      record("Test setup: the pilot switch (an ordinary setting) reached every Cloudflare location that answers here", "INFO", `${onEverywhereMs} ms after it was switched on`);
      const cov = (await api("GET", "/owner/smart-journey/pilot", { owner: true })).json?.coverage;
      record("Dashboard data: Belfast side, Dublin side and exclusions are listed in plain words", cov && cov.belfastSide.includes("Lisburn") && cov.dublinSide.length === 2 && cov.notIncluded.includes("Newry") === false && cov.notIncluded.includes("Banbridge") ? "PASS" : "FAIL", cov ? `Belfast side: ${cov.belfastSide.length} places; not included: ${cov.notIncluded.join(", ")}` : "no coverage");
      const P2 = await askOffer(pilotQuoteBody(D[1], "11:10"));
      const why = async (day) => {
        const c = await api("POST", "/owner/smart-journey/check", { owner: true, body: { enquiry: { from: { ...at(DUB), airportCode: "DUB" }, to: at(CH), date: day, time: "11:10", type: "airport_collection" } } });
        const m = (c.json?.result?.matches ?? []).map((x) => `${x.movementKind}:${x.rating}:${(x.reasons ?? []).join("/").slice(0, 160)}:routes=${Object.values(x.routes ?? {}).map((r) => r?.source).join(",")}`);
        const dia = await api("GET", `/owner/smart-journey/diary?from=${day}&to=${day}`, { owner: true });
        const commits = (dia.json?.segments ?? []).filter((x) => x.type === "commitment").map((x) => `${x.commitment?.kind}@${x.commitment?.date} ${x.commitment?.time} ${String(x.commitment?.label ?? "").replace(/\S+@\S+/g, "[email]").slice(0, 40)}`);
        return `check HTTP ${c.status}: ${m.join(" | ").slice(0, 700)} | diary: ${commits.join("; ").slice(0, 400)}`;
      };
      if (!P2.offer) record("Diagnosis: why no offer on the first test day", "INFO", `${P2.reason}; timing ${JSON.stringify(P2.timing)}; ${await why(D[1])}`);
      record("Pilot on: a Dublin Airport → Belfast City Hall passenger on the empty drive home gets a pilot fare below the normal price", P2.offer && P2.offer.priceGbp < P2.q.json.amount ? "PASS" : "FAIL", P2.offer ? `normal £${P2.q.json.amount} → pilot £${P2.offer.priceGbp}; pickup ${P2.offer.pickupTime}` : `reason: ${P2.reason}`);
      const newry = await askOffer(quoteBody(D[1], "11:10"));
      record("Pilot on: a Lisburn → Newry quote (outside the corridor) gets the normal quote only", !newry.offer && /^outside_(pilot|area)/.test(newry.reason) ? "PASS" : "FAIL", `reason: ${newry.reason}`);

      // P3. Paying a pilot fare with Stripe's test card.
      // The owner's journeys can never lose a change (#1231, 18 Dec 2026): six added at the same instant, each
      // on its own connection (so from whichever locations answer), then two edits and a delete at once.
      await section("Owner's journeys: simultaneous changes", async () => {
        // Inside the 60 days over which the owner's journeys are protected.
        const days = journeyDays;
        need(days.length === 6, `six clean days within 55 days (found ${days.length})`);
        const body = (day, time, label) => ({ kind: "external_booking", label, externalSource: "ots", date: day, time, from: at(GLEN), to: at(DUB), confirmed: true });
        const t0 = Date.now();
        const added = await Promise.all(days.map((d, i) => api("POST", "/owner/smart-journey/journeys", { owner: true, fresh: true, body: body(d, "06:30", `Rehearsal simultaneous job ${i + 1}`) })));
        const ids = added.map((r) => r.json?.journey?.id).filter(Boolean);
        jobs.push(...ids);
        const listed = (await api("GET", "/owner/smart-journey/journeys", { owner: true, fresh: true })).json?.journeys ?? [];
        const kept = ids.filter((id) => listed.some((j) => j.id === id));
        const protectedNow = [];
        for (const d of days) protectedNow.push(...(await claimsOn(d)).filter((r) => r.stage === "confirmed" && String(r.idempotencyKey ?? "").startsWith("manual:") && ids.some((id) => String(r.idempotencyKey).includes(id))));
        record(
          "Owner's journeys: six added at the same instant on separate connections are all saved, all listed straight away and all protected",
          added.every((r) => r.status === 201) && kept.length === 6 && protectedNow.length === 6 ? "PASS" : "FAIL",
          `saved ${added.filter((r) => r.status === 201).length} of 6 (versions ${added.map((r) => r.json?.version).join(", ")}); listed at once ${kept.length}; protected in the ledger ${protectedNow.length}; answered by ${tally(added.map((r) => r.colo))}; ${Date.now() - t0} ms`,
        );
        // Two edits (different journeys) and a delete, at the same instant.
        const byId = (id) => listed.find((j) => j.id === id);
        const [e1, e2, del] = await Promise.all([
          api("PUT", "/owner/smart-journey/journeys", { owner: true, fresh: true, body: { id: ids[0], journey: { ...body(days[0], "07:15", "Rehearsal simultaneous job 1 moved"), updatedAt: byId(ids[0])?.updatedAt } } }),
          api("PUT", "/owner/smart-journey/journeys", { owner: true, fresh: true, body: { id: ids[1], journey: { ...body(days[1], "07:45", "Rehearsal simultaneous job 2 moved"), updatedAt: byId(ids[1])?.updatedAt } } }),
          api("DELETE", `/owner/smart-journey/journeys?id=${encodeURIComponent(ids[2])}`, { owner: true, fresh: true }),
        ]);
        // The same journey changed again from an out-of-date view (the first edit's base): refused, nothing saved.
        const staleEdit = await api("PUT", "/owner/smart-journey/journeys", { owner: true, fresh: true, body: { id: ids[0], journey: { ...body(days[0], "09:00", "Rehearsal stale edit"), updatedAt: byId(ids[0])?.updatedAt } } });
        const after = (await api("GET", "/owner/smart-journey/journeys", { owner: true, fresh: true })).json?.journeys ?? [];
        const j1 = after.find((j) => j.id === ids[0]);
        const j2 = after.find((j) => j.id === ids[1]);
        const manualOn = async (d) => (await claimsOn(d)).filter((r) => r.stage === "confirmed" && String(r.idempotencyKey ?? "").startsWith("manual:") && ids.some((id) => String(r.idempotencyKey).includes(id)));
        const p0 = await manualOn(days[0]);
        const p2 = await manualOn(days[2]);
        const hm = (ms) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit" }).format(new Date(ms));
        const firstBefore = protectedNow.find((r) => String(r.idempotencyKey).includes(ids[0]));
        record(
          "Owner's journeys: two edits and a delete at the same instant all apply; a later edit from an out-of-date view of the same journey is refused and nothing is overwritten; protection follows exactly",
          [e1.status, e2.status, del.status].every((x) => x === 200) && staleEdit.status === 409 && j1?.time === "07:15" && j2?.time === "07:45" && !after.some((j) => j.id === ids[2]) && p0.length === 1 && firstBefore && p0[0].startMs - firstBefore.startMs === 45 * 60_000 && p2.length === 0 ? "PASS" : "FAIL",
          `edits HTTP ${e1.status}, ${e2.status}; delete HTTP ${del.status}; stale edit HTTP ${staleEdit.status} (${String(staleEdit.json?.error ?? "").slice(0, 80)}); job 1 at ${j1?.time}, job 2 at ${j2?.time}; deleted job listed: ${after.some((j) => j.id === ids[2])}; protection: moved job from ${firstBefore ? hm(firstBefore.startMs) : "?"} to ${p0.map((r) => hm(r.startMs)).join(",") || "none"} (45 min later expected), deleted job ${p2.length}`,
        );
        for (const id of ids) if (id !== ids[2]) await removeJob(id);
      });

      await section("Paying a pilot fare", async () => {
        need(P2.offer, "no pilot offer to pay");
        const { page, why: whyNot } = await payablePage(D[1], "PILOT-1", P2);
        need(page.ok, `page: ${describe(page)}${whyNot.length ? `; the Worker's reason: ${tally(whyNot)}` : ""}`);
        const paid = await payPage(page.checkoutId, "pilot-1");
        const entry = paid.ok ? (await claimsOn(D[1])).find((r) => r.paymentReference === paid.paymentReference && r.stage === "confirmed") : null;
        if (entry) pilotPaid = { day: D[1], ref: paid.paymentReference, startMs: entry.startMs, endMs: entry.endMs };
        record("A pilot fare is paid with Stripe's test card at the pilot price and confirmed; its whole driver commitment is reserved", paid.ok && entry && Number(page.amount) < Number(P2.q.json.amount) + EXTRAS && Number(page.amount) >= P2.offer.priceGbp ? "PASS" : "FAIL", paid.ok ? `charged £${page.amount} (pilot £${P2.offer.priceGbp} + extras £${EXTRAS}); ledger: ${span(entry)}` : paid.error);
        // An ordinary (non-pilot) booking cannot take that time.
        const rival = await openPage(D[1], "12:00", "PILOT-rival");
        record("Shared protection: an ordinary Lisburn → Newry booking cannot take the pilot booking's time", noPage(rival) ? "PASS" : "FAIL", describe(rival));
      });

      // P4. The source job is removed while a pilot page is open.
      await section("Source job removed", async () => {
        let job = null, f = null, dayX = null;
        const tried = [];
        let diagnosed = 0;
        for (const d of [D[2], D[8], D[9], D[10], D[11]]) {
          const id = await addJob(d, "07:00");
          const g = await askOffer(pilotQuoteBody(d, "11:10"));
          tried.push(`${d}: ${g.reason}`);
          if (g.offer) { job = id; f = g; dayX = d; break; }
          // Diagnosis (17 Dec evening run: every later day answered no_fit): what the engine saw, and whether a
          // short wait changes the answer. Times and kinds only; no references.
          if (diagnosed < 2) {
            diagnosed++;
            const led = (await claimsOn(d)).filter((x) => x.stage !== "released" && x.stage !== "invalidated").map((x) => `${String(x.paymentReference ?? "").startsWith("manual:") ? "manual" : "booking"}:${x.stage}:${londonDay(x.startMs).slice(5)} ${londonTime(x.startMs)}-${londonTime(x.endMs)}`);
            const seen = await why(d);
            await sleep(8000);
            const again = await askOffer(pilotQuoteBody(d, "11:10"));
            record(`Diagnosis: no fit on ${d} straight after adding the job`, "INFO", `first: ${g.reason}; timing ${JSON.stringify(g.timing)}; ledger that day: ${led.join(", ") || "none"}; ${seen}; 8 s later: ${again.reason}${again.offer ? ` £${again.offer.priceGbp}` : ""}; timing ${JSON.stringify(again.timing)}`);
            if (again.offer) { job = id; f = again; dayX = d; break; }
          }
          await removeJob(id);
        }
        need(f?.offer, `no day with a fit: ${tried.join("; ")}`);
        const page = await pilotPage(dayX, "PILOT-2", f);
        need(page.ok, `page: ${describe(page)}`);
        const before = (await claimsOn(dayX)).find((r) => r.checkoutId === page.checkoutId)?.stage;
        const del = await removeJob(job);
        await sleep(3000);
        const after = (await claimsOn(dayX)).find((r) => r.checkoutId === page.checkoutId)?.stage;
        const again = await pilotPage(dayX, "PILOT-2b", f);
        record("Source job removed: the open pilot page stops holding the time, and the old offer link cannot start a new payment", before === "held" && del.status === 200 && after === "invalidated" && again.refused && /no longer available/i.test(again.error) ? "PASS" : "FAIL", `hold before: ${before}; owner delete HTTP ${del.status}; hold after: ${after}; reopening: ${describe(again)}`);
      });

      // P5/P6. Emergency stop, kept in the reservation ledger (#1227): the same at every Cloudflare location at
      // once. A customer already paying is honoured; everyone else is refused from the moment the stop is stored,
      // wherever their request is answered. Ordinary quotes and payments carry on.
      //
      // A pilot fare can only be paid while the owner's diary is as it was when the fare was offered (that is how
      // stale offers are refused). So every practice job is added FIRST, each fare is asked for again just before
      // it is used, and the diary's version is read before and after the burst: if it did not move, the only thing
      // that could refuse those customers was the stop. A control burst without a stop shows the same requests
      // normally do get a page.
      await section("Emergency stop", async () => {
        const fitDays = [];
        const tried = [];
        for (const d of [D[3], D[4], D[5], D[6], D[7], D[8], D[9], D[10], ...spare.slice(4)]) {
          if (fitDays.length === 4) break;
          if (fitDays.some((x) => x.day === d)) continue;
          const id = await addJob(d, "07:00");
          const f = await askOffer(pilotQuoteBody(d, "11:10"));
          tried.push(`${d}: ${f.reason}`);
          if (f.offer) fitDays.push({ day: d });
          else await removeJob(id);
        }
        need(fitDays.length === 4, `no four days with a fit: ${tried.join("; ")}`);
        const [inflight, control, after, raced] = fitDays;
        const freshOffer = async (x, what) => {
          const f = await askOffer(pilotQuoteBody(x.day, "11:10"));
          need(f.offer, `${what}: no fare on ${x.day} (${f.reason})`);
          return f;
        };
        const ownerVersion = async (day) => {
          const r = await api("GET", `/owner/reservations?from=${day}&to=${day}`, { owner: true });
          need(r.status === 200, `the owner's ledger view: HTTP ${r.status}`);
          return Number(r.json?.driverVersions?.owner ?? 0);
        };
        const places = (list) => tally(list.map((r) => r.colo));
        const dash = () => api("GET", "/owner/smart-journey/pilot", { owner: true, fresh: true });
        // Refused: the usual "fare no longer available", or the existing duplicate-request guard (a request the
        // script's own connection retry sent twice while the first was still being answered).
        const gone = (p) => !p.ok && p.status === 409 && (p.code === "smart_journey_unavailable" || p.code === "payment_in_progress");
        const others = (list) => list.filter((p) => !p.ok && !gone(p)).map((p) => `HTTP ${p.status} ${p.code}`);
        const stopNow = () => api("POST", "/owner/smart-journey/pilot/stop", { owner: true, fresh: true, body: {} });
        const isConfirmed = (r) => r.status === 200 && r.json?.central?.verified === true && r.json?.central?.stopped === true && Number.isFinite(Number(r.json?.central?.atMs));
        /** After a lift: wait until a fare is offered again, and out the minute a location's settings copy can lag. */
        const liftedEverywhere = async (x) => {
          const tl = Date.now();
          let f = null;
          while (Date.now() - tl < 100_000) {
            f = await askOffer(pilotQuoteBody(x.day, "11:10"));
            if (f.offer) break;
            await sleep(4000);
          }
          const backMs = Date.now() - tl;
          await settleAll("the lift", liveEverywhere);
          const everywhereMs = Date.now() - tl;
          return { f: await askOffer(pilotQuoteBody(x.day, "11:10")), backMs, everywhereMs };
        };

        // The pilot is live at every location before anything is tried from several of them.
        await settleAll("pilot live before the stop tests", liveEverywhere);

        // The customer already at the payment step when the stop is pressed.
        const { page: paying, why: payingWhy } = await payablePage(inflight.day, "PILOT-4");
        need(paying.ok, `page: ${describe(paying)}${payingWhy.length ? `; the Worker's reason: ${tally(payingWhy)}` : ""}`);

        // Control, pilot live and no stop: six customers press Pay on one fare at the same instant, each on their
        // own connection. One gets it. (If the diary changed under the fare, it is asked for again, once.)
        let controlBurst = [];
        let controlWhy = [];
        for (let attempt = 0; attempt < 2; attempt++) {
          const controlOffer = await freshOffer(control, "control");
          const from = tail ? tail.text.length : 0;
          controlBurst = await Promise.all(Array.from({ length: 6 }, (_, i) => pilotPage(control.day, `PILOT-CTRL-${attempt ? "B" : ""}${i + 1}`, controlOffer, { fresh: true })));
          await sleep(6000);
          controlWhy = refusalReasons(tail, from);
          if (controlBurst.some((p) => p.ok) || !controlWhy.some((w) => /diary changed/i.test(w)) || controlWhy.some((w) => /already booking/i.test(w))) break;
        }
        record(
          "Control, no stop: 6 customers press Pay on one fare at the same instant and exactly one gets the payment page",
          controlBurst.filter((p) => p.ok).length === 1 && controlBurst.filter(gone).length === 5 ? "PASS" : "FAIL",
          `payment pages: ${controlBurst.filter((p) => p.ok).length}; refused: ${controlBurst.filter(gone).length}${others(controlBurst).length ? `; other answers: ${tally(others(controlBurst))}` : ""}; the Worker's reasons for the refusals: ${tally(controlWhy) || "none logged"}; answered by ${places(controlBurst)}`,
        );

        // The fare the next burst will try, asked for now, and the diary's version at this moment.
        const afterOffer = await freshOffer(after, "fare for the burst after the stop");
        const versionBefore = await ownerVersion(after.day);
        // Every location that answers has just read the pilot settings, so it holds a copy saying "live" for up
        // to a minute: exactly the copy that used to let a payment through after the stop.
        const warm = await Promise.all(Array.from({ length: 24 }, dash));
        need(warm.every((r) => r.status === 200 && r.json?.pilotLive === true && r.json?.central?.verified === true && r.json?.central?.stopped === false), "the pilot was not live at every location before the stop");

        const t0 = Date.now();
        const logFrom = tail ? tail.text.length : 0;
        const stop = await stopNow();
        const stopMs = Date.now() - t0;
        // The instant it is confirmed: sixteen customers on that fare and twenty-four dashboard reads, all at once.
        const [burst, seen] = await Promise.all([
          Promise.all(Array.from({ length: 16 }, (_, i) => pilotPage(after.day, `PILOT-AFTER-${i + 1}`, afterOffer, { fresh: true }))),
          Promise.all(Array.from({ length: 24 }, dash)),
        ]);
        const versionAfter = await ownerVersion(after.day);
        const confirmed = isConfirmed(stop);
        const burstPages = burst.filter((p) => p.ok).length;
        // The Worker's own reason for each refusal: every one must be the stop.
        await sleep(6000);
        const burstWhy = refusalReasons(tail, logFrom);
        const byTheStop = (w) => w === "decision: pilot_stopped" || /stopped by the owner/i.test(w);
        const claimedAfter = (await claimsOn(after.day)).filter((r) => r.createdAtMs >= t0 && r.stage !== "released" && r.stage !== "invalidated" && !String(r.paymentReference ?? "").startsWith("manual:") && !String(r.idempotencyKey ?? "").startsWith("manual:"));
        record(
          `Emergency stop, confirmed in ${stopMs} ms: in the instant after it, 0 of 16 simultaneous customers get a discounted payment page and nothing is claimed, on a fare that was payable until the stop`,
          confirmed && burstPages === 0 && others(burst).length === 0 && claimedAfter.length === 0 && burstWhy.length > 0 && burstWhy.every(byTheStop) ? "PASS" : "FAIL",
          `stop HTTP ${stop.status}, confirmed by the ledger: ${stop.json?.central?.stopped === true}; payment pages: ${burstPages}; refused with the usual "fare no longer available": ${burst.filter(gone).length}${others(burst).length ? `; other answers: ${tally(others(burst))}` : ""}; new claims on that day: ${claimedAfter.length}; the Worker's own reasons for the refusals: ${tally(burstWhy) || "none logged"}; diary version ${versionBefore} → ${versionAfter} (the stop closing unpaid discounted pages releases their holds, which moves it); answered by ${places(burst)}`,
        );

        // Every location's dashboard shows the stop at once, from the ledger, even where the settings copy lags.
        const showStop = seen.filter((r) => r.status === 200 && r.json?.central?.verified === true && r.json?.central?.stopped === true && r.json?.pilotLive === false && r.json?.settings?.emergencyStop === true);
        const lagging = seen.filter((r) => r.json?.central?.settingsCopyStopped === false);
        record(
          "The stop is the same at every location at once: 24 simultaneous dashboard reads straight after it all show it (from the ledger)",
          confirmed && showStop.length === seen.length ? "PASS" : "FAIL",
          `${showStop.length} of ${seen.length} show the stop; answered by ${places(seen)}; reads where that location's own settings copy still said "not stopped": ${lagging.length}${lagging.length ? ` (${places(lagging)})` : ""}`,
        );
        const locations = new Set([...burst, ...seen].map((r) => r.colo).filter((c) => c && c !== "?"));
        record(
          locations.size >= 2 ? "Different Cloudflare locations took part in the simultaneous test" : "Different Cloudflare locations: NOT SHOWN in this run (every request was answered by one location; where a request lands is not in the script's hands)",
          locations.size >= 2 ? "PASS" : "INFO",
          `${locations.size} location${locations.size === 1 ? "" : "s"}: ${[...locations].join(", ")} (warm-up reads before the stop: ${places(warm)}). ${lagging.length ? `${new Set(lagging.map((r) => r.colo)).size} of them still held an out-of-date settings copy when the stop was already in force there.` : "None of them showed an out-of-date settings copy in this run."}`,
        );

        // No new fare is offered, and the old link cannot start a payment.
        const fresh = await askOffer(pilotQuoteBody(after.day, "11:10"));
        const old = await pilotPage(after.day, "PILOT-3", afterOffer);
        record("While stopped: no new pilot fare is offered and an existing offer link cannot start a payment", !fresh.offer && fresh.reason === "pilot_stopped" && noPage(old) ? "PASS" : "FAIL", `new offer: ${fresh.offer ? "yes" : "no"} (${fresh.reason}); old link: ${describe(old)}`);

        // The customer who had only opened a discounted payment page when the stop was pressed: the stop closes
        // that page (owner decision, 18 Dec 2026), so it cannot be paid at the discount. A booking already paid
        // stands. (A payment being made at that very instant is honoured: Stripe decides close-or-pay atomically;
        // that case is proved by the automated checks.)
        const pagesReport = stop.json?.unpaidDiscountedPages;
        const closedEntry = (await claimsOn(inflight.day)).find((r) => r.checkoutId === paying.checkoutId);
        const tryPay = await payPage(paying.checkoutId, "pilot-4");
        const stillPaid = pilotPaid ? (await claimsOn(pilotPaid.day)).find((r) => r.paymentReference === pilotPaid.ref && r.stage === "confirmed") : null;
        record(
          "The stop closes unpaid discounted payment pages: the customer who had only opened theirs cannot pay it at the discount; the pilot booking already paid stands untouched",
          pagesReport?.checked === true && Number(pagesReport.closed) >= 1 && closedEntry?.stage === "released" && !tryPay.ok && stillPaid && stillPaid.startMs === pilotPaid.startMs && stillPaid.endMs === pilotPaid.endMs ? "PASS" : "FAIL",
          `stop report: ${JSON.stringify(pagesReport ?? null)}; that page's hold: ${closedEntry?.stage ?? "not found"}; paying it: ${tryPay.ok ? "PAID (should not be possible)" : `refused (${String(tryPay.error ?? "").slice(0, 120)})`}; paid pilot booking: ${stillPaid ? `confirmed, ${span(stillPaid)} unchanged` : "NOT FOUND"}`,
        );

        // Ordinary quotes and payments are untouched by the stop.
        const duringStop = await priceTable();
        const ordDay = spare[2];
        const ord = await openPage(ordDay, "15:00", "ORD-STOP");
        const ordPaid = ord.ok ? await payPage(ord.checkoutId, "ord-stop") : { ok: false, error: describe(ord) };
        const ordEntry = ordPaid.ok ? await entryOf(ordDay, ordPaid.paymentReference) : null;
        record(
          "While stopped: ordinary quotes are identical, and an ordinary booking is quoted, paid with the test card and confirmed as normal",
          JSON.stringify(duringStop) === JSON.stringify(enforcedNormal) && ordPaid.ok && ordEntry ? "PASS" : "FAIL",
          `quotes before ${JSON.stringify(enforcedNormal)} vs during the stop ${JSON.stringify(duringStop)}; ordinary booking: ${ordPaid.ok ? `paid and confirmed, ledger ${span(ordEntry)}` : ordPaid.error}`,
        );

        const relit = await pilotSet({ enabled: true });
        record("Switching the pilot on again does not lift the emergency stop", relit.json?.pilotLive === false && relit.json?.central?.stopped === true ? "PASS" : "FAIL", `pilotLive after 'on': ${relit.json?.pilotLive}; ledger stop: ${relit.json?.central?.stopped}`);
        const resumed = await pilotStop({ resume: true });
        record("Lifting the stop is a separate, deliberate step", resumed.status === 200 && resumed.json?.settings?.emergencyStop === false && resumed.json?.central?.verified === true && resumed.json?.central?.stopped === false ? "PASS" : "FAIL", `HTTP ${resumed.status}; ledger stop after the lift: ${resumed.json?.central?.stopped}`);
        // A lift can take up to a minute to reach every location. Then the same day's fare is offered again and
        // its payment page opens: the fare itself still works.
        let { f: again, backMs, everywhereMs } = await liftedEverywhere(after);
        let back = null;
        let tries = 0;
        for (; tries < 3 && again?.offer; tries++) {
          if (tries) {
            await sleep(10_000);
            again = await askOffer(pilotQuoteBody(after.day, "11:10"));
            if (!again.offer) break;
          }
          back = await pilotPage(after.day, `PILOT-5${tries ? `-${tries + 1}` : ""}`, again);
          if (back.ok || !(back.status === 409 && back.code === "smart_journey_unavailable")) break;
        }
        record(
          "After the lift the fare is offered again and its payment page opens",
          back?.ok ? "PASS" : "FAIL",
          again?.offer ? `offered again ${backMs} ms after the lift where this was asked, and at every location that answers here within ${everywhereMs} ms (£${again.offer.priceGbp}); payment page: ${back ? describe(back) : "not tried"}${tries > 0 && back?.ok ? ` (attempt ${tries + 1}: an earlier one met a location still catching up with the lift)` : ""}` : `no offer ${backMs} ms after the lift: ${again?.reason}`,
        );

        // A second stop, raced. Four customers press Pay on one fare; a quarter of a second later the stop and
        // four more customers arrive together. Whoever claimed before the stop keeps the page; nobody claims after it.
        const racedOffer = await freshOffer(raced, "fare for the race");
        const raceLogFrom = tail ? tail.text.length : 0;
        const firstWave = Array.from({ length: 4 }, (_, i) => pilotPage(raced.day, `PILOT-RACE-${i + 1}`, racedOffer, { fresh: true }));
        await sleep(250);
        const stop2Call = stopNow();
        const secondWave = Array.from({ length: 4 }, (_, i) => pilotPage(raced.day, `PILOT-RACE-${i + 5}`, racedOffer, { fresh: true }));
        const [stop2, race] = await Promise.all([stop2Call, Promise.all([...firstWave, ...secondWave])]);
        await sleep(6000);
        const raceWhy = refusalReasons(tail, raceLogFrom);
        const stopAt2 = Number(stop2.json?.central?.atMs);
        const racePages = race.filter((p) => p.ok);
        const raceClaims = (await claimsOn(raced.day)).filter((r) => racePages.some((p) => p.checkoutId === r.checkoutId));
        const lateClaims = raceClaims.filter((r) => !(r.createdAtMs <= stopAt2));
        record(
          "Racing the stop (4 customers press Pay on one fare, then the stop and 4 more arrive together): at most one gets the page, and only on a claim made before the stop",
          isConfirmed(stop2) && racePages.length <= 1 && raceClaims.length === racePages.length && lateClaims.length === 0 && others(race).length === 0 ? "PASS" : "FAIL",
          `${racePages.length ? `1 customer got the page; their claim was made ${stopAt2 - raceClaims[0]?.createdAtMs} ms before the stop by the ledger's own clock (already under way, so honoured)` : "none got a page (the stop was stored first)"}; refused: ${race.filter(gone).length}${others(race).length ? `; other answers: ${tally(others(race))}` : ""}; the Worker's reasons for the refusals: ${tally(raceWhy) || "none logged"}; answered by ${places(race)}`,
        );
        const resumed2 = await pilotStop({ resume: true });
        need(resumed2.status === 200 && resumed2.json?.central?.stopped === false, `the second lift: HTTP ${resumed2.status}`);
        // The later parts need the pilot live at every location again.
        await settleAll("the second lift", liveEverywhere);
      });

      // P7. Premium dates: no pilot fare when a surcharge above 0% applies.
      await section("Premium dates", async () => {
        const rules = (pricing.json?.settings?.specialDateFares ?? []).filter((r) => r.enabled && Number(r.rate) > 0 && r.direction === "all");
        const inRange = (d) => rules.some((r) => { const k = r.annual ? d.slice(5) : d; const s0 = r.annual ? r.start.slice(5, 10) : r.start.slice(0, 10); const e0 = r.annual ? r.end.slice(5, 10) : r.end.slice(0, 10); return s0 <= e0 ? k >= s0 && k <= e0 : k >= s0 || k <= e0; });
        const day = Array.from({ length: 170 }, (_, i) => isoDate(3 + i)).find(inRange);
        if (!day) return record("Premium dates", "INFO", "staging has no all-journeys surcharge date in the next 170 days to test against");
        await addJob(day, "07:00");
        const f = await askOffer(pilotQuoteBody(day, "11:10"));
        // Colin, 18 Dec 20:47 UK (#1244): Smart Journey fares apply in every surcharge period, worked out from the
        // normal fare with the surcharge included; every floor still applies.
        record(`Premium date (${day}): a pilot fare is offered, worked out from the surcharged normal fare`, f.offer && f.offer.priceGbp < f.q.json.amount ? "PASS" : "FAIL", f.offer ? `normal £${f.q.json.amount} (surcharge included) → pilot £${f.offer.priceGbp}` : `reason: ${f.reason}`);
      });

      // P7b. Every surcharge period is eligible, the Christmas period included (Colin, 18 Dec 20:47 UK; #1244).
      await section("Ordinary surcharges vs Christmas", async () => {
        const sur = (f) => Number(f.q.json?.nightWeekendSurchargeGbp ?? 0);
        const st = pricing.json?.settings ?? {};
        record("Staging surcharge settings (for reading the next results; live differs: 14% night 22:00–18:00, so every weekday daytime fare carries it)", "INFO", JSON.stringify({ night: st.night, evening: st.evening, weekend: st.weekend, christmas: st.christmas }));
        record("Ordinary surcharge, weekday: the pilot quote above got a pilot fare" + (sur(P2) > 0 ? " while carrying the ordinary surcharge" : " (staging applies no weekday daytime surcharge)"), P2.offer ? "PASS" : "FAIL", `normal £${P2.q.json.amount} incl. surcharge £${sur(P2)} (premiumApplied: ${P2.q.json?.premiumApplied}) → pilot £${P2.offer?.priceGbp ?? "none"}`);
        const isSat = (d) => new Date(`${d}T12:00:00Z`).getUTCDay() === 6;
        const notSeason = (d) => { const md = d.slice(5); return !(md >= "12-14" || md <= "01-03"); };
        // Clean Saturdays first (earlier runs' practice bookings sit on the first few Saturdays of the year).
        const cleanSats = free.filter((d) => isSat(d) && notSeason(d) && !D.includes(d) && d !== AREA_DAY);
        const satDays = [...cleanSats, ...Array.from({ length: 170 }, (_, i) => isoDate(14 + i)).filter((d) => isSat(d) && notSeason(d) && !cleanSats.includes(d))].slice(0, 6);
        let sat = null;
        const tried = [];
        for (const d of satDays) {
          const id = await addJob(d, "07:00");
          const f = await askOffer(pilotQuoteBody(d, "11:10"));
          tried.push(`${d}: ${f.reason}`);
          if (f.offer) { sat = { d, f }; break; }
          await removeJob(id);
        }
        if (sat) satFit = sat;
        record("Ordinary surcharge, Saturday: a weekend quote with the 14% surcharge gets a pilot fare", sat && sur(sat.f) > 0 ? "PASS" : "FAIL", sat ? `${sat.d}: normal £${sat.f.q.json.amount} incl. surcharge £${sur(sat.f)} → pilot £${sat.f.offer.priceGbp}` : tried.join("; "));
        const xmas = pricing.json?.settings?.christmas;
        const inX = (d) => xmas?.enabled && Number(xmas.surchargeRate) > 0 && (() => { const md = d.slice(5); const a = xmas.startMonthDay, b = xmas.endMonthDay; return a <= b ? md >= a && md <= b : md >= a || md <= b; })();
        const xDay = Array.from({ length: 30 }, (_, i) => isoDate(2 + i)).find((d) => inX(d) && !/-(12-3[01]|01-01)$/.test(d));
        if (!xDay) return record("Christmas period", "INFO", `staging Christmas setting: ${JSON.stringify(xmas)} — no date in range`);
        await addJob(xDay, "07:00");
        const fx = await askOffer(pilotQuoteBody(xDay, "11:10"));
        record(`Christmas surcharge period (${xDay}, staging setting ${Math.round(Number(xmas.surchargeRate) * 100)}% ${xmas.startMonthDay}–${xmas.endMonthDay}): a pilot fare is offered, worked out from the surcharged normal fare`, fx.offer && sur(fx) > 0 && fx.offer.priceGbp < fx.q.json.amount ? "PASS" : "FAIL", fx.offer ? `normal £${fx.q.json.amount} incl. surcharge £${sur(fx)} → pilot £${fx.offer.priceGbp}` : `normal £${fx.q.json.amount} incl. surcharge £${sur(fx)}; reason: ${fx.reason}`);
      });

      // P7d. Booking amendments that cost more: the new time is held 45 minutes and the top-up payment page
      // expires after 30 (Stripe's own expiry is read back from the Stripe sandbox afterwards, see #1208).
      await section("Amendment top-up page", async () => {
        // Its own clean day: D[7] is also a candidate for the emergency-stop bookings, which then hold the afternoon.
        // A day with nothing held on it at this moment (another part of the run may have used the old pick).
        let dayTU = null;
        for (const x of [...free].reverse().filter((x) => !D.includes(x) && x !== AREA_DAY && new Date(`${x}T12:00:00Z`).getUTCDay() !== 6)) {
          if ((await claimsOn(x)).every((r) => r.stage === "released" || r.stage === "invalidated")) { dayTU = x; break; }
        }
        dayTU = dayTU ?? D[7];
        const TU = await openPage(dayTU, "16:00", "TU");
        const payTU = TU.ok ? await payPage(TU.checkoutId, "tu") : { ok: false, error: describe(TU) };
        need(payTU.ok, `booking: ${payTU.error}`);
        const r = await api("POST", "/paid-bookings/amend-schedule", { body: { paymentReference: payTU.paymentReference, customerEmail: TU.email, dropoffLabel: "Dublin Airport, Co. Dublin, Ireland" } });
        await sleep(3000);
        const hold = (await claimsOn(dayTU)).find((x) => x.stage === "held" && String(x.idempotencyKey ?? "").startsWith(`paid:${payTU.paymentReference}:`));
        const holdMin = hold?.expiresAtMs ? Math.round((hold.expiresAtMs - hold.createdAtMs) / 60_000) : null;
        const payableMin = hold?.payableUntilMs ? Math.round((hold.payableUntilMs - hold.createdAtMs) / 60_000) : null;
        const pageId = String(r.json?.checkoutId ?? "");
        record(
          "Amendment costing more: the new time is held 45 minutes before payment and the top-up page is payable for 30 (Stripe expiry checked separately)",
          r.status === 402 && r.json?.reason === "additional_payment_required" && /^cs_test_/.test(pageId) && holdMin !== null && Math.abs(holdMin - 45) <= 1 && (payableMin === null || Math.abs(payableMin - 30) <= 1) ? "PASS" : "FAIL",
          `amend HTTP ${r.status} ${r.json?.reason ?? ""}; hold ${holdMin ?? "?"} min; payable ${payableMin ?? "?"} min; top-up page …${pageId.slice(-10)} created ${new Date().toISOString()}`,
        );
      });

      // P7e. The whole customer experience on mobile, Chrome (Android) and Safari's engine (WebKit, iPhone),
      // on a slow connection; then an ordinary booking on WebKit with the pilot on (unchanged).
      await section("Mobile customer journeys", async () => {
        const used = [];
        const fitDay = async () => {
          for (const d of [...D.slice(8), ...free.filter((x) => !D.includes(x) && x !== AREA_DAY).slice(0, 15)]) {
            if (used.includes(d)) continue;
            const id = await addJob(d, "07:00");
            const f = await askOffer(pilotQuoteBody(d, "11:10"));
            if (f.offer) return { d, f };
            await removeJob(id);
          }
          return null;
        };
        const wk = await pw.webkit.launch();
        try {
          const runs = [["Chrome on Android (Pixel 7)", browser, pw.devices["Pixel 7"]], ["Safari's engine (WebKit, iPhone 13)", wk, pw.devices["iPhone 13"]]];
          for (const [label, br, dev] of runs) {
           let fit;
           let j;
           let why = [];
           const retryNotes = [];
           for (let attempt = 0; attempt < 2; attempt++) {
            fit = await fitDay();
            need(fit, `${label}: no test day with a fit`);
            used.push(fit.d);
            const isWebKit = br !== browser;
            const from = tail ? tail.text.length : 0;
            j = await websiteJourney({ day: fit.d, time: "11:10", name: `Pilot Test M${used.length}`, email: nextEmail(), tag: `m${used.length}`, br, device: dev, slowMs: 600, from: ["Dublin Airport", /Dublin Airport/i], to: ["Belfast City Hall", /City Hall/i], pilot: true, stopAtCardPage: isWebKit });
            if (j.ok && j.cardPageOnly) {
              // Stripe's card fields can't be reached by the test harness inside WebKit: the same payment page is
              // completed with Stripe's test card from Chrome (the booking, price and page are the WebKit customer's).
              const paid = await payPage(j.checkoutId, `m${used.length}-pay`);
              j = { ...j, ok: paid.ok, paymentReference: paid.paymentReference, error: paid.error, label: `${j.label} (card typed from Chrome)` };
            }
            await sleep(3000);
            why = refusalReasons(tail, from);
            // As on the website: when the driver's diary changed between the fare and Pay, the customer is sent
            // back to the normal quote; the next search offers a fresh fare. Asked again once, and said so.
            if (j.ok || !why.length || !why.every((w) => /diary changed/i.test(w))) break;
            retryNotes.push(`first try refused because the diary changed under the fare (the Worker's reason: ${tally(why)}); asked again on a new day`);
           }
            const entry = j.ok ? (await claimsOn(fit.d)).find((x) => x.paymentReference === j.paymentReference && x.stage === "confirmed") : null;
            record(
              `Mobile, ${label}, slow connection (+600 ms per request): the Smart Journey fare is on the quote screen before Book (normal fare crossed out, saving shown); chosen there, shown as chosen at payment, paid with the test card, confirmed and reserved`,
              j.ok && j.quotePanels === 1 && j.offerCards === 1 && entry && j.shown.offer && j.quotePanelText.includes(`£${Number(j.shown.offer).toFixed(2).replace(/\.00$/, "")}`) && /instead of £[\d.]+[\s\S]*You save £/.test(j.quotePanelText) && j.chosenLabel.includes(`£${j.shown.offer} `) && round2(Number(j.amount)) === round2(j.shown.offer + (j.extras ?? 0)) && j.shown.offer <= j.shown.normal * 0.83 && Math.abs(j.shown.offer - fit.f.offer.priceGbp) <= 2 ? "PASS" : "FAIL",
              (retryNotes.length ? `${retryNotes.join("; ")}. ` : "") + (j.ok ? "" : why.length ? `the Worker's reasons: ${tally(why)}; ` : "") + (j.ok ? `quote-screen panel on screen ${j.offerShownMs} ms after the price ("${j.quotePanelText.slice(0, 160)}"); pay button "${j.chosenLabel}" ; this customer's own page: normal £${j.shown.normal}, fare £${j.shown.offer}, charged £${j.amount} (a separate quote just before: £${fit.f.q.json.amount} → £${fit.f.offer.priceGbp}); ledger ${span(entry)}` : j.error),
            );
          }
          // The first test day: an ordinary booking there was already accepted straight to payment in this run.
          const normalDay = D[0];
          const q = await api("POST", "/quote/calculate", { body: quoteBody(normalDay, "16:30") });
          let n = await websiteJourney({ day: normalDay, time: "16:30", name: "Pilot Test N", email: nextEmail(), tag: "n", br: wk, device: pw.devices["iPhone 13"], slowMs: 600, stopAtCardPage: true });
          if (n.ok && n.cardPageOnly) {
            const paid = await payPage(n.checkoutId, "n-pay");
            n = { ...n, ok: paid.ok, paymentReference: paid.paymentReference, error: paid.error, label: `${n.label} (card typed from Chrome)` };
          }
          const nEntry = n.ok ? (await claimsOn(normalDay)).find((x) => x.paymentReference === n.paymentReference && x.stage === "confirmed") : null;
          record(
            "Ordinary booking on Safari's engine with the pilot ON (Lisburn → Newry, slow connection): no pilot card, normal price, checkout and confirmation unchanged, time reserved",
            n.ok && n.offerCards === 0 && n.quotePanels === 0 && nEntry ? "PASS" : "FAIL",
            n.ok ? `pay button "${n.label}" (quote £${q.json?.amount}); Smart Journey panels on the quote screen: ${n.quotePanels}; cards at payment: ${n.offerCards}; ledger ${span(nEntry)}` : n.error,
          );
        } finally {
          await wk.close().catch(() => undefined);
        }
      });

      // P7c. Response times (Colin, 17 Dec 10:01): ordinary quotes never delayed; offers quick or absent.
      await section("Response times", async () => {
        const quoteTimes = async (n) => { const out = []; for (let i = 0; i < n; i++) { const t = Date.now(); const q = await api("POST", "/quote/calculate", { body: quoteBody(D[6], "14:00") }); need(q.status === 200, `quote HTTP ${q.status}`); out.push(Date.now() - t); } return out; };
        await pilotSet({ enabled: false });
        const offQ = await quoteTimes(5);
        const offOffer = await askOffer(pilotQuoteBody(D[1], "11:10"));
        await pilotSet({ enabled: true });
        const onQ = await quoteTimes(5);
        const notEl = await askOffer(quoteBody(D[6], "14:00"));
        // A day that has a fit (found above), so the eligible timings include a real offer.
        const dayE = satFit?.d ?? free.filter((x) => !D.includes(x) && x !== AREA_DAY).slice(-1)[0] ?? isoDate(160);
        if (!satFit) await addJob(dayE, "07:00");
        const e1 = await askOffer(pilotQuoteBody(dayE, "11:10"));
        const e2 = await askOffer(pilotQuoteBody(dayE, "11:10"));
        if (!e1.offer) record("Diagnosis: why no offer on the timing day", "INFO", `${e1.reason}; ${await why(dayE)}`);
        const fmtT = (x) => `${x.offerMs} ms (${x.offer ? `offer £${x.offer.priceGbp}` : `no offer: ${x.reason}`}; server ${x.timing?.totalMs ?? "?"} ms${x.timing?.routes ? `, routes ${JSON.stringify(x.timing.routes)}` : ""})`;
        record("Ordinary instant quotes take the same time with the pilot off and on (the quote never waits for Smart Journey)", Math.abs(median(onQ) - median(offQ)) < 400 ? "PASS" : "FAIL", `median off ${median(offQ)} ms ${JSON.stringify(offQ)}; on ${median(onQ)} ms ${JSON.stringify(onQ)}`);
        record("Offer lookup times stay well under the 8-second limit", [offOffer, notEl, e1, e2].every((x) => x.offerMs < 5000) ? "PASS" : "FAIL", `pilot off: ${fmtT(offOffer)} | not eligible: ${fmtT(notEl)} | eligible (${dayE}), first: ${fmtT(e1)} | eligible, again: ${fmtT(e2)} | first eligible of the run (cold): ${P2.offerMs} ms, server ${P2.timing?.totalMs ?? "?"} ms`);
      });

      // P8. Report.
      // The paid owner quotation, checked again near the end of the run (after its original temporary hold would
      // have lapsed, where the run is long enough): both journeys still confirmed.
      await section("Owner-issued quotation later", async () => {
        if (!ownerQuotePaid) return;
        const waitMs = ownerQuotePaid.holdEndedBy - Date.now() + 60_000;
        if (waitMs > 0 && waitMs < 50 * 60_000) await sleep(waitMs); // Colin asked for this to be shown (18 Dec 13:45)
        const still = (await claimsOn(ownerQuotePaid.day)).filter((r) => r.stage === "confirmed" && ownerQuotePaid.held.some((h) => h.startMs === r.startMs && h.endMs === r.endMs));
        const past = Date.now() > ownerQuotePaid.holdEndedBy;
        record(
          "Owner-issued quotation: both journeys are still confirmed after the original temporary hold's end",
          still.length === 2 && past ? "PASS" : "FAIL",
          `${Math.round((Date.now() - ownerQuotePaid.paidAtMs) / 60_000)} min after payment; the checkout hold would have ended ${past ? "before now" : "AFTER now (not yet shown)"}; confirmed: ${still.length} of 2`,
        );
      });

      // #1299 (21 Dec 2026): Smart Journey across the owner's whole service area, local airport runs included.
      await section("Whole service area", async () => {
        const day = AREA_DAY;
        need(day, "no spare day for the whole-area steps");
        const already = (await claimsOn(day)).filter((r) => !["released", "invalidated"].includes(r.stage));
        need(!already.length && (await diaryEmpty(day)), `the whole-area day is not empty: ${already.map((r) => `${r.stage} ${span(r)}`).join(", ") || "something in the diary"}`);
        const set = await pilotSet({ enabled: true, area: "service" });
        need(set.status === 200 && set.json?.settings?.area === "service", `area: HTTP ${set.status} ${JSON.stringify(set.json?.settings ?? {}).slice(0, 120)}`);
        await sleep(65_000); // an ordinary setting: up to a minute to reach every location
        // Two empty drives, one after the other. First Glengormley → the airport: going by City Hall adds about 13 miles, more than
        // the owner's 12-mile limit, so the fare must be refused (run 50926458349 wrongly expected one here). Then a drive that suits.
        const localBody = { ...quoteBody(day, "13:40"), pickupAddress: CH.label, pickupLat: CH.lat, pickupLng: CH.lng, pickupPlaceId: CH.placeId, dropoffAddress: AIRPORT.label, dropoffLat: AIRPORT.lat, dropoffLng: AIRPORT.lng, dropoffPlaceId: AIRPORT.placeId, airportCode: "BFS" };
        const emptyDrive = async (label, from) => {
          const j = await api("POST", "/owner/smart-journey/journeys", { owner: true, body: { kind: "planned_empty", label, date: day, time: "13:30", from: at(from), to: at(AIRPORT) } });
          need(j.status === 201 && j.json?.journey?.id, `local empty drive: HTTP ${j.status}`);
          jobs.push(j.json.journey.id);
          await sleep(3000);
          return j.json.journey.id;
        };
        const farDrive = await emptyDrive("Rehearsal airport run from Glengormley", GLEN);
        let far = await askOffer(localBody);
        for (let i = 0; i < 3 && !far.offer && /diary|unverified/.test(String(far.reason)); i++) {
          await sleep(5000);
          far = await askOffer(localBody);
        }
        record("Whole service area: a local journey that would take the owner too far out of the way gets the normal quote only", !far.offer && far.reason === "no_fit" ? "PASS" : "FAIL", `offer: ${far.offer ? "yes" : "no"}; reason: ${far.reason}`);
        await removeJob(farDrive);
        await emptyDrive("Rehearsal airport run from Belfast", CH);
        let local = await askOffer(localBody);
        for (let i = 0; i < 3 && !local.offer && /diary|unverified/.test(String(local.reason)); i++) {
          await sleep(5000);
          local = await askOffer(localBody);
        }
        record(
          "Whole service area: a local Belfast City Hall → Belfast International journey on the owner's empty drive gets a Smart Journey fare (no Belfast–Dublin pilot needed)",
          local.offer && local.offer.priceGbp < local.q.json.amount ? "PASS" : "FAIL",
          local.offer ? `normal £${local.q.json.amount} → £${local.offer.priceGbp}; pickup ${local.offer.pickupTime ?? "as asked"}` : `reason: ${local.reason}`,
        );
        if (local.offer) {
          const page = await openPage(day, "13:40", "AREA-1", { quote: local.q, offerToken: local.offer.token, offerPrice: local.offer.priceGbp, places: { pickupPlaceId: CH.placeId, dropoffPlaceId: AIRPORT.placeId }, labels: { pickupLabel: CH.label, dropoffLabel: AIRPORT.label, airportCode: "BFS", isFromAirport: false }, at: [CH, AIRPORT] });
          const paid = page.ok ? await payPage(page.checkoutId, "area-1") : { ok: false };
          const entry = paid.ok ? (await claimsOn(day)).find((r) => r.paymentReference === paid.paymentReference && r.stage === "confirmed") : null;
          record("Whole service area: the local fare is paid with Stripe's test card at the fare and confirmed; its driver time is reserved", page.ok && paid.ok && entry ? "PASS" : "FAIL", `page: ${describe(page)}; paid: ${paid.ok}; ledger: ${span(entry)}`);
          if (existsSync("shared/smart-journey-onward.ts")) {
          // Onward fares: off to begin with; on, the next journey starts where that paid job ends.
          const onwardSet = (body) => api("POST", "/owner/smart-journey/pricing", { owner: true, body: { onward: body } });
          const onwardAt = (time) => ({ ...airportBody(day, time), dropoffAddress: NEWRY.label, dropoffLat: NEWRY.lat, dropoffLng: NEWRY.lng, dropoffPlaceId: NEWRY.placeId });
          // The 15-minute same-airport gap (owner, 23 Dec 2026): from the paid job's latest drop-off, kept in its reservation.
          const dropMs = entry?.handover?.to === "BFS" ? entry.handover.endsByMs : null;
          const hm = (ms) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit" }).format(new Date(ms));
          record("Same-airport gap: the paid job's drop-off at the airport is recorded with its reservation", dropMs ? "PASS" : "FAIL", JSON.stringify(entry?.handover ?? null));
          let onwardTime = dropMs ? hm(Math.ceil(dropMs / 60_000) * 60_000 + 15 * 60_000) : "15:45";
          let onwardBody = onwardAt(onwardTime);
          const offNow = await askOffer(onwardBody);
          const on = await onwardSet({ enabled: true, discountPercent: 10 });
          await sleep(65_000);
          let next = await askOffer(onwardBody);
          for (let i = 0; i < 3 && !next.offer && /diary|unverified/.test(String(next.reason)); i++) { await sleep(10_000); next = await askOffer(onwardBody); }
          if (!next.offer) {
            // Why each time is or isn't on offer, by the customer's own availability check and the owner's preview.
            const seen = [];
            for (const t of ["15:15", "15:45", "16:15", "16:45", "17:00"]) {
              const o = t === onwardTime ? next : await askOffer(onwardAt(t));
              const av = await api("POST", "/quote/availability", { body: { pickupLabel: AIRPORT.label, dropoffLabel: NEWRY.label, tripDate: day, tripTime: t, returnJourney: false, vehicle: T.booking.vehicle, airportCode: "BFS", isFromAirport: true, routeDurationMinutes: 75, pickupLat: AIRPORT.lat, pickupLng: AIRPORT.lng, dropoffLat: NEWRY.lat, dropoffLng: NEWRY.lng } });
              const pv = await api("POST", "/owner/smart-journey/pricing/preview", { owner: true, body: { enquiry: { from: { label: AIRPORT.label, lat: AIRPORT.lat, lng: AIRPORT.lng }, to: { label: NEWRY.label, lat: NEWRY.lat, lng: NEWRY.lng }, date: day, time: t }, normalFareGbp: o.q.json.amount } });
              seen.push(`${t}: ${o.offer ? `£${o.offer.priceGbp}` : o.reason}; availability ${JSON.stringify({ b: av.json?.blocked, r: av.json?.requestOnly, c: av.json?.code ?? av.json?.reason, a: (av.json?.alternativeTimes ?? []).map((x) => x.tripTime).slice(0, 4) })}; preview ${pv.json?.onward?.offer?.priceGbp ?? pv.json?.onward?.reason ?? `HTTP ${pv.status}`}`);
              if (o.offer?.onward && !next.offer) { next = o; onwardTime = t; }
            }
            const led = (await claimsOn(day)).filter((x) => !["released", "invalidated"].includes(x.stage)).map((x) => `${x.stage} ${span(x)}`);
            record("Diagnosis: onward fare, time by time", "INFO", `${seen.join(" || ")} || ledger: ${led.join(", ")}; labels ${AIRPORT.label} / ${NEWRY.label}`);
          }
          if (dropMs) {
            const tooSoon = hm(Math.floor(dropMs / 60_000) * 60_000 + 14 * 60_000);
            const early = await askOffer(onwardAt(tooSoon));
            record(`Same-airport gap: an onward fare for a landing 15 minutes after the drop-off (${onwardTime}), none at 14 (${tooSoon})`, next.offer?.onward === true && !early.offer ? "PASS" : "FAIL", `at 15: ${next.offer ? `£${next.offer.priceGbp}` : next.reason}; at 14: ${early.offer ? "offered" : early.reason}`);
          }
          record("Onward fares: off, the next journey gets the normal quote; on, it gets a discounted onward fare", !offNow.offer && on.status === 200 && next.offer?.onward === true && next.offer.priceGbp < next.q.json.amount ? "PASS" : "FAIL", `off: ${offNow.reason}; on HTTP ${on.status}: ${next.offer ? `£${next.q.json.amount} → £${next.offer.priceGbp}` : next.reason}; lookup ${next.offerMs} ms`);
          if (next.offer) {
            const who = (label) => ({ quote: next.q, offerToken: next.offer.token, offerPrice: next.offer.priceGbp, places: { pickupPlaceId: AIRPORT.placeId, dropoffPlaceId: NEWRY.placeId }, labels: { pickupLabel: AIRPORT.label, dropoffLabel: NEWRY.label, isFromAirport: true, airportCode: "BFS", flightNumber: "TS1234" }, at: [AIRPORT, NEWRY] });
            const op = await openPage(day, onwardTime, "ONW-1", who());
            const rival2 = await openPage(day, onwardTime, "ONW-2", who());
            const opaid = op.ok ? await payPage(op.checkoutId, "onward-1") : { ok: false };
            await sleep(3000);
            const oe = opaid.ok ? (await claimsOn(day)).find((r) => r.paymentReference === opaid.paymentReference && r.stage === "confirmed") : null;
            record("Onward fares: paid once with Stripe's test card at the onward fare, its time reserved; a second customer is refused", op.ok && op.amount < next.q.json.amount + EXTRAS && noPage(rival2) && oe ? "PASS" : "FAIL", `page: ${describe(op)}; second: ${describe(rival2)}; paid: ${opaid.ok}; ledger: ${span(oe)}`);
          }
          const offAgain = await onwardSet({ enabled: false });
          record("Onward fares: switched off again", offAgain.status === 200 && offAgain.json?.onward?.enabled === false ? "PASS" : "FAIL", `HTTP ${offAgain.status}`);
          } else record("Onward fares (#1304)", "INFO", "not in the code under test, so not run");
          const rival = await openPage(day, "13:50", "AREA-rival", { quote: null });
          record("Whole service area: an ordinary booking cannot take that local fare's reserved time", entry ? (noPage(rival) ? "PASS" : "FAIL") : "INFO", describe(rival));
        }
        const narrowed = await pilotSet({ area: "belfast_dublin" });
        need(narrowed.status === 200, `narrow: HTTP ${narrowed.status}`);
        await sleep(65_000);
        const after = await askOffer(localBody);
        record("Belfast–Dublin only again: the same local journey gets the normal quote", !after.offer && /^outside_area/.test(String(after.reason)) ? "PASS" : "FAIL", `reason: ${after.reason}`);
      });

      await section("Report", async () => {
        const before = displayedBefore;
        const r = await fullReport();
        const rep = r.json?.report;
        // The two mobile journeys showed the pilot card on screen: both must be counted as displayed; offers fetched
        // only through the API (never shown) must not be.
        record("Pilot report: offers displayed to customers come only from the customer's screen", rep && rep.offersDisplayed - before === 2 ? "PASS" : "FAIL", rep ? `displayed this run ${rep.offersDisplayed - before} (expected 2: the two mobile journeys); generated ${rep.offersGenerated}` : `HTTP ${r.status}`);
        record("Pilot report: offers made, bookings, extra revenue, extra miles and empty miles carrying a passenger", r.status === 200 && rep && rep.offersGenerated >= 5 && rep.acceptedBookings >= 2 && rep.additionalRevenueGbp > 0 ? "PASS" : "FAIL", rep ? `offers ${rep.offersGenerated}, booked ${rep.acceptedBookings}, revenue £${rep.additionalRevenueGbp}, extra miles ${rep.extraMiles}, empty miles used ${rep.emptyMilesSaved}, contribution £${rep.estimatedContributionGbp}` : `HTTP ${r.status}`);
      });

      await section("Payment window: ended", async () => {
        need(windowPage && Number.isFinite(windowPage.untilMs), "no page was left open");
        const wait = windowPage.untilMs + 20_000 - Date.now();
        if (wait > 0) await sleep(Math.min(wait, 20 * 60_000));
        let s2 = await sessionOf(windowPage.id);
        let entry = null;
        for (let i = 0; i < 12; i++) {
          s2 = await sessionOf(windowPage.id);
          entry = (await claimsOn(windowPage.day)).find((r) => r.checkoutId === windowPage.id) ?? null;
          if (s2.json?.status === "expired" && (!entry || entry.stage === "released")) break;
          await sleep(15_000);
        }
        const late = ((Date.now() - windowPage.untilMs) / 60_000).toFixed(1);
        const again = await openPage(windowPage.day, "21:45", "WIN-2", { fresh: true });
        record("Payment window: once it ends unpaid the page can no longer be paid, its time is let go, and another customer can book it", s2.json?.status === "expired" && !s2.json?.clientSecret && (!entry || entry.stage === "released") && again.ok ? "PASS" : "FAIL", `session HTTP ${s2.status} ${s2.json?.status}; hold ${entry?.stage ?? "gone"} (${late} min after the end when checked); next customer: ${describe(again)}`);
      });

      // P9. Normal prices identical with the pilot on.
      const pilotOnNormal = await priceTable();
      record("Normal instant quotes are identical with the pilot on and off", JSON.stringify(pilotOnNormal) === JSON.stringify(enforcedNormal) ? "PASS" : "FAIL", `off ${JSON.stringify(enforcedNormal)} vs on ${JSON.stringify(pilotOnNormal)}`);
    } finally {
      // Staging clean-up: pilot off, offers off, rehearsal jobs removed (the workflow then redeploys watch-only).
      await pilotStop({ resume: true }).catch(() => undefined);
      await pilotSet({ enabled: false }).catch(() => undefined);
      await api("POST", "/owner/smart-journey/pricing", { owner: true, body: { onward: { enabled: false } } }).catch(() => undefined);
      await api("POST", "/owner/smart-journey/offers", { owner: true, body: { enabled: false } }).catch(() => undefined);
      for (const id of jobs) await removeJob(id).catch(() => undefined);
      // Owner-approval requests this run's fictional customers created (e.g. the shared-protection check).
      const mine = ((await api("GET", "/owner/short-notice", { owner: true }).catch(() => ({ json: null }))).json?.bookings ?? []).filter((r) => /^Pilot Test\b/.test(String(r?.booking?.customerName ?? "")));
      for (const r of mine) await api("POST", "/owner/short-notice/remove-from-dashboard", { owner: true, body: { reference: r.reference } }).catch(() => undefined);
      // #1286: the owner's repair (the same one the hourly pass runs) clears cancelled bookings still holding time; a dry
      // run first, then applied (staging only, fictional bookings), then the ledger checked again.
      if (stuckCancelledCheck) {
        const dry = await api("POST", "/owner/reservations/repair-cancelled", { owner: true, body: {} });
        const applied = await api("POST", "/owner/reservations/repair-cancelled", { owner: true, body: { dryRun: false } });
        record("Owner repair of cancelled bookings still holding time (#1286): dry run, then applied", dry.status === 200 && applied.status === 200 && dry.json?.dryRun === true && applied.json?.dryRun === false ? "PASS" : "FAIL",
          `dry run HTTP ${dry.status}: found ${JSON.stringify(dry.json?.cancelledStillHeld ?? dry.json?.error)}, released ${dry.json?.released}; applied HTTP ${applied.status}: released ${applied.json?.released}`);
        await stuckCancelledCheck("Cancelled bookings let go of their time: end of run, after the repair", true);
      }
      record("Staging clean-up: pilot off, offers off, rehearsal jobs removed", "INFO", `${jobs.length} jobs`);
      const waitsSorted = [...jobWaits].sort((x, y) => x - y);
      record("Practice jobs: how long a newly added job took to show in the diary, and which Cloudflare locations answered", "INFO", `${jobWaits.length} added; median ${waitsSorted[Math.floor(waitsSorted.length / 2)] ?? "?"} ms, longest ${waitsSorted[waitsSorted.length - 1] ?? "?"} ms; not seen within 75 s: ${jobsNeverSeen}; locations (requests): ${[...COLOS].map(([k, v]) => `${k} ${v}`).join(", ")}`);
    }
  } catch (error) {
    record(error instanceof Stop ? "Stopped safely" : "Unexpected error", "FAIL", error instanceof Error ? error.message.slice(0, 600) : String(error));
  } finally {
    stopTail(tail);
    await browser?.close().catch(() => undefined);
    server?.server?.close?.();
    const logs = finishedLogs.join("\n");
    const refusals = (logs.match(/\[reservations\] enforce [^\n"\\]{0,200}/g) ?? []).length;
    record("Test setup: staging address-detail 404s answered with fixed test coordinates in the browser tests", "INFO", String(placeFallbacksUsed));
    record("Test setup: pilot pages asked again as another fictional customer because an earlier run's payment answered first", "INFO", String(typeof guardRetries === "number" ? guardRetries : "n/a"));
    record("Test setup: times the Worker's log feed was opened again", "INFO", String(logRestarts));
    record("Test setup: requests made again as another fictional customer because an earlier run's payment answered first", "INFO", String(customerRetries));
    record("Worker log: enforcement refusals logged", "INFO", String(refusals));
    if (SERVER_ERRORS.length) record("Diagnosis: 5xx answers from the staging Worker", "INFO", `${SERVER_ERRORS.length}: ${SERVER_ERRORS.slice(0, 6).join(" | ")}`);
    const oddOutcomes = [...logs.matchAll(/"outcome":\s*"([a-zA-Z]+)"/g)].map((m) => m[1]).filter((o) => o !== "ok");
    const thrown = [...logs.matchAll(/"exceptions":\s*\[\s*\{[^\]]{0,400}?"message":\s*"([^"]{0,200})"/g)].map((m) => m[1].replace(/\S+@\S+/g, "[email]"));
    record("Diagnosis: Worker log outcomes other than ok, and exceptions", "INFO", `log characters ${logs.length}; outcomes ${JSON.stringify(oddOutcomes.reduce((t, o) => ({ ...t, [o]: (t[o] ?? 0) + 1 }), {}))}; exceptions ${JSON.stringify([...new Set(thrown)].slice(0, 5))}`);
    const summary = `${results.filter((r) => r.outcome === "PASS").length} PASS, ${results.filter((r) => r.outcome === "FAIL").length} FAIL, ${results.filter((r) => r.outcome === "INFO").length} INFO`;
    console.log(`\n${summary}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Belfast–Dublin pilot rehearsal (isolated staging, Stripe test mode)\n\n${summary}\n\n| Result | Check | Detail |\n|---|---|---|\n${results.map((r) => `| ${r.outcome} | ${r.name.replace(/\|/g, "/")} | ${r.detail.replace(/\|/g, "/").slice(0, 600)} |`).join("\n")}\n`);
    }
    process.exitCode = results.some((r) => r.outcome === "FAIL") ? 1 : 0;
    // Never wait on a leftover child process or socket after the report is written (run 3 hung 85 minutes).
    setTimeout(() => process.exit(process.exitCode), 2000).unref?.();
    setTimeout(() => process.exit(process.exitCode), 2000);
  }
}

// Whole-run limit: report and stop well before the workflow's 90-minute limit, so results are never lost.
setTimeout(() => {
  console.log("FAIL       Whole-run time limit (95 minutes) reached — the rehearsal stopped; staging is redeployed on watch-only by the workflow");
  process.exit(1);
}, 95 * 60_000).unref();
main();
