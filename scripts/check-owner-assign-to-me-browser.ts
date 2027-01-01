/**
 * "Assign to me" (#1411) in a real browser, Chrome's engine and Safari's: the real panel against a stand-in Worker on
 * this machine. Fictional jobs; nothing outside is reached. Screenshots: test-results/owner-assign-to-me/
 *   ASSIGN_CHROME=/path/to/chrome PLAYWRIGHT_PATH=… npm run test:safe -- scripts/check-owner-assign-to-me-browser.ts
 *   ASSIGN_BROWSER=webkit for Safari's engine. ASSIGN_REQUIRE_BROWSER=1 makes a missing browser a failure, not a skip.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = process.cwd();
const require = createRequire(join(root, "package.json"));
const ENGINE = process.env.ASSIGN_BROWSER === "webkit" ? "webkit" : "chromium";
const first = (names: string[]) => { for (const n of names) { try { return require(n); } catch { /* next */ } } return null; };

type Seen = { method: string; url: string; key: string };
async function main() {
  const playwright = first([process.env.PLAYWRIGHT_PATH ?? "playwright", "playwright", "playwright-core"]);
  if (!playwright) {
    if (process.env.ASSIGN_REQUIRE_BROWSER === "1") throw new Error("playwright is required here");
    console.log("SKIP check-owner-assign-to-me-browser: playwright is not installed.");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "assign-"));
  const shots = join(root, "test-results", "owner-assign-to-me");
  mkdirSync(shots, { recursive: true });
  let mode: "ok" | "refused" | "dropped" | "signed-out" = "ok";
  let taken = false;
  const seen: Seen[] = [];
  const job = (token: string, state: string, extra: object) => ({
    token, state, customerName: "Alex Example", pickupLabel: "12 Example Street, Lisburn BT28 1AA", dropoffLabel: "Belfast International Airport",
    tripDate: "2027-02-09", tripTime: "06:30", journeyLeg: "outbound", returnBooking: false, ...extra,
  });
  const listing = () => ({
    ok: true, daysAhead: 60, profiles: [{ profileKey: "robin-sample", displayName: "Robin Sample", vehicle: "Black Skoda Superb", registration: "TST 1000" }],
    jobs: [
      job("a", taken ? "mine" : "available", { farePence: 6000, bookingCashDue: 48, ...(taken ? { recordedFarePence: 6000 } : {}) }),
      job("b", "blocked", { farePence: 13250, estimatedSplit: true, returnBooking: true, journeyLeg: "return", pickupLabel: "Dublin Airport Terminal 2", dropoffLabel: "27 Example Park, Belfast BT9 6AA", customerName: "Casey Example", reason: "This return booking has no separate price for each journey, so its fare can't be recorded here." }),
      job("c", "blocked", { customerName: "Taylor Example", reason: "Morgan Example has this journey. Take it back from them first." }),
    ],
  });
  const server = createServer((req, res) => {
    const json = (status: number, body: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
    const path = req.url ?? "/";
    if (path.endsWith("/owner/self-assign")) {
      seen.push({ method: req.method!, url: path, key: String(req.headers["x-owner-key"] ?? "") });
      if (mode === "signed-out") return json(401, { error: "Unauthorized" });
      if (req.method === "GET") return json(200, listing());
      if (mode === "refused") return json(409, { error: "Morgan Example has this journey. Take it back from them first." });
      taken = true;
      if (mode === "dropped") return void req.socket.destroy();
      return void setTimeout(() => json(200, { ok: true, alreadyMine: false, customerDetails: "sent", job: {} }), 300);
    }
    if (path === "/app.js" || path === "/app.css") {
      res.writeHead(200, { "Content-Type": path.endsWith("js") ? "text/javascript" : "text/css" });
      return res.end(readFileSync(join(dir, path)));
    }
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end('<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"><body style="margin:0;padding:16px;background:#071c38;font-family:sans-serif"><div id="root"></div><script src="/app.js"></script></body></html>');
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  await require("esbuild").build({
    stdin: {
      contents: `import { createRoot } from "react-dom/client"; import Panel from "@/components/OwnerAssignToMePanel";
        createRoot(document.getElementById("root")).render(<Panel ownerKey="test-owner" onAssigned={() => { window.refreshed = (window.refreshed || 0) + 1; }} />);`,
      resolveDir: root, loader: "tsx",
    },
    bundle: true, outfile: join(dir, "app.js"), jsx: "automatic", alias: { "@": join(root, "src") },
    define: { "process.env.NODE_ENV": '"production"', "process.env.NEXT_PUBLIC_BOOKINGS_API_URL": JSON.stringify(`${address}bookings`), "process.env.NEXT_PUBLIC_ADDRESSES_API_URL": JSON.stringify(`${address}addresses`), "process.env": "{}" },
  });
  const browser = await playwright[ENGINE].launch(ENGINE === "chromium" && process.env.ASSIGN_CHROME ? { executablePath: process.env.ASSIGN_CHROME, args: ["--no-sandbox"] } : {});
  const errors: string[] = [];
  const open = async (width: number, as: typeof mode = "ok") => {
    mode = as; taken = false; seen.length = 0;
    const context = await browser.newContext({ viewport: { width, height: 850 }, serviceWorkers: "block" });
    const page = await context.newPage();
    page.on("pageerror", (e: Error) => errors.push(e.message));
    await page.goto(address);
    await page.getByRole("button", { name: "Show unassigned jobs" }).waitFor();
    assert.equal(seen.length, 0, "nothing is loaded until he asks");
    await page.getByRole("button", { name: "Show unassigned jobs" }).click();
    return { page, close: () => context.close() };
  };
  const posts = () => seen.filter((s) => s.method === "POST").length;
  const text = (page: { getByText: (t: string | RegExp) => unknown }, t: string | RegExp) => page.getByText(t) as { waitFor: () => Promise<void>; count: () => Promise<number>; click: () => Promise<void> };
  try {
    for (const width of [320, 390, 768, 1280]) {
      const { page, close } = await open(width);
      await page.getByRole("button", { name: "Assign to me" }).click();
      await text(page, "Assign this journey to yourself?").waitFor();
      assert.equal(posts(), 0, "nothing is sent before he confirms");
      await page.screenshot({ path: join(shots, `${ENGINE}-confirm-${width}.png`), fullPage: true });
      await page.getByRole("button", { name: "Cancel" }).click();
      assert.equal(await text(page, "Assign this journey to yourself?").count(), 0);
      assert.equal(posts(), 0, "cancel sends nothing");
      await page.getByRole("button", { name: "Assign to me" }).click();
      // Two taps as fast as a browser can make them.
      await page.getByRole("button", { name: "Yes, assign to me" }).evaluate((b: HTMLButtonElement) => { b.click(); b.click(); });
      await text(page, /is now your job\. The customer has been sent your driver details\./).waitFor();
      assert.equal(posts(), 1, "a double tap sends one request");
      assert.equal(await page.evaluate("window.refreshed"), 1, "the bookings list is refreshed");
      await text(page, "Already yours (1)").click();
      await text(page, "Can't be taken here (2)").click();
      await text(page, "Your own work: £60.00").waitFor();
      await text(page, "As a guide only, half the booking is £132.50.").waitFor();
      assert.equal(await page.getByRole("button", { name: "Assign to me" }).count(), 0, "a guessed fare has no button");
      assert.ok(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth"), `${width}px: no sideways scroll`);
      const small: string[] = await page.evaluate(`[...document.querySelectorAll("button, summary")].filter((b) => b.getBoundingClientRect().height < 44).map((b) => b.textContent)`);
      assert.deepEqual(small, [], `${width}px: every control is at least 44px tall`);
      await page.screenshot({ path: join(shots, `${ENGINE}-done-${width}.png`), fullPage: true });
      await close();
      console.log(`OK  ${ENGINE} ${width}px: confirm, cancel, one request, clear result`);
    }

    const refused = await open(390, "refused");
    await refused.page.getByRole("button", { name: "Assign to me" }).click();
    await refused.page.getByRole("button", { name: "Yes, assign to me" }).click();
    await refused.page.locator('[aria-live="polite"]').getByText("Morgan Example has this journey").waitFor();
    assert.equal(await text(refused.page, /is now your job/).count(), 0);
    await refused.close();

    const dropped = await open(390, "dropped");
    await dropped.page.getByRole("button", { name: "Assign to me" }).click();
    await dropped.page.getByRole("button", { name: "Yes, assign to me" }).click();
    await text(dropped.page, /We couldn't confirm that/).waitFor();
    await text(dropped.page, "Already yours (1)").waitFor();
    assert.equal(await text(dropped.page, /is now your job/).count(), 0);
    await dropped.close();

    const out = await open(390, "signed-out");
    await text(out.page, "Your owner sign-in has ended. Please sign in again.").waitFor();
    await out.close();
    console.log(`OK  ${ENGINE}: a refusal, a lost reply and an ended sign-in are never shown as success`);
    assert.ok(seen.every((s) => s.key === "test-owner" && !s.url.includes("test-owner")), "the key goes in the header only");
    assert.deepEqual(errors, []);
    console.log(`\ncheck-owner-assign-to-me-browser (${ENGINE}): all checks passed.`);
  } finally {
    await browser.close();
    server.close();
  }
}
main().catch((error) => { console.error(error); process.exit(1); });
