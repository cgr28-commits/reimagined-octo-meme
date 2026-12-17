/**
 * STAGING-ONLY entry for the quote-monitoring rehearsal. Production uses src/index.ts and never loads this file.
 * The real Worker on real Cloudflare storage. Address look-ups and road routes are answered here by a made-up
 * map; every other outbound request is refused and listed. /staging/sq/* (staging owner key) stores invented data.
 * The header X-Rehearsal-Fault makes one request see a failure: "home" (drive from home), "routes", "offers".
 */
import worker from "./index";
import { callCoordinator } from "./bespoke-quote-handlers";

export { BespokeQuoteCoordinator } from "./index";

const POINTS: Array<[RegExp, number, number]> = [
  [/city hall/i, 54.5966, -5.9301], [/armagh/i, 54.3503, -6.6528], [/croke park hotel/i, 53.3612, -6.2498], [/croke park/i, 53.3607, -6.2512],
  [/slieve donard/i, 54.2136, -5.8886], [/portrush/i, 55.2003, -6.6335], [/ardglass/i, 54.2606, -5.6062], [/bangor/i, 54.6653, -5.6689],
  [/lisburn/i, 54.5162, -6.058], [/larne/i, 54.8533, -5.8196], [/antrim/i, 54.7168, -6.2218], [/derry/i, 54.9976, -7.3194], [/cookstown/i, 54.6426, -6.7444], [/newry/i, 54.1751, -6.3402], [/dublin airport/i, 53.4264, -6.2499], [/belfast international/i, 54.6575, -6.2158],
];
let fault = "";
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
    if (fault === "routes") return new Response("down", { status: 503 });
    const [a, b] = decodeURIComponent(url.pathname).split("/driving/")[1]!.split(";").map((p) => p.split(",").map(Number));
    if (fault === "home" && [a, b].some((p) => Math.abs(p![1]! - 54.66598) < 1e-4)) return Response.json({ code: "NoRoute", routes: [] });
    const km = Math.hypot((a![1]! - b![1]!) * 111, (a![0]! - b![0]!) * 64) * 1.25;
    return Response.json({ code: "Ok", routes: [{ distance: km * 1000, duration: km * 50 }] });
  }
  refused.push(`${request.method} ${url.host}`);
  return Response.json({ error: "Blocked on staging" }, { status: 503 });
}) as typeof fetch;

type StagingEnv = { QUOTE_MONITORING_STAGING?: string; OWNER_ACCESS_KEY?: string; STRIPE_SECRET_KEY?: string; RESEND_API_KEY?: string; TRACKING_STORE: KVNamespace; BESPOKE_QUOTE_COORDINATOR: DurableObjectNamespace };
const brokenOffers = { prepare() { throw new Error("offers unreadable (rehearsal)"); }, async batch() { throw new Error("offers unreadable (rehearsal)"); } };

async function staging(action: string, b: Record<string, any>, env: StagingEnv): Promise<unknown> { // eslint-disable-line @typescript-eslint/no-explicit-any
  if (action === "put") {
    await Promise.all(Object.entries(b.entries as Record<string, string>).map(([k, v]) => env.TRACKING_STORE.put(k, v)));
    return { ok: true };
  }
  if (action === "enquiry") return callCoordinator(env.BESPOKE_QUOTE_COORDINATOR, `quote:${b.record.reference}`, "create", { record: b.record });
  if (action === "read-enquiry") return callCoordinator(env.BESPOKE_QUOTE_COORDINATOR, `quote:${b.reference}`, "get", {});
  if (action === "store") {
    const keys = (await env.TRACKING_STORE.list()).keys.map((k) => k.name).sort();
    return { values: Object.fromEntries(await Promise.all(keys.map(async (k) => [k, await env.TRACKING_STORE.get(k)]))) };
  }
  throw new Error("Unknown action");
}

export default {
  async fetch(request: Request, env: StagingEnv, ctx: ExecutionContext): Promise<Response> {
    if (env.QUOTE_MONITORING_STAGING !== "1" || env.STRIPE_SECRET_KEY || env.RESEND_API_KEY) return new Response("Staging is not set up safely.", { status: 503 });
    const url = new URL(request.url);
    if (url.pathname.startsWith("/staging/sq/")) {
      if (!env.OWNER_ACCESS_KEY || request.headers.get("X-Owner-Key") !== env.OWNER_ACCESS_KEY) return Response.json({ error: "no" }, { status: 401 });
      try {
        return Response.json(await staging(url.pathname.slice(12), (await request.json()) as Record<string, unknown>, env));
      } catch (error) {
        return Response.json({ error: String(error) }, { status: 500 });
      }
    }
    fault = request.headers.get("X-Rehearsal-Fault") ?? "";
    // "records": every watch-only write fails for this request.
    const failing = new Proxy(env.TRACKING_STORE, { get: (t, k) => {
      const f = (t as never as Record<PropertyKey, unknown>)[k];
      if (typeof f !== "function") return f;
      return (...a: unknown[]) => (k === "put" && String(a[0]).startsWith("smart-ops:") ? Promise.reject(new Error("down")) : (f as (...x: unknown[]) => unknown).apply(t, a));
    } });
    const inner = await worker.fetch(request, { ...env, ...(fault === "records" ? { TRACKING_STORE: failing } : {}), ...(fault === "offers" ? { DRIVER_DB: brokenOffers } : {}) } as never, ctx);
    const response = new Response(inner.body, inner);
    response.headers.set("X-Rehearsal-Round", (env as { ROUND?: string }).ROUND ?? "");
    response.headers.set("X-Rehearsal-Phase", (env as { PHASE?: string }).PHASE ?? "");
    response.headers.set("X-Rehearsal-Refused", refused.join(", "));
    return response;
  },
};
