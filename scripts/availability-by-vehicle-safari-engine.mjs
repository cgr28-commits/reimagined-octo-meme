/**
 * Availability by vehicle in WebKit, the engine behind Safari, at phone and laptop width, against the
 * isolated harness (invented data; nothing live is reachable from it).
 *
 * Uses WebKitGTK through its own WebDriver, so it needs no browser download beyond the system package:
 *   apt-get install webkit2gtk-driver xvfb
 *   echo "127.0.0.1 availability-harness.test" >> /etc/hosts
 *   npx tsx scripts/availability-by-vehicle-harness.ts      # in another terminal, then:
 *   AVAILABILITY_OUT=/tmp/safari xvfb-run -a -s "-screen 0 1600x1200x24" node scripts/availability-by-vehicle-safari-engine.mjs
 *
 * This is Safari's engine on Linux. It is not Safari itself and not a real iPhone.
 */
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";

const PORT = new URL(process.env.AVAILABILITY_URL || "http://127.0.0.1:8795").port;
const PAGE = `http://availability-harness.test:${PORT}`;
const OUT = process.env.AVAILABILITY_OUT || "/tmp/availability-safari-engine";
const BROWSER = process.env.AVAILABILITY_WEBKIT || "/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser";
const DRIVER_PORT = 4459;
const ELEMENT = "element-6066-11e4-a52e-4f735466cecf";
mkdirSync(OUT, { recursive: true });

let failed = 0;
let passed = 0;
const check = (name, ok, detail = "") => {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
};
// This engine writes a short date as "Fri, 12 Feb" where Chrome writes "Fri 12 Feb". Only the comma differs.
const squash = (text) => String(text ?? "").replace(/\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun),/g, "$1").replace(/\s+/g, " ").trim();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ICON = { available: "🟢", partial: "🟠", unavailable: "🔴", unknown: "⚪", unconfirmed: "⚪" };

