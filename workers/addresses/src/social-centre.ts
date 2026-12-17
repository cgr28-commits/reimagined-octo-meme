/**
 * Social Media Centre routes (Stage 2, owner only): /owner/social/*
 *
 * Inert (404) unless SOCIAL_CENTRE_ENABLED = "1". Nothing here can post to Facebook or Instagram: the publish
 * route always refuses. The read-only Facebook connection (Stage 3 Step 1) lives in social-facebook-read.ts, with
 * its own switch, and is reached from here by two GET routes only.
 *
 * Fares come from the same in-process quotation handler the website uses. It is given a read-only
 * view of storage, so checking a fare cannot record a quote, a booking or anything else.
 */
import { corsHeaders } from "../shared/google-places";
import { cleanFareRequest, SOCIAL_PUBLISHING_AVAILABLE, type ListedPrices, type SocialFare, type SocialFareRequest, type SocialPost } from "../shared/social-centre";
import { ESTATE_VEHICLE, EXECUTIVE_VEHICLE, MINIBUS_VEHICLE, SALOON_VEHICLE } from "../../../src/lib/vehicle-selection";
import { ownerAuthorized } from "./driver-auth";
import { mainQuoteRequestBody, priceWithMainQuoteTool, type MainQuoteEnv, type MainQuoteResult } from "./main-quote-pricing";
import { loadOwnerPricingOrDefault } from "./owner-pricing-handlers";
import { MAX_PHOTO_BYTES, SOCIAL_STORE, type SocialOp } from "./social-centre-do";
import { connectionWatchSummary, type ConnectionHealth } from "../shared/social-channels";
import { socialAlertAddress } from "./social-connection-watch";
import { facebookReadEnabled, readFacebookPosts, socialConnectionStatus, type FacebookReadEnv } from "./social-facebook-read";

export type SocialCentreEnv = FacebookReadEnv & {
  SOCIAL_CENTRE_ENABLED?: string;
  SOCIAL_CENTRE?: DurableObjectNamespace;
  TRACKING_STORE?: KVNamespace;
  OWNER_ACCESS_KEY?: string;
  DRIVER_ACCESS_KEY?: string;
  BOOKING_NOTIFICATION_EMAIL?: string;
  BOOKING_TO_EMAIL?: string;
};

export type SocialCentreDeps = {
  price: (request: SocialFareRequest) => Promise<MainQuoteResult>;
  listed: () => Promise<ListedPrices>;
  now: () => Date;
};

export const isSocialCentrePath = (path: string) => path === "/owner/social" || path.startsWith("/owner/social/");
export const socialCentreEnabled = (env: SocialCentreEnv) => env.SOCIAL_CENTRE_ENABLED?.trim() === "1";

