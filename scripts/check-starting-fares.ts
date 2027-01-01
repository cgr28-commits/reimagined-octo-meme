/**
 * The "From" prices on the home page photograph (owner, 30 Dec 2026).
 *
 *   npm run test:safe -- scripts/check-starting-fares.ts
 *
 * Runs the Worker's own endpoint and the website's own quotation route side by side with in-memory storage and a
 * stand-in map: nothing is sent, charged or looked up outside, and no live setting is read or changed.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { matchingSpecialDateFare } from "../shared/special-date-fares";
import { quoteAirportAccessCharges } from "../shared/meet-greet";
import { SERVED_AIRPORTS } from "../shared/served-airports";
import { believableFare, parseStartingFares, STARTING_FARE_AIRPORTS, type StartingFares } from "../shared/starting-fares";
import { tripSurchargeRate } from "../src/lib/point-to-point-premium";
import { getOwnerPricingSettings, saveOwnerPricingSettings } from "../workers/addresses/src/owner-pricing-store";
import { OPERATING_BASE } from "../workers/addresses/src/operating-base";
import { handleQuoteCalculateRequest } from "../workers/addresses/src/quote-handlers";
import { BASE_TO_DUBLIN, BASE_TO_REFERENCE, BELFAST_REFERENCE, DUBLIN_REFERENCE, currentStartingFares, handleStartingFares, isStartingFaresPath, REFERENCE_ROUTES, standardFareMoment } from "../workers/addresses/src/starting-fares";
import { channelEnv, installOutsideStandIns } from "./lib/fare-explanation-harness";

installOutsideStandIns();
const realLog = console.log;
console.log = (...args: unknown[]) => { if (!String(args[0]).startsWith("{")) realLog(...args); };
console.warn = () => {};
async function check(name: string, run: () => Promise<void> | void) { await run(); realLog(`OK  ${name}`); }

type Env = Awaited<ReturnType<typeof channelEnv>>;
let lookUps = 0;
const standIn = globalThis.fetch;
/** The stand-in road router answers these journeys with the distances the prices use, as the real one did. */
const near = (a: number[], lat: number, lng: number) => Math.abs(a[1]! - lat) < 0.01 && Math.abs(a[0]! - lng) < 0.01;
globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
  lookUps += 1;
  const url = String(args[0] instanceof Request ? args[0].url : args[0]);
  if (url.includes("/route/v1/")) {
    const [a, b] = [...url.matchAll(/(-?\d+\.\d+),(-?\d+\.\d+)/g)].map((m) => [Number(m[1]), Number(m[2])]);
    const hall = (p: number[]) => near(p, BELFAST_REFERENCE.lat, BELFAST_REFERENCE.lng);
    for (const code of STARTING_FARE_AIRPORTS) {
      const airport = SERVED_AIRPORTS.find((x) => x.code === code)!;
      const leg = hall(a!) && near(b!, airport.lat, airport.lng) ? REFERENCE_ROUTES[code].to : hall(b!) && near(a!, airport.lat, airport.lng) ? REFERENCE_ROUTES[code].from : null;
      if (leg) return Response.json({ code: "Ok", routes: [{ distance: leg.distanceKm * 1000, duration: leg.durationMinutes * 60 }] });
    }
    const spire = (p: number[]) => near(p, DUBLIN_REFERENCE.lat, DUBLIN_REFERENCE.lng);
    const city = hall(a!) && spire(b!) ? REFERENCE_ROUTES.DUBLIN_CITY.to : spire(a!) && hall(b!) ? REFERENCE_ROUTES.DUBLIN_CITY.from : near(a!, OPERATING_BASE.lat, OPERATING_BASE.lng) && spire(b!) ? BASE_TO_DUBLIN : null;
    if (city) return Response.json({ code: "Ok", routes: [{ distance: city.distanceKm * 1000, duration: city.durationMinutes * 60 }] });
    if (near(a!, OPERATING_BASE.lat, OPERATING_BASE.lng) && hall(b!)) return Response.json({ code: "Ok", routes: [{ distance: BASE_TO_REFERENCE.distanceKm * 1000, duration: BASE_TO_REFERENCE.durationMinutes * 60 }] });
  }
  return standIn(...args);
}) as typeof fetch;