const info = await (await fetch(`http://127.0.0.1:${PORT}/harness/scenarios`)).json();
const driver = spawn("WebKitWebDriver", [`--port=${DRIVER_PORT}`], { stdio: "ignore" });
let session = "";
const call = async (method, path, body) => {
  const res = await fetch(`http://127.0.0.1:${DRIVER_PORT}${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
  const { value } = await res.json();
  if (value?.error) throw new Error(`${path}: ${value.error} ${value.message}`);
  return value;
};
const at = (path) => `/session/${session}${path}`;
const run = (script, ...args) => call("POST", at("/execute/sync"), { script, args });
const until = async (script, what) => {
  for (let i = 0; i < 100; i++) {
    if (await run(script)) return;
    await wait(100);
  }
  throw new Error(`Waited too long for ${what}`);
};
const click = async (label) => {
  const el = await call("POST", at("/element"), { using: "xpath", value: `//button[normalize-space()="${label}"]` });
  await call("POST", at(`/element/${el[ELEMENT]}/click`), {});
};
const picture = async (file) => writeFileSync(`${OUT}/${file}.png`, Buffer.from(await call("GET", at("/screenshot")), "base64"));

const STATUS = "[data-owner-availability-status]";
const CARD = "[data-owner-live-availability]";
const READ = `const box = document.querySelector(arguments[0]);
  const lines = [...box.querySelectorAll("p")].map((p) => p.innerText);
  return { state: box.getAttribute("data-availability-state"), lines, text: box.innerText,
    exceptions: [...box.querySelectorAll("[data-owner-availability-exceptions]")].map((p) => p.innerText).join(" "),
    rows: [...document.querySelectorAll("[data-owner-vehicle-availability] li")].map((li) => ({ text: li.innerText, state: li.getAttribute("data-vehicle-state"), over: li.scrollWidth - li.clientWidth })),
    over: document.documentElement.scrollWidth - innerWidth, width: innerWidth, right: box.getBoundingClientRect().right,
    errors: window.pageErrors, outside: performance.getEntriesByType("resource").map((r) => r.name).filter((n) => !n.startsWith(location.origin) && !n.startsWith("data:")) };`;
// The browser's own window cannot be made as narrow as a phone, so the phone page is shown in a 390 px frame.
let phone = false;
const show = async (query) => {
  await call("POST", at("/frame"), { id: null });
  await call("POST", at("/url"), { url: `${PAGE}/${phone ? "harness/phone" : ""}?clock=fixed&${query}` });
  if (!phone) return;
  // The frame can take a moment to exist after its page has loaded.
  await until("return document.querySelector('iframe')?.contentDocument?.readyState === 'complete'", "the phone frame");
  await call("POST", at("/frame"), { id: 0 });
};
const open = async (query, selector) => {
  await show(query);
  await until(`const b = document.querySelector("${selector}"); return !!b && b.getAttribute("data-availability-state") !== "checking" && document.fonts.status === "loaded"`, `${query}`);
  await wait(150);
  return run(READ, selector);
};

try {
  for (let i = 0; i < 50; i++) {
    try {
      await call("GET", "/status");
      break;
    } catch {
      await wait(100);
    }
  }
  const created = await call("POST", "/session", { capabilities: { alwaysMatch: { "webkitgtk:browserOptions": { binary: BROWSER, args: ["--automation"] } } } });
  session = created.sessionId;
  console.log(`Engine: ${created.capabilities.browserName} ${created.capabilities.browserVersion}; ${await run("return navigator.userAgent")}`);

  for (const device of [{ name: "phone", width: 390, height: 844 }, { name: "tablet", width: 820, height: 1000 }, { name: "laptop", width: 1280, height: 900 }]) {
    phone = device.name === "phone";
    // The window has its own border: ask, measure the page, and correct once.
    await call("POST", at("/window/rect"), { width: phone ? 1280 : device.width, height: phone ? 900 : device.height });
    await call("POST", at("/url"), { url: `${PAGE}/?clock=fixed` });
    await wait(300);
    const first = await run("return [innerWidth, innerHeight]");
    await call("POST", at("/window/rect"), { width: (phone ? 1280 : device.width) * 2 - first[0], height: (phone ? 900 : device.height) * 2 - first[1] });
    await wait(300);
    await show("scenario=all-available");
    const width = await run("return innerWidth");
    check(`${device.name}: the page is ${device.width} px wide`, width === device.width, `${width}`);

    for (const scenario of info.scenarios) {
      const want = scenario.expected;
      const tag = `${device.name} · ${scenario.title}`;
      const page = await open(`scenario=${scenario.id}`, STATUS);
      check(`${tag}: state and headline`, page.state === want.overall && squash(page.lines[0]) === `${ICON[want.overall]} ${want.headline}`, squash(page.lines[0]));
      check(`${tag}: the words are exactly the status, the vehicles and any exceptions`, squash(page.text).startsWith(`Availability ${ICON[want.overall]} ${want.text}`), squash(page.text));
      check(`${tag}: the exceptions section`, squash(page.exceptions) === want.exceptions, squash(page.exceptions) || "none");
      check(`${tag}: the vehicle rows`, page.rows.length === want.rows.length && page.rows.every((r, i) => squash(r.text) === want.rows[i].text && r.state === want.rows[i].state && r.over <= 1));
      check(`${tag}: nothing runs off the screen`, page.over <= 1 && page.right <= page.width + 1, `${page.over}px`);
      check(`${tag}: no page errors, nothing outside contacted`, !page.errors.length && !page.outside.length, [...page.errors, ...page.outside].join(" "));
      await picture(`${device.name}-${scenario.id}`);

      const card = await open(`scenario=${scenario.id}&view=card`, CARD);
      check(`${tag}: the Jobs card says the same`, card.state === want.overall && squash(card.text).replace(/^booking status/i, "Booking status") === `Booking status ${ICON[want.overall]} ${want.text} Open availability` && card.over <= 1);
      await picture(`${device.name}-${scenario.id}-card`);
    }

    // Press the real button, then change tab.
    await open("scenario=all-available&view=tabs", STATUS);
    await click("Rest of today");
    await until(`return document.querySelector("${STATUS}")?.getAttribute("data-availability-state") === "partial"`, "the block to show");
    const pressed = await run(READ, STATUS);
    const want = info.scenarios.find((s) => s.id === "rest-of-today").expected;
    await click("Switch tab");
    await until(`return !!document.querySelector("${CARD}")`, "the Jobs tab");
    await wait(400);
    const jobs = await run(READ, CARD);
    check(`${device.name}: pressing “Rest of today” shows the block and the exception line on both tabs`,
      squash(pressed.exceptions) === want.exceptions && jobs.state === "partial" && squash(jobs.text).includes(want.text), jobs.state);
  }
} finally {
  if (session) await call("DELETE", `/session/${session}`).catch(() => undefined);
  driver.kill();
}
console.log(`\n${passed} passed, ${failed} failed.`);
process.exit(failed ? 1 : 0);
