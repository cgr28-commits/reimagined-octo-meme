/**
 * Smart Quote Stage 2 in a real browser: the actual dashboard panels, the actual Worker, made-up data.
 *   BROWSER=webkit|chromium node scripts/check-fare-recommendation-browser.mjs
 * WebKit is Safari's engine, run here with Playwright's iPhone profiles. It is not a real iPhone.
 * Screenshots: $SHOTS (default test-results/fare-recommendation/<browser>).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const engine = process.env.BROWSER === "webkit" ? "webkit" : "chromium";
let playwright;
try {
  playwright = await import(process.env.PLAYWRIGHT_PATH || "playwright");
  playwright = playwright.default ?? playwright;
} catch {
  console.log("SKIP  fare recommendation browser checks: playwright is not installed.");
  process.exit(0);
}
const { devices } = playwright;
const out = process.env.SHOTS || `test-results/fare-recommendation/${engine}`;
mkdirSync(out, { recursive: true });

const PAGE_DIR = "src/app/zz-fare-review";
const API = "http://127.0.0.1:8787";
const APP = "http://127.0.0.1:3107/zz-fare-review/";
const children = [];
function start(command, args, env = {}) {
  const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"], detached: true });
  child.log = "";
  for (const s of [child.stdout, child.stderr]) s.on("data", (d) => { child.log = (child.log + d).slice(-4000); });
  children.push(child);
  return child;
}
function stop() {
  for (const c of children) {
    try { process.kill(-c.pid); } catch { /* already gone */ }
  }
  rmSync(PAGE_DIR, { recursive: true, force: true });
}
async function up(url, child) {
  for (let i = 0; i < 180; i++) {
    if (child.exitCode !== null) throw new Error(`stopped: ${child.log}`);
    if (await fetch(url).then((r) => r.ok).catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`no answer from ${url}: ${child.log}`);
}

let passed = 0;
let browser;
const ok = (name) => { passed += 1; console.log(`ok - [${engine}] ${name}`); };

/** Faults that can only be seen on a rendered page. Runs inside the browser. */
function inspect() {
  const card = document.querySelector("[data-fare-recommendation]");
  const rgba = (c) => {
    const m = /^rgba?\(([^)]+)\)/.exec(c);
    if (m) { const [r, g, b, a = 1] = m[1].split(/[ ,/]+/).filter(Boolean).map(Number); return [r, g, b, a]; }
    const x = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    x.fillStyle = c; x.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = x.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
  };
  const over = (top, under) => top.slice(0, 3).map((v, i) => v * top[3] + under[i] * (1 - top[3]));
  const backdrop = (el) => {
    const chain = [];
    for (let e = el; e; e = e.parentElement) chain.push(rgba(getComputedStyle(e).backgroundColor));
    return chain.reverse().reduce((under, c) => over(c, under), [255, 255, 255]);
  };
  const lum = (c) => { const [r, g, b] = c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const faint = [], small = [], zoom = [];
  for (const el of card.querySelectorAll("*")) {
    if (!el.checkVisibility?.() && !el.offsetParent) continue;
    const text = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
    if (text && !el.closest(":disabled") && el.tagName !== "OPTION") {
      const bg = backdrop(el), st = getComputedStyle(el), fill = st.webkitTextFillColor || st.color;
      const a = lum(over(rgba(fill), bg)), b = lum(bg), ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      if (ratio < 4.5) faint.push(`${ratio.toFixed(2)} "${el.textContent.trim().slice(0, 40)}"`);
    }
    if (/^(INPUT|SELECT)$/.test(el.tagName) && el.type !== "checkbox" && parseFloat(getComputedStyle(el).fontSize) < 16) zoom.push(el.id);
    if (/^(BUTTON|SELECT)$/.test(el.tagName) || (el.tagName === "INPUT" && el.type !== "checkbox") || (el.tagName === "LABEL" && el.querySelector("input[type=checkbox]"))) {
      if (el.getBoundingClientRect().height < 43.5) small.push(`${el.tagName} ${el.textContent.trim().slice(0, 30)}`);
    }
  }
  const box = card.getBoundingClientRect();
  return { wide: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth), outside: box.left < 0 || box.right > innerWidth + 1, faint, small, zoom };
}

