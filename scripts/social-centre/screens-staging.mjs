/**
 * Social Media Centre Stage 2 — browser checks and screenshots against the ISOLATED staging Worker
 * (reimagined-octo-meme-social-preview on the staging account; never the live Worker or Facebook).
 *   SOCIAL_SITE=out SOCIAL_WORKER=https://… SOCIAL_OWNER_KEY=… SOCIAL_OUT=shots node scripts/social-centre/screens-staging.mjs
 * Profiles: iPhone 15 Pro in WebKit (Safari's engine), Pixel 7 in Chromium (Chrome on Android), desktop Chromium.
 * Exits non-zero if any check fails.
 */
import { createReadStream, existsSync, mkdirSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";

const { chromium, webkit, devices } = await import(process.env.SOCIAL_PLAYWRIGHT || "playwright");
const WORKER = (process.env.SOCIAL_WORKER || "").replace(/\/+$/, "");
const KEY = process.env.SOCIAL_OWNER_KEY || "";
const OUT = process.env.SOCIAL_OUT || "/tmp/social-shots";
const ROOT = process.env.SOCIAL_SITE || "out";
if (!/^https:\/\/reimagined-octo-meme-social-preview\.[a-z0-9-]+\.workers\.dev$/.test(WORKER)) throw new Error("not the isolated social preview Worker");
if (KEY.length < 24) throw new Error("owner key missing");
mkdirSync(OUT, { recursive: true });

// The built site, served locally (it talks only to the isolated staging Worker).
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".avif": "image/avif", ".woff2": "font/woff2", ".json": "application/json" };
const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = normalize(join(ROOT, decodeURIComponent(url.pathname)));
  const file = [path, join(path, "index.html")].find((f) => f.startsWith(normalize(ROOT)) && existsSync(f) && statSync(f).isFile());
  if (!file) return void res.writeHead(404).end();
  res.writeHead(200, { "Content-Type": TYPES[extname(file)] ?? "application/octet-stream" });
  createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(8799, r));
const BASE = "http://localhost:8799";

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
};
const browsers = { chromium: await chromium.launch({ args: ["--no-sandbox"] }), webkit: await webkit.launch() };
const PROFILES = [
  { N: "iphone-safari", browser: "webkit", device: devices["iPhone 15 Pro"], mobile: true },
  { N: "android-chrome", browser: "chromium", device: devices["Pixel 7"], mobile: true },
  { N: "desktop-chrome", browser: "chromium", device: { viewport: { width: 1440, height: 1000 } }, mobile: false },
];

// The staging Worker only answers its own preview site's origin, so requests from this local copy of the
// site are relayed with that origin (Node side) and the answer is handed back to the page.
const SITE_ORIGIN = process.env.SOCIAL_SITE_ORIGIN || "https://matni-bespoke-preview.pages.dev";
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS" };
async function toWorker(r) {
  const req = r.request();
  if (req.method() === "OPTIONS") return r.fulfill({ status: 204, headers: CORS });
  try {
    const res = await r.fetch({ headers: { ...req.headers(), origin: SITE_ORIGIN }, timeout: 30000 });
    const headers = { ...res.headers(), ...CORS };
    delete headers["access-control-allow-credentials"];
    return r.fulfill({ status: res.status(), headers, body: await res.body() });
  } catch {
    return r.abort();
  }
}

async function open(profile) {
  const mobile = profile.mobile;
  const { defaultBrowserType, ...device } = profile.device;
  void defaultBrowserType;
  const context = await browsers[profile.browser].newContext(device);
  if (profile.browser === "chromium") await context.grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => undefined);
  const page = await context.newPage();
  const errors = [];
  const outside = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.route("**/*", (r) => {
    const u = r.request().url();
    if (u.startsWith(BASE) || u.startsWith("data:") || u.startsWith("blob:")) return r.continue();
    if (u.startsWith(WORKER)) return toWorker(r);
    outside.push(u);
    return r.abort();
  });
  await page.addInitScript((ui) => {
    localStorage.setItem("matni-owner-key-remembered", ui.key);
    localStorage.setItem("matni-owner-ui", ui.mode);
    localStorage.setItem("matni-cookie-consent", "denied");
  }, { mode: mobile ? "mobile" : "classic", key: KEY });
  await page.goto(`${BASE}/owner/`, { waitUntil: "load" });
  const decline = page.getByRole("button", { name: /decline|reject|only necessary/i }).first();
  await decline.waitFor({ timeout: 4000 }).then(() => decline.click()).catch(() => undefined);
  return { page, errors, outside };
}

