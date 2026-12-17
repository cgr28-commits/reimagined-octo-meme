/**
 * STAGING-ONLY entry for the owner's iPhone test of #1215 and #1217. Production uses src/index.ts and never loads
 * this file. The real Worker on real Cloudflare storage, with invented enquiries. Addresses and road routes come from
 * a made-up map and every other outbound request is refused: no email, WhatsApp, Stripe or diary.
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

const POINTS: Array<[RegExp, number, number]> = [
  [/city hall/i, 54.5966, -5.9301], [/armagh/i, 54.3503, -6.6528], [/croke park hotel/i, 53.3612, -6.2498], [/croke park/i, 53.3607, -6.2512],
  [/slieve donard/i, 54.2136, -5.8886], [/portrush/i, 55.2003, -6.6335], [/ardglass/i, 54.2606, -5.6062], [/bangor/i, 54.6653, -5.6689],
  [/lisburn/i, 54.5162, -6.058], [/newry/i, 54.1751, -6.3402], [/dublin airport/i, 53.4264, -6.2499], [/belfast international/i, 54.6575, -6.2158],
];
const refused: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input as RequestInfo, init);
  const url = new URL(request.url);
  if (url.hostname.endsWith("googleapis.com") && (url.hostname.startsWith("places.") || url.hostname.startsWith("maps."))) {
    const body = request.method === "POST" ? ((await request.json()) as { textQuery?: string; input?: string }) : {};
    const q = body.textQuery ?? body.input ?? url.searchParams.get("address") ?? "";
    const hit = POINTS.find(([re]) => re.test(q));
    if (!hit) return Response.json({ places: [], results: [], status: "ZERO_RESULTS" });
    return Response.json({ places: [{ id: "x", formattedAddress: q, location: { latitude: hit[1], longitude: hit[2] } }], results: [{ geometry: { location: { lat: hit[1], lng: hit[2] } } }], status: "OK" });
  }
  if (url.pathname.includes("/route/v1/driving/")) {
    const [a, b] = decodeURIComponent(url.pathname).split("/driving/")[1]!.split(";").map((p) => p.split(",").map(Number));
    // Ardglass: the drive from home can never be measured, to show what that looks like.
    if ([a, b].some((p) => Math.abs(p![1]! - 54.2606) < 1e-4) && [a, b].some((p) => Math.abs(p![1]! - 54.66598) < 1e-4)) return Response.json({ code: "NoRoute", routes: [] });
    const km = Math.hypot((a![1]! - b![1]!) * 111, (a![0]! - b![0]!) * 64) * 1.25;
    return Response.json({ code: "Ok", routes: [{ distance: km * 1000, duration: km * 50 }] });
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
  if (action === "refused") return { refused };
  if (action === "seed") {
    for (const [k, v] of Object.entries(b.entries as Record<string, string>)) await kv.put(k, v);
    for (const record of b.enquiries) {
      await callCoordinator(env.BESPOKE_QUOTE_COORDINATOR, `quote:${record.reference}`, "create", { record });
      await writeBespokeIndexEntry(kv, record);
    }
    for (const job of b.jobs) await saveBookingJob(kv, job);
    for (const quote of b.quotes) await saveA2aQuoteRequest(kv, quote);
    for (const booking of b.shortNotice) await saveShortNoticeBooking(kv, booking);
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
