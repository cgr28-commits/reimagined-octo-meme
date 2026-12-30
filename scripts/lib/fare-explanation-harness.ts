/**
 * Runs the real quotation channels with fictional customers, for check-fare-explanation.ts and
 * build-fare-explanation-preview.tsx (issue #1390).
 *
 * Real: the website calculator, Quick Quotes, the WhatsApp assistant's webhook handler, the "Quote
 * saved" email and the phone quote endpoint. Stand-ins: storage (in memory), Google and road routing
 * (straight line × 1.3), and WhatsApp itself, which only records what would have been sent. Any other
 * outside call is refused, so nothing can be sent, charged or looked up.
 */
import { defaultOwnerPricingSettings, type OwnerPricingSettings } from "../../shared/owner-pricing-config";
import { FARE_EXPLANATION_SETTINGS_KEY, type FareExplanationSettings } from "../../shared/fare-explanation-settings";
import type { WhatsAppConversation, WhatsAppQuoteDraft } from "../../shared/whatsapp-quote-bot";
import { defaultProfitabilitySettings, type ProfitabilitySettings } from "../../src/lib/owner-profitability-settings";
import { saveOwnerPricingSettings } from "../../workers/addresses/src/owner-pricing-store";
import { processWhatsAppWebhook } from "../../workers/addresses/src/whatsapp-handlers";
import { fictionalCustomer } from "../fixtures/fictional-customers";

export const alex = fictionalCustomer(0); // Lisburn
export const casey = fictionalCustomer(1); // Bangor
export const robin = fictionalCustomer(2); // Belfast
export const morgan = fictionalCustomer(3); // Antrim
export const taylor = fictionalCustomer(4); // Newry
export const OWNER_PHONE = "07700 900999";

export const BFS = "Belfast International Airport, Airport Rd, Aldergrove BT29 4AB, UK";
export const DUB = "Dublin Airport (DUB), Dublin, Ireland";
export const DUBLIN_CITY = "1 Example Street, Dublin 2, Ireland";
export const CITY_HALL = "Belfast City Hall, Donegall Square N, Belfast BT1 5GS";

const PLACES = [
  // Public landmarks for check-belfast-dublin-ends.ts: places a customer names without a town or a postcode.
  { key: "belfast zoo", lat: 54.658, lng: -5.9423 }, // about 7 km north of Belfast City Hall
  { key: "grand opera house", lat: 54.595, lng: -5.9349 }, // central Belfast
  { key: "trinity college", lat: 53.3438, lng: -6.2546 }, // central Dublin
  { key: "swords castle", lat: 53.4597, lng: -6.2181 }, // about 13 km north of central Dublin
  { key: "dublin mountains", lat: 53.24, lng: -6.29 }, // about 12 km south of central Dublin
  { key: "belfast international", lat: 54.6575, lng: -6.2158 },
  { key: "city airport", lat: 54.6181, lng: -5.8725 },
  { key: "dublin airport", lat: 53.4264, lng: -6.2499 },
  { key: "dublin", lat: 53.3498, lng: -6.2603 },
  { key: "newry", lat: 54.1751, lng: -6.3402 },
  { key: "lisburn", lat: 54.5162, lng: -6.058 },
  { key: "bangor", lat: 54.6536, lng: -5.6689 },
  { key: "antrim", lat: 54.7173, lng: -6.2055 },
  // After the towns, so "Lisburn Civic Centre" is still found by its town: on its own the name says no town.
  { key: "civic centre", lat: 54.5097, lng: -6.0374 }, // in Lisburn
  { key: "belfast", lat: 54.5964, lng: -5.9302 },
];
const locate = (text: string) => PLACES.find((p) => text.toLowerCase().includes(p.key)) ?? PLACES[PLACES.length - 1]!;

/**
 * Made-up place ids the stand-in map knows, for check-belfast-dublin-ends.ts. Every other id is
 * answered as before (no position, so the address text is looked up instead).
 */
export const TEST_PLACE_IDS: Record<string, { lat: number; lng: number }> = {
  "test-place-belfast-centre": { lat: 54.5964, lng: -5.9301 },
  "test-place-dublin-centre": { lat: 53.3472, lng: -6.2592 },
};

function roadKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h)) * 1.3;
}
/** Passenger miles the calculator uses here, so a test can check the comparison is never longer. */
export function passengerMiles(from: string, to: string): number {
  return roadKm(locate(from), locate(to)) / 1.609344;
}