try {
  if (existsSync(PAGE_DIR)) throw new Error(`${PAGE_DIR} already exists`);
  mkdirSync(PAGE_DIR, { recursive: true });
  writeFileSync(`${PAGE_DIR}/page.tsx`, readFileSync("scripts/fare-recommendation-review/page.tsx.txt"));
  const server = start("npx", ["tsx", "scripts/fare-recommendation-review/server.ts"]);
  const app = start("npx", ["next", "dev", "-p", "3107", "-H", "127.0.0.1"], { NEXT_PUBLIC_ADDRESSES_API_URL: `${API}/addresses`, NEXT_PUBLIC_BOOKINGS_API_URL: `${API}/bookings`, NEXT_TELEMETRY_DISABLED: "1" });
  await up(`${API}/review/log`, server);
  await up(APP, app);
  console.log("page and server ready");

  browser = await playwright[engine].launch(process.env.CHROME_PATH && engine === "chromium" ? { executablePath: process.env.CHROME_PATH, args: ["--no-sandbox"] } : {});
  const errors = [];
  const open = async (device, tab) => {
    const context = await browser.newContext({ ...device });
    const page = await context.newPage();
    // Nothing outside this machine is contacted, so the live site, analytics and Google never see the review.
    await page.route((u) => !["127.0.0.1", "localhost"].includes(u.hostname) && u.protocol.startsWith("http"), (r) => r.abort());
    page.on("pageerror", (e) => errors.push(String(e).slice(0, 300)));
    // The made-up world's own day (fare-recommendation-world.ts). On today's date its jobs drop into "Past date".
    await page.clock.install({ time: new Date("2026-12-16T12:00:00Z") });
    await page.addInitScript(() => addEventListener("DOMContentLoaded", () => {
      const s = document.createElement("style");
      s.textContent = ".cookie-wall,nextjs-portal{display:none!important}";
      document.head.append(s);
    }));
    await page.goto(`${APP}#${tab}`);
    page.setDefaultTimeout(45_000);
    return { context, page, card: page.locator("[data-fare-recommendation]") };
  };
  const look = async (page, name, at) => {
    const f = await page.evaluate(inspect);
    assert.deepEqual(f, { wide: 0, outside: false, faint: [], small: [], zoom: [] }, `${name} at ${at}`);
    // The colours above are what the page asks for. Safari can draw a control its own way, so compare real pixels too.
    for (const control of await page.locator("[data-fare-recommendation] :is(select, input:not([type=checkbox]))").all()) {
      if (!(await control.isVisible())) continue;
      const asked = await control.evaluate((el) => getComputedStyle(el).backgroundColor);
      const png = (await control.screenshot()).toString("base64");
      const drawn = await page.evaluate(async ({ png: b, asked: want }) => {
        const image = new Image();
        image.src = `data:image/png;base64,${b}`;
        await image.decode();
        const x = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
        x.canvas.width = image.width; x.canvas.height = image.height;
        x.drawImage(image, 0, 0);
        const [r, g, bl] = x.getImageData(Math.round(image.width / 2), Math.round(image.height * 0.12), 1, 1).data;
        const light = (r + g + bl) / 3 > 127;
        const text = (getComputedStyle(document.querySelector("[data-fare-recommendation] h3")).color.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
        return { light, textIsDark: (text[0] + text[1] + text[2]) / 3 < 127, want };
      }, { png, asked });
      assert.equal(drawn.light, drawn.textIsDark, `${name} at ${at}: ${await control.getAttribute("id")} is drawn unreadably (${JSON.stringify(drawn)})`);
    }
  };
  const shot = (card, n, name) => card.nth(n).screenshot({ path: `${out}/${name}.png` });
  const phone = devices["iPhone 15"];

  // 1. The whole owner flow on an iPhone profile.
  {
    const { context, page, card } = await open(phone, "events");
    await page.getByText("Sample Concert").first().click();
    await card.getByText("No fare yet").waitFor();
    await look(page, "missing details", "iPhone 15");
    await shot(card, 0, "1-missing-details");
    await card.locator("select[id$=-vehicle]").selectOption("estate");
    await card.locator("input[id$=-suitcases]").fill("0");
    await card.getByRole("button", { name: "Work out the fare" }).tap();
    const save = card.getByRole("button", { name: "Approve recommended fare" });
    await save.waitFor();
    assert.equal(await save.isDisabled(), true, "nothing can be approved before the checks are ticked");
    for (const words of ["stopped at 23:59", "group or 7-seater", "folding wheelchair"]) assert.ok(await card.getByText(words).isVisible(), words);
    await card.getByText("How it was worked out").tap();
    await look(page, "fare with breakdown", "iPhone 15");
    await shot(card, 0, "2-fare-and-breakdown");
    await card.getByText("How it was worked out").tap();
    for (const box of await card.locator("input[type=checkbox]").all()) if (await box.isVisible()) await box.check();
    assert.equal(await save.isDisabled(), false);
    await card.getByLabel("Your price (£)").fill("595");
    await card.getByRole("button", { name: "Save my price of £595.00" }).tap();
    await card.getByText("£595.00 saved privately. Nothing was sent.").waitFor();
    await look(page, "saved", "iPhone 15");
    await shot(card, 0, "3-saved");
    ok("iPhone flow: missing details, choose, fare, ticks, own price, saved");

    // The customer's details change: the saved price stays but asks for review, and old choices are dropped.
    await fetch(`${API}/review/passengers?n=3`);
    await page.reload();
    const listed = page.getByText("Sample Concert").first();
    if (!(await listed.waitFor({ timeout: 20_000 }).then(() => true, () => false))) {
      console.log(`     [${engine}] after reload: ${page.url()} shows "${(await page.locator("main").innerText().catch((e) => String(e))).slice(0, 200)}"; errors ${JSON.stringify(errors)}`);
      await page.goto("about:blank");
      await page.goto(`${APP}#events`);
    }
    await listed.click();
    await card.locator("[data-saved-price-review]").waitFor();
    assert.ok(await card.getByText("Check your saved price of £595.00").isVisible());
    assert.ok(await card.getByText("choices were cleared").isVisible());
    await look(page, "needs review", "iPhone 15");
    await shot(card, 0, "4-needs-review");
    await fetch(`${API}/review/passengers?n=4`);
    ok("changed details: saved price kept, marked for review, earlier choices cleared");

    // Switched off while the dashboard is open.
    await fetch(`${API}/review/switch?on=0`);
    await page.clock.fastForward(32_000);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await card.waitFor({ state: "detached" });
    await fetch(`${API}/review/switch?on=1`);
    await page.clock.fastForward(32_000);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await card.waitFor();
    await context.close();
    ok("switched off with the dashboard open: the card goes without a reload, and comes back when switched on");
  }

  // 2. Every other queue.
  for (const [tab, openIt, names] of [
    ["golf", (p) => p.getByText("journeys").first().click(), ["5-golf"]],
    ["jobs", null, ["6-website-request-a", "7-website-request-b"]],
    ["quotes", null, ["8-personal-quote"]],
    ["short", (p) => p.getByText("View / Manage").first().click(), ["9-short-notice"]],
  ]) {
    const { context, page, card } = await open(phone, tab);
    if (openIt) { await page.waitForTimeout(1500); await openIt(page); }
    if (tab === "golf") {
      await card.getByText("No fare yet").waitFor();
      await card.locator("select[id$=-vehicle]").selectOption("estate");
      await card.getByRole("button", { name: "Work out the fare" }).tap();
    } else {
      for (let i = 0; i < names.length; i++) { await page.getByRole("button", { name: "Work out recommended fare" }).first().tap(); await card.nth(i).getByText("How it was worked out").waitFor(); }
    }
    await card.first().getByText("How it was worked out").waitFor();
    const wording = card.getByText("Suggested wording for the higher fare");
    if (await wording.count()) {
      await wording.first().tap();
      const ref = await card.filter({ hasText: "Suggested wording for the higher fare" }).first().getAttribute("data-fare-recommendation");
      const own = page.locator(`[data-fare-recommendation="${ref}"]`);
      await own.getByLabel("Your price (£)").fill("500");
      assert.equal(await wording.count(), 0, "the wording goes when he sets his own price");
      await own.getByRole("button", { name: /^Use £/ }).tap();
    }
    if (tab === "jobs") assert.ok(await card.getByText("is listed for").isVisible(), "the City Hall event rate is questioned");
    if (tab === "quotes") assert.ok(await card.getByText("hasn't said which airport access").isVisible());
    if (tab === "short") assert.equal(await card.getByLabel("Your price (£)").count(), 0, "short notice is comparison only");
    await look(page, tab, "iPhone 15");
    for (const [i, name] of names.entries()) await shot(card, i, name);
    await context.close();
    ok(`${tab} panel`);
  }

  // 3. The recommended fare and its explanation carried into the quotation, then the email preview. Never sent.
  for (const [name, device] of [["iPhone 15", phone], ["laptop 1280", { viewport: { width: 1280, height: 800 } }]]) {
    const { context, page, card } = await open(device, "events");
    await page.getByText("Boxing Day Races").first().click();
    await card.getByText("No fare yet").waitFor();
    await card.locator("select[id$=-vehicle]").selectOption("saloon");
    await card.locator("input[id$=-suitcases]").fill("2");
    await card.getByRole("button", { name: "Work out the fare" }).click();
    await card.getByText("How it was worked out").waitFor();
    const form = page.locator("[data-quotation-form]");
    const from = form.locator("[data-from-recommendation]");
    await from.getByText(/^Recommended fare/).first().waitFor();
    const fare = (await from.locator("strong").first().innerText()).trim();
    const message = form.getByLabel("Message to customer (optional, they will see this)");
    await message.fill("Thank you for choosing us.");
    await from.getByRole("button", { name: "Use recommended fare" }).click();
    assert.equal(`£${Number(await form.getByLabel("Quotation price (£)").inputValue()).toFixed(2)}`, fare, "the recommended fare, as shown");
    await from.getByRole("button", { name: "Add suggested explanation to my message" }).click();
    const text = await message.inputValue();
    assert.ok(text.startsWith("Thank you for choosing us.\n\n") && /Boxing Day/.test(text), "his own words first, then the explanation");
    assert.ok(!/%|£/.test(text.slice(27)), "no figures in the explanation");
    await look(page, "quotation form", name);
    await form.screenshot({ path: `${out}/q1-form-${name.replace(/\W+/g, "-").toLowerCase()}.png` });
    await form.getByRole("button", { name: "Preview email" }).click();
    const preview = form.locator("[data-quotation-preview]");
    await preview.locator("iframe").waitFor();
    const email = await preview.locator("iframe").contentFrame().locator("body").innerText();
    assert.ok(email.includes(fare) && /Boxing Day/.test(email) && email.includes("Thank you for choosing us."), "the email has his price and message");
    assert.ok(await preview.getByRole("button", { name: `Send quotation of ${fare}` }).isVisible());
    // Email images come from the live site, which this review never contacts, so they show as missing here.
    // check-smart-quote-quotation.ts checks every image address is one of the site's own published files.
    await look(page, "email preview", name);
    await preview.screenshot({ path: `${out}/q2-preview-${name.replace(/\W+/g, "-").toLowerCase()}.png` });
    // His own price: the preview goes, and the explanation must be confirmed before it can come back.
    await form.getByLabel("Quotation price (£)").fill(String(Number(fare.slice(1)) + 20));
    await preview.waitFor({ state: "detached", timeout: 5_000 }); // changing the price closes the preview
    assert.equal(await form.getByRole("button", { name: "Preview email" }).isDisabled(), true);
    await form.getByText("Tick if it still applies at your price").click();
    assert.equal(await form.getByRole("button", { name: "Preview email" }).isDisabled(), false);
    await form.getByRole("button", { name: "Remove the explanation" }).click();
    assert.equal(await message.inputValue(), "Thank you for choosing us.", "removing it leaves his own words");
    // The preview always shows the latest price and message.
    const own = `£${(Number(fare.slice(1)) + 20).toFixed(2)}`;
    await form.getByRole("button", { name: "Preview email" }).click();
    await preview.locator("iframe").waitFor();
    const latest = await preview.locator("iframe").contentFrame().locator("body").innerText();
    assert.ok(latest.includes(own) && !latest.includes(fare) && !/festive pricing/.test(latest), `the latest price and message, not the earlier ones: ${latest.slice(0, 400)}`);
    assert.ok(await preview.getByRole("button", { name: `Send quotation of ${own}` }).isVisible());
    await message.fill("Thank you for choosing us. See you soon.");
    await preview.waitFor({ state: "detached", timeout: 5_000 }); // any edit closes it again
    if (name === "iPhone 15") await form.screenshot({ path: `${out}/q3-own-price-iphone-15.png` });
    await context.close();
    ok(`${name}: recommended fare and explanation into the quotation, preview, own price; nothing sent`);
  }

  // 3b. After sending (owner's live test, 18 Dec 2026): the card keeps the vehicle and luggage the quotation was sent
  // with, and nothing calls the fare changed. A real change in his prices afterwards is shown, plainly. Sent once,
  // to the review's own made-up record; nothing leaves this machine.
  {
    const name = "iPhone 15";
    const { context, page, card } = await open(phone, "events");
    await page.getByText("Quotation sent test").first().click();
    await card.getByText("No fare yet").waitFor();
    await card.locator("select[id$=-vehicle]").selectOption("saloon");
    await card.locator("input[id$=-suitcases]").fill("2");
    await card.getByRole("button", { name: "Work out the fare" }).click();
    await card.getByText("How it was worked out").waitFor();
    const form = page.locator("[data-quotation-form]");
    const from = form.locator("[data-from-recommendation]");
    await from.getByText(/^Recommended fare/).first().waitFor();
    const fare = (await from.locator("strong").first().innerText()).trim();
    await from.getByRole("button", { name: "Use recommended fare" }).click();
    await from.getByRole("button", { name: "Use suggested explanation" }).click();
    await form.getByRole("button", { name: "Preview email" }).click();
    const preview = form.locator("[data-quotation-preview]");
    await preview.getByRole("button", { name: `Send quotation of ${fare}` }).click();
    await page.getByText(/Quoted/).first().waitFor();
    await page.getByText(`Current quotation v1: ${fare}`).waitFor();
    await card.getByText("How it was worked out").waitFor(); // the card came back with a fare, not "No fare yet"
    assert.equal(await card.locator("select[id$=-vehicle]").inputValue(), "saloon", "the vehicle the quotation was sent with");
    assert.equal(await card.locator("input[id$=-suitcases]").inputValue(), "2", "the suitcases it was sent with");
    assert.equal(await page.getByText("has changed since you used it").count(), 0, "no 'fare has changed' notice after sending");
    assert.equal(await page.locator("[data-sent-fare-moved]").count(), 0, "the fare hasn't moved");
    await look(page, "after sending", name);
    await form.screenshot({ path: `${out}/q4-after-send-iphone-15.png` });
    // He changes his prices (holiday rates off). Re-opened, the card says the fare moved since the quotation was sent.
    await context.close();
    await fetch(`${API}/review/prices-moved?on=1`);
    const again = await open(phone, "events");
    try {
      const { page, card } = again;
      const form = page.locator("[data-quotation-form]");
      await page.getByText("Quotation sent test").first().click();
      await card.getByText("How it was worked out").waitFor();
      const moved = page.locator("[data-sent-fare-moved]");
      await moved.waitFor();
      const note = await moved.innerText();
      assert.ok(note.includes(fare) && /It is now £/.test(note) && /unchanged/.test(note), note);
      assert.equal(await card.locator("select[id$=-vehicle]").inputValue(), "saloon", "still the choices it was sent with");
      assert.equal(await page.getByText("has changed since you used it").count(), 0, "no blocking notice: nothing is being sent");
      await look(page, "fare moved after sending", name);
      await form.screenshot({ path: `${out}/q5-fare-moved-iphone-15.png` });
    } finally {
      await fetch(`${API}/review/prices-moved?on=0`);
      await again.context.close();
    }
    ok(`${name}: after sending, the card keeps the sent choices; a later price change is shown, not blocked`);
  }

  // 4. Sizes.
  for (const [name, device] of [
    ["iPhone SE", devices["iPhone SE"]], ["iPhone 15 landscape", devices["iPhone 15 landscape"]], ["iPhone 15 Pro Max", devices["iPhone 15 Pro Max"]],
    ["iPad Mini", devices["iPad Mini"]], ["laptop 1280", { viewport: { width: 1280, height: 800 } }],
  ]) {
    const { context, page, card } = await open(device, "events");
    await page.getByText("Sample Concert").first().click();
    await card.locator("[data-saved-price-review], h3").first().waitFor();
    await card.getByText(/No fare yet|How it was worked out/).first().waitFor();
    await look(page, "event card", name);
    if (name === "iPhone SE" || name === "laptop 1280") await shot(card, 0, `size-${name.replace(/\W+/g, "-").toLowerCase()}`);
    await context.close();
    ok(`${name}: fits, readable, tappable, no zoom on typing`);
  }

  assert.deepEqual(errors, [], "no page errors");
  const log = (await fetch(`${API}/review/log`).then((r) => r.json())).filter((r) => !r.startsWith("GET "));
  const asked = [...new Set(log)].sort();
  // The email preview is read-only too: it runs the send's checks on a copy and saves nothing. The one send is 3b's,
  // to the review's own stored test record (MATNI-BQ-261216-DDDDDD), exactly once.
  const sends = log.filter((r) => r.startsWith("POST /owner/bespoke-quotes/action"));
  assert.deepEqual(sends, ["POST /owner/bespoke-quotes/action MATNI-BQ-261216-DDDDDD"], "one quotation, to the test record only");
  assert.deepEqual(asked.filter((r) => !/fare-recommendation|^POST \/owner\/bespoke-quotes\/quote-preview$|^POST \/owner\/bespoke-quotes\/action MATNI-BQ-261216-DDDDDD$/.test(r)), [], "nothing else was sent, quoted, charged or changed");
  ok("the only requests that could change anything were the private fare ones and the one test send");
  console.log(`\n${passed} browser checks passed on ${engine}`);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  stop();
}