/** Reads pass through; writes and deletes do nothing. */
export function readOnlyStore(store: KVNamespace | undefined): KVNamespace | undefined {
  if (!store) return undefined;
  return new Proxy(store, {
    get(target, key) {
      if (key === "put" || key === "delete") return async () => undefined;
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const VEHICLE = { saloon: SALOON_VEHICLE, estate: ESTATE_VEHICLE, business: EXECUTIVE_VEHICLE, minibus: MINIBUS_VEHICLE } as const;

/** Exactly the body the public quote card sends, with no owner credentials, so it prices as a customer sees it. */
export function socialQuoteBody(r: SocialFareRequest): Record<string, unknown> {
  return mainQuoteRequestBody({
    pickupAddress: r.from.address, dropoffAddress: r.to.address, airportCode: r.airportCode, ...(r.airportCode ? { fromAirport: r.fromAirport } : {}),
    returnJourney: r.returnJourney, outboundDate: r.date, outboundTime: r.time, returnDate: r.returnDate, returnTime: r.returnTime,
    passengers: r.passengers, suitcases: r.suitcases, vehicleType: VEHICLE[r.vehicle],
  });
}

export function socialCentreDeps(env: SocialCentreEnv): SocialCentreDeps {
  const quoteEnv = { ...env, TRACKING_STORE: readOnlyStore(env.TRACKING_STORE) };
  return {
    price: (r) => priceWithMainQuoteTool(socialQuoteBody(r), quoteEnv as MainQuoteEnv),
    listed: async () => {
      const { meetGreet } = await loadOwnerPricingOrDefault(quoteEnv);
      return { meetGreetGbp: [meetGreet.bfsGbp, meetGreet.bhdGbp, meetGreet.dubGbp] };
    },
    now: () => new Date(),
  };
}

/** Turn a website quotation into a fare that may be advertised, or say why it may not be. */
export function fareFromQuote(request: SocialFareRequest, quote: MainQuoteResult, checkedAt: string): { ok: true; fare: SocialFare } | { ok: false; error: string } {
  if (!quote.ok) return { ok: false, error: quote.message };
  // A one-off price for an empty journey is for one customer at one time, so it is never advertised.
  if (quote.payload.emptyRunSavingGbp !== undefined || quote.payload.emptyRunNormalAmountGbp !== undefined) return { ok: false, error: "The website is offering a one-off special price for that date, so it can’t be advertised. Choose another date or time." };
  const availability = quote.payload.ownerAvailability as { blocked?: boolean } | undefined;
  if (availability?.blocked) return { ok: false, error: "That date and time isn’t available to book. Choose another." };
  if (quote.vehicleType !== VEHICLE[request.vehicle]) return { ok: false, error: "The website would use a different vehicle for that many passengers and cases. Change the vehicle or the luggage." };
  return {
    ok: true,
    fare: {
      request, amountGbp: quote.amount, checkedAt, state: "current",
      ...(quote.nightWeekendSurchargeGbp !== undefined ? { nightWeekendGbp: quote.nightWeekendSurchargeGbp } : {}),
      ...(quote.airportFixedCostsGbp !== undefined ? { airportCostsGbp: quote.airportFixedCostsGbp } : {}),
    },
  };
}

/** Compare a stored fare with a fresh quotation. The advertised amount itself is never altered here. */
export async function recheckFare(fare: SocialFare, deps: SocialCentreDeps): Promise<SocialFare> {
  const checkedAt = deps.now().toISOString();
  const base = { ...fare, checkedAt, latestGbp: undefined, note: undefined };
  const clean = cleanFareRequest(fare.request, deps.now());
  if (!clean.ok) return { ...base, state: "unavailable", note: "The journey date has passed. Check a fare for a later date." };
  const r = fareFromQuote(clean.value, await deps.price(clean.value), checkedAt);
  if (!r.ok) return { ...base, state: "unavailable", note: r.error };
  return r.fare.amountGbp === fare.amountGbp ? { ...r.fare } : { ...base, state: "changed", latestGbp: r.fare.amountGbp };
}

function reply(body: unknown, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders(origin) } });
}

const ID = /^[a-f0-9]{12}$/;
const STEPS = ["submit", "approve", "send-back", "remove", "restore"] as const;

export async function handleSocialCentreRoute(request: Request, env: SocialCentreEnv, origin: string | null, deps: SocialCentreDeps = socialCentreDeps(env)): Promise<Response> {
  const send = (body: unknown, status = 200) => reply(body, status, origin);
  if (!socialCentreEnabled(env)) return send({ error: "Not found" }, 404);
  if (!ownerAuthorized(request, env as Parameters<typeof ownerAuthorized>[1])) return send({ error: "Unauthorized — owner access required." }, 401);
  if (!env.SOCIAL_CENTRE) return send({ error: "The Social Media Centre store isn’t connected." }, 503);

  const stub = env.SOCIAL_CENTRE.get(env.SOCIAL_CENTRE.idFromName(SOCIAL_STORE));
  const store = async (op: SocialOp): Promise<{ status: number; body: Record<string, any> }> => {
    const r = await stub.fetch("https://social-centre.invalid/", { method: "POST", body: JSON.stringify(op) });
    return { status: r.status, body: (await r.json()) as Record<string, any> };
  };
  const pass = async (op: SocialOp) => {
    const r = await store(op);
    return send(r.body, r.status);
  };

  const path = new URL(request.url).pathname.replace(/\/+$/, "").slice("/owner/social".length) || "/";
  if (request.method === "GET") {
    // Stage 3 Step 1: read-only Facebook connection (its own module, its own switch; never writes to Meta).
    // "watch" is the record left by the automatic check (social-connection-watch.ts). This route only reads it.
    if (path === "/connections") {
      const [channels, saved] = await Promise.all([socialConnectionStatus(env, deps.now()), store({ op: "health-get" })]);
      return send({ channels, watch: connectionWatchSummary(facebookReadEnabled(env), socialAlertAddress(env), (saved.body.health ?? null) as ConnectionHealth | null) });
    }
    if (path === "/facebook/posts") return send(await readFacebookPosts(env, deps.now()));
    if (path !== "/") return send({ error: "Not found" }, 404);
    const [r, listed] = await Promise.all([store({ op: "list" }), deps.listed()]);
    // "connection" is the automatic check's last finding, shown only while the read-only connection is switched on.
    // "publishing" stays as it was: there is no publishing connection and no publishing code.
    return send({ ...r.body, connection: facebookReadEnabled(env) ? (r.body.connection ?? null) : null, listed, publishing: { available: SOCIAL_PUBLISHING_AVAILABLE, facebookConnected: false, instagramConnected: false } }, r.status);
  }
  if (request.method !== "POST") return send({ error: "Method not allowed" }, 405);

  const raw = await request.text();
  if (raw.length > MAX_PHOTO_BYTES * 1.4) return send({ error: "That is too large." }, 413);
  let b: Record<string, any>;
  try {
    b = JSON.parse(raw || "{}");
  } catch {
    return send({ error: "Invalid JSON" }, 400);
  }
  if (!b || typeof b !== "object" || Array.isArray(b)) return send({ error: "Invalid JSON" }, 400);
  const fareId = b.fareId === null || (typeof b.fareId === "string" && ID.test(b.fareId)) ? (b.fareId as string | null) : undefined;
  const expectedVersion = Number(b.expectedVersion);

  if (path === "/fare") {
    const clean = cleanFareRequest(b, deps.now());
    if (!clean.ok) return send({ error: clean.error }, 422);
    const r = fareFromQuote(clean.value, await deps.price(clean.value), deps.now().toISOString());
    return r.ok ? pass({ op: "save-fare", fare: r.fare }) : send({ error: r.error }, 422);
  }
  if (path === "/posts") return pass({ op: "create", content: b.content, fareId: fareId ?? null, origin: b.origin === "idea" ? "idea" : "owner", listed: await deps.listed() });
  if (path === "/import") return pass({ op: "import", content: b.content, value: onPlatformValue(b.value), listed: await deps.listed() });
  if (path === "/settings") return pass({ op: "settings", settings: b.settings });
  if (path === "/photos") return pass({ op: "photo-add", label: String(b.label ?? ""), type: "image/jpeg", base64: String(b.base64 ?? "") });

  const photo = path.match(/^\/photos\/([a-f0-9]{12})\/(get|remove)$/);
  if (photo) return pass({ op: photo[2] === "get" ? "photo-get" : "photo-remove", id: photo[1] });

  const m = path.match(/^\/posts\/([a-f0-9]{12})\/([a-z-]+)$/);
  if (!m) return send({ error: "Not found" }, 404);
  const [, id, action] = m;
  if (action === "edit") return pass({ op: "edit", id, expectedVersion, content: b.content, ...(fareId !== undefined ? { fareId } : {}), listed: await deps.listed() });
  if (action === "duplicate") return pass({ op: "duplicate", id });
  if (action === "record") return pass({ op: "record", id, value: b.value === null ? null : onPlatformValue(b.value) });
  if (action === "recheck") {
    const r = await checkStoredFare(id);
    return send(r.body, r.status);
  }
  if (action === "publish") {
    // Stage 2 has no publishing code at all. The reasons are returned so the gate itself can be tested.
    const r = await store({ op: "blockers", id, listed: await deps.listed() });
    return r.status === 200 ? send({ error: "Publishing is switched off. Nothing was sent to Facebook.", blockers: r.body.blockers }, 403) : send(r.body, r.status);
  }
  const step = STEPS.find((s) => s === action);
  if (!step) return send({ error: "Not found" }, 404);
  if (step === "approve") {
    // A price is checked again at the moment of approval, so an out-of-date fare can't be approved.
    const r = await checkStoredFare(id);
    if (r.status !== 200) return send(r.body, r.status);
    const fare = (r.body.post as SocialPost | undefined)?.fare;
    if (fare && fare.state !== "current") return send({ error: fare.state === "changed" ? "The website’s fare has changed, so this post went back to drafts." : fare.note || "The fare could not be confirmed.", post: r.body.post }, 409);
  }
  return pass({ op: "step", id, step, expectedVersion, listed: await deps.listed() });

  async function checkStoredFare(postId: string): Promise<{ status: number; body: Record<string, any> }> {
    const all = await store({ op: "list" });
    const post = (all.body.posts as SocialPost[] | undefined)?.find((p) => p.id === postId);
    if (!post) return { status: 404, body: { error: "That post no longer exists." } };
    if (post.version !== expectedVersion) return { status: 409, body: { error: "This post changed since you opened it. Look at the latest version first." } };
    if (!post.fare) return { status: 200, body: { ok: true, post } };
    return store({ op: "fare-check", id: postId, expectedVersion, fare: await recheckFare(post.fare, deps) });
  }
}

function onPlatformValue(v: any): { state: "scheduled" | "published"; at: string; url?: string } {
  return { state: v?.state === "published" ? "published" : "scheduled", at: String(v?.at ?? ""), ...(typeof v?.url === "string" && v.url.trim() ? { url: v.url.trim() } : {}) };
}