export function memoryKv(): KVNamespace & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    async get(key: string, type?: unknown) {
      const value = data.get(key);
      if (value == null) return /backfilled/i.test(key) ? "done" : null;
      return type === "json" || (typeof type === "object" && (type as { type?: string })?.type === "json") ? JSON.parse(value) : value;
    },
    async put(key: string, value: string) { data.set(key, String(value)); },
    async delete(key: string) { data.delete(key); },
    async list(options?: { prefix?: string }) {
      return { keys: [...data.keys()].filter((k) => k.startsWith(options?.prefix ?? "")).map((name) => ({ name })), list_complete: true, cursor: "" };
    },
    async getWithMetadata(key: string) { return { value: data.get(key) ?? null, metadata: null }; },
  } as unknown as KVNamespace & { data: Map<string, string> };
}

/** What WhatsApp would have been asked to send, newest last. */
export type SentMessage = { to: string; type: string; body: string; footer?: string; button?: string; url?: string; header?: boolean; raw: Record<string, unknown> };
export const outbox: SentMessage[] = [];
/** Next answers from WhatsApp: a status refuses, "network" gives no answer, "no-id" accepts without saying which message. Empty: accepted. */
export const whatsAppAnswers: Array<number | "network" | "no-id"> = [];
/** Every message request made to WhatsApp, accepted or not: a message tried twice is counted twice. */
export const whatsAppRequests: string[] = [];

export function installOutsideStandIns(): void {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const placeId = /places\.googleapis\.com\/v1\/places\/([^/?:]+)$/.exec(url.split("?")[0]!)?.[1];
    if (placeId && TEST_PLACE_IDS[decodeURIComponent(placeId)]) {
      const at = TEST_PLACE_IDS[decodeURIComponent(placeId)]!;
      return json({ id: placeId, location: { latitude: at.lat, longitude: at.lng } });
    }
    if (url.includes("places.googleapis.com")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { textQuery?: string; input?: string };
      const text = body.textQuery ?? body.input ?? "";
      const p = locate(text);
      return json({ places: [{ location: { latitude: p.lat, longitude: p.lng }, formattedAddress: text }], suggestions: [] });
    }
    if (url.includes("maps.googleapis.com")) {
      const address = new URL(url).searchParams.get("address") ?? "";
      const p = locate(address);
      return json({ status: "OK", results: [{ geometry: { location: { lat: p.lat, lng: p.lng } }, formatted_address: address }] });
    }
    if (url.includes("osrm") || url.includes("/route/v1/")) {
      const coords = [...url.matchAll(/(-?\d+\.\d+),(-?\d+\.\d+)/g)].map((m) => ({ lng: Number(m[1]), lat: Number(m[2]) }));
      const km = coords.length >= 2 ? roadKm(coords[0]!, coords[coords.length - 1]!) : 20;
      return json({ code: "Ok", routes: [{ distance: km * 1000, duration: (km / 70) * 3600 }] });
    }
    if (/360dialog\.io\/.*messages$|\/messages$/.test(url) && typeof init?.body === "string") {
      whatsAppRequests.push(init.body);
      const answer = whatsAppAnswers.shift();
      if (answer === "network") throw new Error("socket closed");
      if (answer === "no-id") return json({ messages: [] });
      if (typeof answer === "number") return json({ error: { message: "refused" } }, answer);
      const raw = JSON.parse(init.body) as {
        to: string;
        type: string;
        text?: { body?: string };
        interactive?: { type: string; header?: unknown; body?: { text?: string }; footer?: { text?: string }; action?: { parameters?: { display_text?: string; url?: string } } };
      };
      const interactive: Partial<NonNullable<typeof raw.interactive>> = raw.interactive ?? {};
      outbox.push({
        to: raw.to,
        type: raw.type === "interactive" ? interactive.type ?? "" : raw.type,
        body: raw.text?.body ?? interactive.body?.text ?? "",
        footer: interactive.footer?.text,
        button: interactive.action?.parameters?.display_text,
        url: interactive.action?.parameters?.url,
        header: Boolean(interactive.header),
        raw,
      });
      return json({ messages: [{ id: `wamid.out${outbox.length}` }] });
    }
    throw new Error(`Unexpected outside request: ${url.split("?")[0]}`);
  }) as typeof fetch;
}

export type Channels = Partial<Pick<FareExplanationSettings, "whatsapp" | "email" | "phone" | "whenAbove" | "dublin">>;

/** The calculator re-reads the owner's settings every 10 seconds: each new set-up starts after that. */
const realNow = Date.now.bind(Date);
let clockOffsetMs = 0;
Date.now = () => realNow() + clockOffsetMs;

/** The Worker's storage with the owner's pricing (drive-to-pickup charge optional) and the given switches. The meter
 * figure is shown either way unless a set-up says otherwise, so its wording can be checked; the owner's default leaves it out when our fare is higher. */
