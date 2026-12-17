/**
 * STAGING-ONLY entry for the owner's iPhone test of #1215 and #1217. Production uses src/index.ts and never loads
 * this file. The real Worker on real Cloudflare storage, with invented enquiries. Addresses and road distances
 * come from the small table below and every other outbound request is refused: no email, WhatsApp, Stripe or diary.
 * /staging/phone/* (staging owner key): seed the enquiries, and turn each feature off and on separately.
 */
import worker from "./index";
import { callCoordinator } from "./bespoke-quote-handlers";

import { saveA2aQuoteRequest } from "./a2a-quote-store";
import { writeBespokeIndexEntry } from "./bespoke-quote-store";
import { saveBookingJob } from "./booking-job-store";
import { noteDriveChargeMiss } from "./drive-charge-monitor";
import { saveShortNoticeBooking } from "./short-notice-store";
import { corsHeaders } from "../shared/google-places";

export { BespokeQuoteCoordinator } from "./index";

type Switches = { fares: boolean; counter: boolean };
const SETTINGS = "owner:pricing-settings";
const START: Switches = { fares: true, counter: true };
/** Immediate, unlike key-value storage, so a switch works on the next tap. */
export class PhoneTestSwitches {
  constructor(private ctx: DurableObjectState) {}
  async fetch(request: Request): Promise<Response> {
    const now = { ...START, ...(await this.ctx.storage.get<Switches>("switches")) };
    if (request.method === "GET") return Response.json(now);
    const want = (await request.json()) as Partial<Switches>;
    const next = { fares: want.fares ?? now.fares, counter: want.counter ?? now.counter };
    await this.ctx.storage.put("switches", next);
    return Response.json(next);
  }
}