async function change(env: Env, edit: (settings: Awaited<ReturnType<typeof getOwnerPricingSettings>>) => void) {
  const next = structuredClone(await getOwnerPricingSettings(env.TRACKING_STORE));
  edit(next);
  await saveOwnerPricingSettings(env.TRACKING_STORE, next);
}
async function fares(env: Env, now?: Date): Promise<StartingFares> {
  const found = await currentStartingFares(env as never, now);
  assert.ok(found);
  return found;
}
/** What the public quote card is told for the same journey, with the airport charge it adds. */
async function asCustomer(env: Env, code: (typeof STARTING_FARE_AIRPORTS)[number], fromAirport: boolean, moment: { date: string; time: string }): Promise<number> {
  const airport = SERVED_AIRPORTS.find((a) => a.code === code)!.formattedAddress;
  const response = await handleQuoteCalculateRequest(new Request("https://internal.invalid/quote/calculate", {
    method: "POST",
    body: JSON.stringify({
      pickupAddress: fromAirport ? airport : BELFAST_REFERENCE.address, dropoffAddress: fromAirport ? BELFAST_REFERENCE.address : airport,
      airportCode: code, fromAirport, returnJourney: false, journeyMode: "one-way", outboundDate: moment.date, outboundTime: moment.time,
      passengers: 1, suitcases: 1, vehicleType: "Standard Saloon (1–4 passengers)", quoteProtocol: "optional-terminal-access-v4",
    }),
  }), null, env as never);
  const reply = (await response.json()) as { ok: boolean; amount: number };
  assert.equal(reply.ok, true, JSON.stringify(reply).slice(0, 200));
  const pricing = await getOwnerPricingSettings(env.TRACKING_STORE);
  return Math.round(reply.amount + quoteAirportAccessCharges({ airportCode: code, fromAirport, returnJourney: false, outboundChoice: "free", fees: pricing.meetGreet, terminalAccessFees: pricing.terminalAccess }).airportAccessChargeGbp);
}