export async function channelEnv(channels: Channels, options: { driveCharge?: boolean; card?: "on" | "off"; /** 1 = double, the owner's holiday rule of 18 Dec 2026. */ holidayRate?: number; /** The holiday rules on the live site, read 29 Dec 2026: 10% from 14 to 31 Dec, 50% from Christmas Eve 6pm to 27 Dec 6am, 20% from New Year's Eve to 2 Jan 6am. */ liveHolidays?: boolean } = {}) {
  clockOffsetMs += 11_000;
  const store = memoryKv();
  const pricing: OwnerPricingSettings = structuredClone(defaultOwnerPricingSettings());
  (pricing as { profitability?: ProfitabilitySettings }).profitability = Object.assign(defaultProfitabilitySettings(), {
    positioningChargeEnabled: options.driveCharge === true,
    positioningFreeMiles: 20,
    positioningRatePerMileGbp: 0.5,
    positioningA2aEnabled: options.driveCharge === true,
    positioningA2aFreeMiles: 30,
    positioningA2aRatePerMileGbp: 0.25,
  });
  if (options.holidayRate != null) {
    pricing.specialDateFares = [["Christmas Eve", "12-24"], ["Christmas Day", "12-25"], ["New Year's Eve", "12-31"], ["New Year's Day", "01-01"]].map(([name, day]) => ({
      name: name!, enabled: true, start: `2026-${day}T00:00`, end: `2026-${day}T23:59`, annual: true, direction: "all" as const, venue: "", rate: options.holidayRate!,
    }));
  }
  if (options.liveHolidays) {
    pricing.christmas = { ...pricing.christmas, enabled: true, surchargeRate: 0.1, startMonthDay: "12-14", endMonthDay: "12-31" };
    pricing.specialDateFares = ([["New Year", "2026-12-31T00:00", "2027-01-02T06:00", 0.2], ["Christmas Eve to Boxing Day", "2026-12-24T18:00", "2026-12-27T06:00", 0.5]] as const)
      .map(([name, start, end, rate]) => ({ name, enabled: true, start, end, annual: true, direction: "all" as const, venue: "", rate }));
  }
  await saveOwnerPricingSettings(store, pricing);
  if (Object.keys(channels).length) {
    await store.put(FARE_EXPLANATION_SETTINGS_KEY, JSON.stringify({ whatsapp: "off", email: "off", phone: "off", whenAbove: "show", dublin: "show", ...channels }));
  }
  return {
    TRACKING_STORE: store,
    GOOGLE_PLACES_API_KEY: "test",
    D360_API_KEY: "test-key",
    WHATSAPP_QUOTE_CARD: options.card ?? "on",
    OWNER_APPROVAL_WHATSAPP: OWNER_PHONE,
    SITE_ORIGIN: "https://www.myairporttaxini.co.uk",
  };
}
export type ChannelEnv = Awaited<ReturnType<typeof channelEnv>>;

let messageNumber = 0;
/** Sends one customer message through the real webhook handler and returns what we would have replied. */
export async function customerSays(env: ChannelEnv, phone: string, text: string): Promise<SentMessage[]> {
  const before = outbox.length;
  await processWhatsAppWebhook(
    {
      object: "whatsapp_business_account",
      entry: [{ changes: [{ field: "messages", value: {
        messaging_product: "whatsapp",
        contacts: [{ wa_id: phone, profile: { name: "Alex Example" } }],
        messages: [{ id: `wamid.in${++messageNumber}`, from: phone, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: text } }],
      } }] }],
    },
    env as never,
  );
  return outbox.slice(before);
}

/** A summarised journey waiting for the customer's "yes", then the "yes": the real first quotation. */
export async function firstQuotation(env: ChannelEnv, phone: string, draft: WhatsAppQuoteDraft): Promise<SentMessage[]> {
  const conversation: WhatsAppConversation = {
    stage: "confirming",
    draft: { passengers: 2, suitcases: 2, returnJourney: false, ...draft },
    scheduleUpFront: true,
    updatedAt: new Date().toISOString(),
  };
  await env.TRACKING_STORE.put(`whatsapp:convo:${phone}`, JSON.stringify(conversation));
  return customerSays(env, phone, "yes");
}

export async function conversationOf(env: ChannelEnv, phone: string): Promise<WhatsAppConversation> {
  return (await env.TRACKING_STORE.get(`whatsapp:convo:${phone}`, "json")) as WhatsAppConversation;
}

export async function quoteRecordFor(env: ChannelEnv, url: string) {
  return (await env.TRACKING_STORE.get(`quick-quote:id:${new URL(url).searchParams.get("id")}`, "json")) as import("../../shared/quick-quote").QuickQuoteRecord;
}

/** The next 24 or 25 December, 31 December or 1 January at least `days` away. */
export function nextFestive(monthDay: "12-24" | "12-25" | "12-31" | "01-01", days = 5): string {
  for (let i = days; i < 400; i += 1) {
    const date = new Date(Date.now() + i * 86_400_000).toISOString().slice(0, 10);
    if (date.slice(5) === monthDay) return date;
  }
  throw new Error("no such date");
}