// Real points and road distances for a few public places, as the live address search and road router gave them on
// 17 Dec 2026. The staging account can't reach the road router itself.
const PLACES: Array<[RegExp, string, string, number, number]> = [
  [/croke park/i, "pt-croke", "Croke Park, Jones' Rd, Drumcondra, Dublin 3, Co. Dublin, Ireland", 53.3607478, -6.251134200000001],
  [/city hall/i, "pt-hall", "Belfast City Hall, Donegall Square N, Belfast BT1 5GS, UK", 54.5966472, -5.9300676999999995],
  [/europa/i, "pt-europa", "Europa Hotel, Great Victoria St, Belfast BT2 7AP, UK", 54.5948741, -5.9351144],
  [/titanic/i, "pt-titanic", "Titanic Belfast, 1 Olympic Wy, Belfast BT3 9EP, UK", 54.608110599999996, -5.909951100000001],
  [/slieve donard/i, "pt-donard", "Marine & Lawn Slieve Donard, Downs Rd, Newcastle BT33 0AH, UK", 54.216003199999996, -5.8841573],
  [/portrush/i, "pt-portrush", "Royal Portrush Golf Club, Dunluce Rd, Portrush BT56 8JQ, UK", 55.1996775, -6.635430599999999],
  [/armagh/i, "pt-armagh", "Armagh City Hotel, City Hotel, 2 Friary Rd, Armagh BT60 4FR, UK", 54.344718699999994, -6.6508889],
  [/antrim castle/i, "pt-antrim", "Antrim Castle Gardens, Randalstown Rd, Antrim BT41 4LH, UK", 54.7168232, -6.2217981],
  [/guildhall/i, "pt-guildhall", "Guildhall, Guildhall St, Londonderry BT48 6DQ, UK", 54.997601800000005, -7.3193965],
  [/ardglass/i, "pt-ardglass", "Harbour St, Ardglass, UK", 54.2621548, -5.607215699999999],
];
/** Longitude,latitude of both ends: metres, seconds. */
const ROADS: Record<string, [number, number]> = {
  "-5.9300676999999995,54.5966472;-6.2499,53.4264": [158731.9, 6629.9],
  "-6.2499,53.4264;-5.9300676999999995,54.5966472": [159174.4, 6660.2],
  "-5.9351144,54.5948741;-6.2499,53.4264": [159216.4, 6643.0],
  "-5.9351144,54.5948741;-6.2158,54.6575": [26318.5, 1521.0],
  "-6.2158,54.6575;-5.9351144,54.5948741": [25480.1, 1456.0],
  "-5.909951100000001,54.608110599999996;-5.8724,54.6181": [4330.4, 618.1],
  "-5.8724,54.6181;-5.909951100000001,54.608110599999996": [4384.0, 626.1],
  "-5.909951100000001,54.608110599999996;-6.2158,54.6575": [24560.6, 1736.4],
  "-6.6508889,54.344718699999994;-6.2158,54.6575": [61051.0, 3060.7],
  "-6.635430599999999,55.1996775;-6.2499,53.4264": [252730.4, 10662.7],
  "-6.635430599999999,55.1996775;-6.2158,54.6575": [78178.9, 3848.7],
  "-5.8841573,54.216003199999996;-6.2499,53.4264": [130957.7, 6068.9],
  "-5.8841573,54.216003199999996;-5.8724,54.6181": [59656.8, 3293.6],
  "-5.9300676999999995,54.5966472;-6.6508889,54.344718699999994": [64592.8, 3054.7],
  "-5.8841573,54.216003199999996;-6.635430599999999,55.1996775": [147902.1, 6824.1],
  "-6.251134200000001,53.3607478;-5.9300676999999995,54.5966472": [164645.2, 6937.8],
  "-5.9300676999999995,54.5966472;-6.2158,54.6575": [25834.0, 1507.9],
  "-6.2158,54.6575;-6.2499,53.4264": [171129.4, 7373.0],
  "-5.9300676999999995,54.5966472;-6.251134200000001,53.3607478": [164004.9, 6846],
  "-6.2499,53.4264;-5.8841573,54.216003199999996": [131458.5, 6004.1],
  "-6.635430599999999,55.1996775;-5.8841573,54.216003199999996": [147365.6, 6770.2],
  "-5.8841573,54.216003199999996;-6.2158,54.6575": [68468, 3506.2],
  "-6.2158,54.6575;-5.9300676999999995,54.5966472": [26160.8, 1558.2],
  "-6.2217981,54.7168232;-6.2158,54.6575": [10815.4, 766.7],
  "-7.3193965,54.997601800000005;-6.2158,54.6575": [97701.6, 4818.5],
  "-5.607215699999999,54.2621548;-6.2499,53.4264": [155970.2, 7284]
};
/** From the operating base (already public in operating-base.ts). Ardglass is left out on purpose: it can never be measured here. */
const FROM_BASE: Record<string, [number, number]> = {
  "-5.9300676999999995,54.5966472": [14660.9, 909.0],
  "-5.9351144,54.5948741": [15785.8, 940.2],
  "-5.909951100000001,54.608110599999996": [14758.5, 855.1],
  "-6.6508889,54.344718699999994": [70734.7, 3463.5],
  "-6.635430599999999,55.1996775": [85576.3, 3828.8],
  "-5.8841573,54.216003199999996": [67547.8, 3421.4],
  "-6.2217981,54.7168232": [20988.2, 1125],
  "-7.3193965,54.997601800000005": [104589.1, 4738.2],
  "-6.251134200000001,53.3607478": [178185.7, 7530.0]
};
const refused: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input as RequestInfo, init);
  const url = new URL(request.url);
  if (url.hostname === "places.googleapis.com") {
    const id = /^\/v1\/places\/([\w-]+)$/.exec(url.pathname)?.[1];
    const body = request.method === "POST" ? ((await request.json()) as { textQuery?: string; input?: string }) : {};
    const hit = PLACES.find(([re, key]) => (id ? key === id : re.test(body.textQuery ?? body.input ?? "")));
    if (!hit) return id ? Response.json({}, { status: 404 }) : Response.json({ places: [], suggestions: [] });
    const [, key, address, latitude, longitude] = hit;
    const [name, ...rest] = address.split(", ");
    const place = { id: key, formattedAddress: address, displayName: { text: name }, types: ["premise"], location: { latitude, longitude }, addressComponents: address.endsWith("Ireland")
      ? [{ longText: "Dublin", shortText: "Dublin", types: ["locality"] }, { longText: "Ireland", shortText: "IE", types: ["country"] }]
      : [{ longText: "United Kingdom", shortText: "GB", types: ["country"] }] };
    if (url.pathname.endsWith(":autocomplete")) return Response.json({ suggestions: [{ placePrediction: { placeId: key, text: { text: address }, structuredFormat: { mainText: { text: name }, secondaryText: { text: rest.join(", ") } }, types: ["premise"] } }] });
    return Response.json(id ? place : { places: [place] });
  }
  if (url.pathname.includes("/route/v1/driving/")) {
    const [from, to] = decodeURIComponent(url.pathname).split("/driving/")[1]!.split(";") as [string, string];
    const road = from.startsWith("-5.97026,") ? FROM_BASE[to] : ROADS[`${from};${to}`];
    return road ? Response.json({ code: "Ok", routes: [{ distance: road[0], duration: road[1] }] }) : Response.json({ code: "NoRoute", routes: [] });
  }
  refused.push(`${request.method} ${url.host}`);
  return Response.json({ error: "Blocked on staging" }, { status: 503 });
}) as typeof fetch;