async function run(profile) {
  const { N, mobile } = profile;
  const { page, errors, outside } = await open(profile);
  // The public site footer is unchanged and only makes the pictures longer.
  await page.addStyleTag({ content: "footer{display:none!important}" });
  const shot = async (name, full = true) => {
    await page.waitForTimeout(900);
    // A tall window rather than a stitched picture, so the fixed menu bar stays at the bottom.
    const size = page.viewportSize();
    if (full) {
      await page.setViewportSize({ width: size.width, height: Math.ceil(await page.evaluate(() => document.querySelector("[data-social-centre]").getBoundingClientRect().bottom + scrollY)) + (mobile ? 100 : 40) });
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.waitForTimeout(500);
    }
    await page.screenshot({ path: `${OUT}/${N}-${name}.png` });
    await page.setViewportSize(size);
    const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    check(`${N} ${name}: no sideways scrolling`, over <= 1, `${over}px`);
  };
  const nav = (id) => page.click(`[data-social-nav="${id}"]`);

  if (mobile) {
    await page.getByRole("button", { name: "More", exact: true }).last().click();
    await page.locator('[data-owner-more="social-media"]').scrollIntoViewIfNeeded();
    await shot("00-more-menu", false);
    await page.click('[data-owner-more="social-media"]');
  } else {
    await page.getByRole("tab", { name: "More" }).or(page.getByRole("button", { name: "More", exact: true })).first().click();
    await page.getByText("Social Media Centre").first().click();
  }
  await page.waitForSelector('[data-social-centre="overview"]');
  const white = await page.locator("[data-social-centre] h2").first().evaluate((e) => getComputedStyle(e).webkitTextFillColor);
  check(`${N}: overview heading is readable on navy`, white === "rgb(255, 255, 255)", white);
  check(`${N}: overview says automatic publishing is off`, await page.getByText("Automatic publishing is off.").isVisible());
  await shot("01-overview");

  await nav("create");
  await page.click('[data-social="get-fare"]');
  await page.waitForSelector("[data-social-fare-result]");
  const fareText = (await page.textContent("[data-social-fare-result]")).replace(/\n/g, " ");
  const fareGbp = (fareText.match(/£(\d+(?:\.\d\d)?) one way/) || [])[1] || "";
  check(`${N}: live staging fare shown with its conditions`, Boolean(fareGbp) && /Belfast city centre to Dublin Airport.*Standard Saloon, up to 4 passengers/s.test(fareText), `£${fareGbp}`);
  await page.waitForSelector("[data-social-preview]");
  await page.waitForTimeout(900);
  await page.evaluate(() => window.scrollTo(0, 0));
  await shot("02-create-fare");
  await page.fill('[data-social="caption"]', "Free Wi-Fi, only £150!");
  check(`${N}: breaking a rule blocks approval`, await page.locator('[data-social="submit"]').isDisabled());
  await page.locator("[data-social-preview]").scrollIntoViewIfNeeded();
  await shot("03-rules", !mobile);
  await page.click('[data-social="write"]');
  // Same journey already has a post in the sample, so a second one is recognised.
  check(`${N}: an existing similar fare post is noticed`, (await page.getByText(/advertises the same journey/).count()) === 1);
  await page.fill('[data-social="caption"]', `Flying from Dublin? Here’s one journey, priced on our website.\n\nBelfast city centre to Dublin Airport, £${fareGbp} one way.\n\nFares vary by date and time.`);
  await page.click('[data-social="save"]');
  await page.waitForSelector("[data-social-flash]");
  check(`${N}: draft saved`, /Draft saved/.test(await page.textContent("[data-social-flash]")));
  await shot("04-drafts");

  await nav("awaiting");
  await shot("05-awaiting");
  await page.getByRole("button", { name: "Review and decide" }).first().click();
  await page.waitForSelector("[data-social-view]");
  await shot("06-review");
  await page.click('[data-social="approve"]');
  await page.waitForSelector('[data-social-centre="scheduled"]');
  check(`${N}: approving says it isn't published`, /ready for you to schedule on Facebook/i.test(await page.textContent("[data-social-flash]")));
  await shot("07-scheduled");

  await nav("calendar");
  await shot("08-calendar-month");
  const states = await page.locator("[data-social-day]").evaluateAll((els) => els.map((e) => e.getAttribute("aria-label")).join(" | "));
  check(`${N}: calendar tells planned and Facebook posts apart`, /Scheduled on Facebook/.test(states) && /Planned here only/.test(states) && /Approved, not on Facebook/.test(states));
  await page.getByRole("button", { name: "Week", exact: true }).click();
  await shot("09-calendar-week");
  await page.getByRole("button", { name: "Month", exact: true }).click();
  await nav("history");
  await shot("10-history");
  await nav("settings");
  await page.fill('[data-social-setting="monthlyLinkLimit"]', mobile ? "4" : "6");
  await page.getByRole("button", { name: "Save settings" }).click();
  await page.waitForSelector("[data-social-flash]");
  check(`${N}: link limit saved`, (await page.inputValue('[data-social-setting="monthlyLinkLimit"]')) === (mobile ? "4" : "6"));
  await shot("11-settings");

  const small = await page.locator("[data-social-centre] button:visible, [data-social-centre] input:visible").evaluateAll((els) => els.filter((e) => e.getBoundingClientRect().height < 44 && e.type !== "checkbox").map((e) => e.textContent || e.className));
  check(`${N}: touch targets are at least 44px`, small.length === 0, small.join(", "));

  if (mobile) {
    // Re-checking an approved fare against the live staging quote (the price hasn't moved, so it stays approved).
    await nav("scheduled");
    const fareRow = page.locator("[data-social-post]", { hasText: `£${fareGbp}` }).first();
    if (await fareRow.count()) {
      await fareRow.getByRole("button", { name: "Schedule it yourself" }).click();
      await page.waitForSelector("[data-social-view]");
      await shot("12-schedule-yourself");
      await page.getByRole("button", { name: "Check the fare now" }).click();
      await page.waitForSelector("[data-social-flash]");
      const flash = await page.textContent("[data-social-flash]");
      check(`${N}: re-checking an unchanged fare keeps the approval`, !/fare has changed/.test(flash), flash.slice(0, 120));
      await shot("13-fare-rechecked");
    }
  }
  check(`${N}: no page errors`, errors.length === 0, errors.join(" | "));
  const social = outside.filter((u) => /facebook|instagram|fbcdn/.test(u));
  check(`${N}: no request to Facebook or Instagram`, social.length === 0, social.join(", "));
  await page.context().close();
}

for (const profile of PROFILES) {
  try {
    await run(profile);
  } catch (e) {
    check(`${profile.N} run finished`, false, String(e).slice(0, 600));
  }
}
await browsers.chromium.close();
await browsers.webkit.close();
server.close();
console.log(failed ? `\n${failed} browser checks FAILED` : "\nAll browser checks passed");
process.exit(failed ? 1 : 0);
