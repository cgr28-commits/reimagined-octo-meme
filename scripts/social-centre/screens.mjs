/**
 * Social Media Centre Stage 2 — browser checks and screenshots against the isolated harness.
 *   SOCIAL_OUT=/tmp/shots node scripts/social-centre/screens.mjs
 * Exits non-zero if any check fails. Chromium only: this is not a Safari test.
 */
import { mkdirSync } from "node:fs";

const { chromium, devices } = await import(process.env.SOCIAL_PLAYWRIGHT || "playwright");
const BASE = process.env.SOCIAL_URL || "http://localhost:8798";
const OUT = process.env.SOCIAL_OUT || "/tmp/social-shots";
mkdirSync(OUT, { recursive: true });
let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
};
const browser = await chromium.launch({ args: ["--no-sandbox"] });

async function open(mobile) {
  const context = await browser.newContext(mobile ? { ...devices["iPhone 15 Pro"], defaultBrowserType: undefined } : { viewport: { width: 1440, height: 1000 } });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => undefined);
  const page = await context.newPage();
  const errors = [];
  const outside = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.route("**/*", (r) => {
    const u = r.request().url();
    if (u.startsWith(BASE) || u.startsWith("data:") || u.startsWith("blob:")) return r.continue();
    outside.push(u);
    return r.abort();
  });
  await page.addInitScript((ui) => {
    localStorage.setItem("matni-owner-key-remembered", "isolated-harness-owner-key");
    localStorage.setItem("matni-owner-ui", ui);
    localStorage.setItem("matni-cookie-consent", "denied");
  }, mobile ? "mobile" : "classic");
  await page.goto(`${BASE}/owner/`, { waitUntil: "load" });
  const decline = page.getByRole("button", { name: /decline|reject|only necessary/i }).first();
  await decline.waitFor({ timeout: 4000 }).then(() => decline.click()).catch(() => undefined);
  return { page, errors, outside };
}

async function run(mobile) {
  const N = mobile ? "iphone" : "desktop";
  const { page, errors, outside } = await open(mobile);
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
  check(`${N}: fare shown with its conditions`, /£187 one way.*Belfast city centre to Dublin Airport.*Standard Saloon, up to 4 passengers/s.test((await page.textContent("[data-social-fare-result]")).replace(/\n/g, " ")));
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
  await page.fill('[data-social="caption"]', "Flying from Dublin in January? Here’s one journey, priced on our website for 19 January.\n\nBelfast city centre to Dublin Airport, £187 one way.\n\nFares vary by date and time.");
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
    // The website's price moves between approval and checking: the post must be held.
    await page.request.get(`${BASE}/harness/extra?gbp=12`);
    await nav("scheduled");
    await page.locator("[data-social-post]", { hasText: "£187" }).getByRole("button", { name: "Schedule it yourself" }).click();
    await page.waitForSelector("[data-social-view]");
    await shot("12-schedule-yourself");
    await page.getByRole("button", { name: "Check the fare now" }).click();
    await page.waitForSelector("[data-social-flash]");
    check("iphone: a changed fare cancels the approval", /fare has changed/.test(await page.textContent("[data-social-flash]")) && (await page.locator('[data-social-state="approved"]').count()) === 0 && (await page.getByText(/The website now quotes £199/).count()) > 0);
    await shot("13-fare-changed");
    await page.request.get(`${BASE}/harness/extra?gbp=0`);
  }
  check(`${N}: no page errors`, errors.length === 0, errors.join(" | "));
  const social = outside.filter((u) => /facebook|instagram|fbcdn/.test(u));
  check(`${N}: no request to Facebook or Instagram`, social.length === 0, social.join(", "));
  await page.context().close();
}

for (const mobile of [true, false]) {
  try {
    await run(mobile);
  } catch (e) {
    check(`${mobile ? "iphone" : "desktop"} run finished`, false, String(e).slice(0, 600));
  }
}
await browser.close();
console.log(failed ? `\n${failed} browser checks FAILED` : "\nAll browser checks passed");
process.exit(failed ? 1 : 0);