type StagingEnv = { SMART_QUOTE_STAGING?: string; OWNER_ACCESS_KEY?: string; STRIPE_SECRET_KEY?: string; RESEND_API_KEY?: string; TRACKING_STORE: KVNamespace; BESPOKE_QUOTE_COORDINATOR: DurableObjectNamespace; PHONE_TEST_SWITCHES: DurableObjectNamespace };
const switches = (env: StagingEnv, body?: unknown) =>
  env.PHONE_TEST_SWITCHES.get(env.PHONE_TEST_SWITCHES.idFromName("one")).fetch("https://switches/", body ? { method: "POST", body: JSON.stringify(body) } : {}).then((r) => r.json() as Promise<Switches>);

async function staging(action: string, b: Record<string, any>, env: StagingEnv): Promise<unknown> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const kv = env.TRACKING_STORE;
  if (action === "switches") return switches(env, Object.keys(b).length ? b : undefined);
  // The owner's own prices go in here privately, straight to this Worker's storage. They are never in the repository.
  if (action === "settings") {
    await kv.put(SETTINGS, JSON.stringify(b.settings));
    return { ok: true };
  }
  if (action === "refused") return { refused };
  if (action === "seed") {
    for (const [k, v] of Object.entries(b.entries as Record<string, string>)) if (k !== SETTINGS || !(await kv.get(k))) await kv.put(k, v);
    for (const record of b.enquiries) {
      await callCoordinator(env.BESPOKE_QUOTE_COORDINATOR, `quote:${record.reference}`, "create", { record });
      await writeBespokeIndexEntry(kv, record);
    }
    for (const job of b.jobs) await saveBookingJob(kv, job);
    for (const quote of b.quotes) await saveA2aQuoteRequest(kv, quote);
    for (const booking of b.shortNotice) await saveShortNoticeBooking(kv, booking);
    for (const k of (await kv.list({ prefix: "drive-charge-miss:" })).keys) await kv.delete(k.name); // not twice after a republish
    // Invented counts, made by the counter itself: 3 this week and 4 more this month.
    const waits: Promise<unknown>[] = [];
    for (const days of [0, 1, 3, 9, 12, 20, 25]) {
      noteDriveChargeMiss({ DRIVE_CHARGE_MONITOR_ENABLED: "1", TRACKING_STORE: kv }, { waitUntil: (p: Promise<unknown>) => void waits.push(p) }, "routing_failed", "airport", () => true, new Date(Date.now() - days * 86_400_000));
    }
    await Promise.all(waits);
    return { ok: true };
  }
  throw new Error("Unknown action");
}

export default {
  async fetch(request: Request, env: StagingEnv, ctx: ExecutionContext): Promise<Response> {
    if (env.SMART_QUOTE_STAGING !== "1" || env.STRIPE_SECRET_KEY || env.RESEND_API_KEY) return new Response("Staging is not set up safely.", { status: 503 });
    const url = new URL(request.url);
    if (url.pathname.startsWith("/staging/phone/")) {
      const headers = { ...corsHeaders(request.headers.get("Origin")), "cache-control": "no-store" };
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
      if (!env.OWNER_ACCESS_KEY || request.headers.get("X-Owner-Key") !== env.OWNER_ACCESS_KEY) return Response.json({ error: "Sign-in required" }, { status: 401, headers });
      try {
        return Response.json(await staging(url.pathname.slice(15), (await request.json()) as Record<string, unknown>, env), { headers });
      } catch (error) {
        return Response.json({ error: String(error) }, { status: 500, headers });
      }
    }
    const on = await switches(env);
    return worker.fetch(request, { ...env, OWNER_FARE_RECOMMENDATIONS: on.fares ? "1" : "0", DRIVE_CHARGE_MONITOR_ENABLED: on.counter ? "1" : "0" } as never, ctx);
  },
};