async function main() {
  await check("every price is the one the quote page gives for that journey, airport charges and drive charge included", async () => {
    const env = await channelEnv({}, { driveCharge: true });
    await change(env, (s) => {
      s.terminalAccess = { bfsGbp: 5, bhdGbp: 4, alwaysIncluded: true };
      (s as { profitability: { positioningFreeMiles: number } }).profitability.positioningFreeMiles = 1;
    });
    const moment = standardFareMoment(await getOwnerPricingSettings(env.TRACKING_STORE), new Date())!;
    const found = await fares(env);
    for (const code of STARTING_FARE_AIRPORTS) for (const from of [false, true])
      assert.equal(found[code][from ? "fromAirportGbp" : "toAirportGbp"], await asCustomer(env, code, from, moment), `${code} ${from}`);
    assert.ok(found.DUB.fromAirportGbp! > found.DUB.toAirportGbp!, "Dublin Airport's collection charge is in the price home");
  });

  await check("Dublin city: the quote page's own price at some hour of that day, drive charge and tolls included, both ways", async () => {
    const env = await channelEnv({}, { driveCharge: true });
    const moment = standardFareMoment(await getOwnerPricingSettings(env.TRACKING_STORE), new Date())!;
    const found = await fares(env);
    for (const back of [false, true]) {
      const [pickupAddress, dropoffAddress] = back ? [DUBLIN_REFERENCE.address, BELFAST_REFERENCE.address] : [BELFAST_REFERENCE.address, DUBLIN_REFERENCE.address];
      const quoted: number[] = [];
      for (const outboundTime of moment.times) {
        const response = await handleQuoteCalculateRequest(new Request("https://internal.invalid/quote/calculate", {
          method: "POST",
          body: JSON.stringify({ pickupAddress, dropoffAddress, returnJourney: false, journeyMode: "one-way", outboundDate: moment.date, outboundTime, passengers: 1, suitcases: 1, vehicleType: "Standard Saloon (1–4 passengers)", quoteProtocol: "optional-terminal-access-v4" }),
        }), null, env as never);
        const reply = (await response.json()) as { ok: boolean; amount: number };
        assert.equal(reply.ok, true, JSON.stringify(reply).slice(0, 300));
        quoted.push(Math.round(reply.amount));
      }
      quoted.sort((a, b) => a - b);
      assert.equal(found.DUBLIN_CITY[back ? "fromAirportGbp" : "toAirportGbp"], quoted[2], `${back} ${quoted}`);
    }
  });

  await check("no request ever leaves the Worker or writes to storage: many at once, after a change, and with storage failing", async () => {
    const env = await channelEnv({}, { driveCharge: true });
    let writes = 0;
    const real = env.TRACKING_STORE;
    let failing = false;
    const store = { ...real, get: async (...args: unknown[]) => { if (failing) throw new Error("storage down"); return (real.get as (...a: unknown[]) => unknown)(...args); }, put: async () => { writes += 1; throw new Error("no writes"); } };
    const ask = () => handleStartingFares(new Request("https://worker.invalid/pricing/starting-fares"), { TRACKING_STORE: store } as never, null);
    lookUps = 0;
    const first = await Promise.all(Array.from({ length: 50 }, ask));
    assert.ok(first.every((r) => r.status === 200));
    await change(env, (s) => { s.saloon.minimumFareGbp += 1; });
    lookUps = 0;
    await Promise.all(Array.from({ length: 50 }, ask));
    failing = true;
    assert.ok((await Promise.all(Array.from({ length: 50 }, ask))).every((r) => r.status === 503), "unreadable settings: no price, not an old one");
    assert.equal(lookUps, 0);
    assert.equal(writes, 0);
  });

  await check("a pricing change shows straight away", async () => {
    const env = await channelEnv({});
    const before = await fares(env);
    await change(env, (s) => { s.dublinAirportFareAdjustment = { rate: 0.2 }; });
    const after = await fares(env);
    assert.ok(after.DUB.toAirportGbp! > before.DUB.toAirportGbp!);
    assert.equal(after.BFS.toAirportGbp, before.BFS.toAirportGbp);
  });

  await check("an ordinary date at the lowest rate charged: never Christmas, a special date or a one-day normal-price rule", async () => {
    const env = await channelEnv({}, { liveHolidays: true });
    await change(env, (s) => {
      s.specialDateFares = [...(s.specialDateFares ?? []), { name: "One day", enabled: true, start: "2027-02-02T00:00", end: "2027-02-02T23:59", annual: false, direction: "from", venue: "Belfast City Hall", rate: 0 }];
      s.night = { enabled: true, surchargeRate: 0.1, startMinutes: 1320, endMinutes: 600 };
      s.weekend = { enabled: true, surchargeRate: 0.1, days: [0, 6] };
      s.evening = { enabled: true, surchargeRate: 0.1, startMinutes: 1080, endMinutes: 1320 };
    });
    const pricing = await getOwnerPricingSettings(env.TRACKING_STORE);
    for (const now of ["2026-12-20T12:00:00Z", "2026-12-30T17:00:00Z", "2027-01-26T09:00:00Z", "2027-03-08T09:00:00Z"]) {
      const moment = standardFareMoment(pricing, new Date(now))!;
      assert.equal(moment.rate, 0, now);
      assert.ok(moment.time >= "10:00" && moment.time < "18:00");
      assert.notEqual(moment.date, "2027-02-02");
      assert.doesNotMatch(moment.date, /-12-(1[4-9]|2\d|3\d)$|-01-0[12]$/);
      assert.equal(matchingSpecialDateFare((pricing.specialDateFares ?? []).map((r) => ({ ...r, direction: "all" as const })), moment.date, moment.time, {}), undefined);
    }
  });

  await check("a price that only a few hours a week can have is not advertised", async () => {
    const env = await channelEnv({});
    await change(env, (s) => {
      s.evening = { enabled: false, surchargeRate: 0, startMinutes: 1080, endMinutes: 1320 };
      s.night = { enabled: true, surchargeRate: 0.1, startMinutes: 13 * 60, endMinutes: 12 * 60 };
      s.weekend = { enabled: true, surchargeRate: 0.1, days: [0, 6] };
    });
    assert.equal(standardFareMoment(await getOwnerPricingSettings(env.TRACKING_STORE), new Date())!.rate, 0.1);
  });

  await check("when every hour carries a surcharge, so does the price: it can always be booked", async () => {
    const env = await channelEnv({});
    const plain = await fares(env);
    await change(env, (s) => {
      s.evening = { enabled: true, surchargeRate: 0.14, startMinutes: 1080, endMinutes: 1320 };
      s.night = { enabled: true, surchargeRate: 0.14, startMinutes: 1320, endMinutes: 1080 };
      s.weekend = { enabled: true, surchargeRate: 0.14, days: [0, 6] };
    });
    const pricing = await getOwnerPricingSettings(env.TRACKING_STORE);
    const moment = standardFareMoment(pricing, new Date())!;
    assert.equal(moment.rate, 0.14);
    assert.equal(tripSurchargeRate(moment.date, moment.time, pricing), 0.14);
    assert.ok((await fares(env)).DUB.toAirportGbp! > plain.DUB.toAirportGbp!);
  });

  await check("no reliable price, no price: unread settings, no storage", async () => {
    const env = await channelEnv({});
    const broken = { ...env, TRACKING_STORE: { ...env.TRACKING_STORE, get: async () => { throw new Error("storage down"); } } };
    assert.equal(await currentStartingFares(broken as never), null, "the built-in default settings are never advertised");
    assert.equal(await currentStartingFares({}), null);
    const reply = await handleStartingFares(new Request("https://worker.invalid/pricing/starting-fares"), {}, null);
    assert.equal(reply.status, 503);
  });

  await check("nothing about quotes is recorded, and the reply holds prices only", async () => {
    const env = await channelEnv({});
    const keys = new Set(env.TRACKING_STORE.data.keys());
    const reply = await handleStartingFares(new Request("https://worker.invalid/pricing/starting-fares"), env as never, null);
    const body = (await reply.json()) as { ok: boolean; fares: StartingFares };
    assert.deepEqual([...env.TRACKING_STORE.data.keys()].filter((k) => !keys.has(k)), []);
    assert.deepEqual(Object.keys(body).sort(), ["fares", "ok"]);
    assert.deepEqual(body.fares, parseStartingFares(body.fares));
    assert.equal((await handleStartingFares(new Request("https://worker.invalid/pricing/starting-fares", { method: "POST" }), env as never, null)).status, 405);
    assert.equal(isStartingFaresPath("/pricing/public"), false);
  });

  await check("on the page: no price is written in, and the cards lie exactly over the photograph's frame", () => {
    const component = readFileSync("src/components/HeroStartingPrices.tsx", "utf8");
    const css = readFileSync("src/components/HeroStartingPrices.module.css", "utf8");
    const photo = readFileSync("src/app/home-white-canvas.css", "utf8");
    assert.doesNotMatch(component + readFileSync("shared/starting-fares.ts", "utf8"), /£\s?\d/);
    assert.match(component, /const shown = priced\.length > 0;[\s\S]*if \(!fares \|\| !shown\) return null;[\s\S]*<Slides /, "no words are in the page's own HTML, so search engines read the page as before");
    assert.match(component, /data-nosnippet/);
    assert.match(css, /prefers-reduced-motion: reduce/);
    // The photograph's frame at each size, and the same frame here.
    for (const gap of [12, 18]) {
      assert.ok(photo.includes(`margin: ${gap}px 0 ${gap}px !important`));
      assert.ok(css.includes(`margin: calc(-28.125% - ${gap}px) 0 ${gap}px`), "pulled back by exactly the photograph's height (9/32) and margin");
    }
    assert.equal(photo.match(/aspect-ratio: 32 \/ 9/g)?.length, 3);
    assert.equal(css.match(/aspect-ratio: 32 \/ 9;/g)?.length, 1);
    assert.match(photo, /max-width: 40rem !important;\s*\/\* The same 32:9 frame/);
    assert.match(css, /max-width: 40rem/);
    // Prices only while the photograph is there: gone with quote results and checkout.
    assert.equal(css.match(/display: block;\n    (order: 3|grid-column: 1)/g)?.length, 3);
    assert.equal(css.match(/:not\(:has\(\[data-quote-results\], \[data-checkout-aside\]\)\)/g)?.length, 3);
    // The same frame, picture and phone preload on the eleven other pages, which HeroSlideshow gives them.
    assert.equal(photo.match(/main\[data-white-quote\] > \.homepage-hero\[data-page-photo="airports"\]/g)?.length, 2, "phones and tablets");
    // The cards name the airports left to right as the picture shows them.
    assert.match(readFileSync("src/app/page.tsx", "utf8"), /heroBackground=\{THREE_AIRPORTS_HERO\}/, "a new home page picture needs these cards looked at again");
    assert.match(component, /HOME_CARDS = \["BFS", "DUB", "BHD"\]/);
  });

  await check("the animations show benefits and never a price (owner, 31 Dec 2026), until he switches prices back on", () => {
    const benefits = readFileSync("src/components/HeroBenefits.tsx", "utf8"), slideshow = readFileSync("src/components/HeroSlideshow.tsx", "utf8");
    const code = benefits.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*/g, "");
    assert.doesNotMatch(code, /£|fetch|Gbp|starting-fares|offer|discount|%"/i);
    assert.match(slideshow, /<HeroBenefits journey=/);
    for (const file of readdirSync("src", { recursive: true }) as string[]) {
      if (/\.tsx?$/.test(file) && !/components\/HeroStartingPrices\.tsx$/.test(file)) assert.doesNotMatch(readFileSync(`src/${file}`, "utf8"), /<HeroStartingPrices|from ["'][^"']*\/HeroStartingPrices["']/, file);
    }
    assert.match(benefits, /if \(!ready\) return null;/, "no words are in the page's own HTML, so search engines read the page as before");
    assert.match(benefits, /data-nosnippet/);
    // Flight monitoring and airport waiting only where a journey can start at an airport.
    for (const line of benefits.match(/"(?:to-airport|to-city|from-city)": \[.*\]/g)!) assert.doesNotMatch(line, /flight|waiting/);
    assert.equal(benefits.match(/"(?:to-airport|to-city|from-city)": \[.*\]/g)!.length, 3);
    assert.match(benefits, /Guaranteed collection", text: "Once your booking is confirmed\."/);
    assert.match(benefits, /Free cancellation", text: "With at least 24 hours’ notice before your original pickup\. T&Cs apply\."/);
    for (const line of benefits.match(/"(?:any-airport|to-airport|from-airport|to-city|from-city)": \[.*\]/g)!) assert.match(line, /\["\w+", "guaranteed", "cancel"/, "both in the first three");
  });

  await check("a reply that makes no sense shows no price", () => {
    for (const bad of [0, -5, 5000, 45.5, "234", null, Number.NaN]) assert.equal(believableFare(bad), null);
    assert.deepEqual(parseStartingFares("x").DUB, { toAirportGbp: null, fromAirportGbp: null });
  });
}
main().catch((error) => { console.error(error); process.exit(1); });
