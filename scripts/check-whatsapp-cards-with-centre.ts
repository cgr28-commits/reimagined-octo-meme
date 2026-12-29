/**
 * Picture cards (#1280) together with the WhatsApp Message Centre (#1281). Made-up data only.
 * Run: npx tsx scripts/check-whatsapp-cards-with-centre.ts
 */
import assert from "node:assert/strict";
import { sendBookingConfirmedWhatsApp } from "../workers/addresses/src/whatsapp-templates";
import { sendTemplateCardJob } from "../workers/addresses/src/whatsapp-template-cards";
import { savePictureCardSettings } from "../workers/addresses/src/whatsapp-picture-card-settings";
import { centreHistory, saveCentreSwitches, setEmergencyStop } from "../workers/addresses/src/whatsapp-message-centre";

const REF = "MAT-0101-TEST";
const BOOKING = { paymentReference: REF, status: "confirmed", mobileNumber: "07700 900101", pickupLabel: "14 Sample Road, Lisburn", dropoffLabel: "Belfast International Airport", tripDate: "2027-02-10", tripTime: "04:15", passengers: 2, suitcases: 1 };
const APPROVED = ["mat_booking_confirmed", "mat_booking_confirmed_v2"].map((name) => ({ name, status: "APPROVED", language: "en_GB" }));

function memoryKv() {
  const data = new Map<string, { value: string; metadata?: unknown }>();
  return {
    async get(k: string, t?: string) { const h = data.get(k); return h ? (t === "json" ? JSON.parse(h.value) : h.value) : null; },
    async getWithMetadata(k: string) { const h = data.get(k); return { value: h?.value ?? null, metadata: h?.metadata ?? null }; },
    async put(k: string, v: string, o?: { metadata?: unknown }) { data.set(k, { value: v, metadata: o?.metadata }); },
    async delete(k: string) { data.delete(k); },
    async list({ prefix }: { prefix: string }) { return { keys: [...data.entries()].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b)).map(([name, e]) => ({ name, metadata: e.metadata })), list_complete: true, cursor: "" }; },
  } as unknown as KVNamespace;
}
function runner() {
  const jobs: any[] = [];
  const storage = new Map<string, unknown>();
  const ns = {
    jobs,
    idFromName: (n: string) => n,
    get: () => ({
      async fetch(url: string, init: RequestInit = {}) {
        const path = new URL(url).pathname;
        if (path === "/centre/stop") {
          if (init.method === "POST") { storage.set("stop", JSON.parse(String(init.body))); return Response.json({ ok: true }); }
          return Response.json(storage.get("stop") ?? { on: false });
        }
        jobs.push(JSON.parse(String(init.body)));
        return new Response("queued", { status: 202 });
      },
    }),
  };
  return ns;
}
function whatsApp() {
  const posts: any[] = [];
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    if (String(url).includes("/configs/templates")) return Response.json({ waba_templates: APPROVED });
    if (String(url).endsWith("/media")) return Response.json({ id: "media-1" });
    posts.push(JSON.parse(String(init.body)));
    return Response.json({ messages: [{ id: `wamid.${posts.length}` }] });
  }) as unknown as typeof fetch;
  return { posts, fetchImpl };
}
const local = () => { const m = new Map<string, unknown>(); return { get: async (k: string) => m.get(k), put: async (k: string, v: unknown) => { m.set(k, v); }, delete: async (k: string) => m.delete(k) }; };
const confirm = { paymentReference: REF, customerReference: "MAT-0101", customerName: "Alex Example", mobile: "07700 900101", tripDate: BOOKING.tripDate, tripTime: BOOKING.tripTime, pickupLabel: BOOKING.pickupLabel, dropoffLabel: BOOKING.dropoffLabel, manageToken: "manage-0101" };

async function setUp() {
  const store = memoryKv();
  const r = runner();
  const env = { TRACKING_STORE: store, D360_API_KEY: "test-key", OWNER_APPROVAL_WHATSAPP: "07700 900199", WHATSAPP_REPLY_RUNNER: r };
  await store.put(`booking:ref:${REF}`, JSON.stringify(BOOKING));
  await savePictureCardSettings(store, { mode: "on" });
  return { store, env, r };
}

async function main() {
  // A card message sent by the runner appears in the Centre's history.
  let s = await setUp();
  let wa = whatsApp();
  await sendBookingConfirmedWhatsApp(s.env as never, confirm, wa.fetchImpl);
  const out = await sendTemplateCardJob(s.env as never, s.r.jobs[0], local(), { fetchImpl: wa.fetchImpl });
  assert.equal(out.header, "picture");
  const rows = await centreHistory(s.store, {});
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.name, "mat_booking_confirmed");
  console.log("OK  card messages are in the Message Centre history");

  // Emergency stop pressed between the trigger and the runner: not sent.
  s = await setUp();
  wa = whatsApp();
  await sendBookingConfirmedWhatsApp(s.env as never, confirm, wa.fetchImpl);
  await setEmergencyStop(s.env as never, { on: true, confirm: "STOP" });
  const stopped = await sendTemplateCardJob(s.env as never, s.r.jobs[0], local(), { fetchImpl: wa.fetchImpl });
  assert.equal(stopped.sent, false);
  assert.equal(wa.posts.length, 0);
  console.log("OK  emergency stop applies to card messages already queued");

  // Switched off in the Centre: never queued for a card.
  s = await setUp();
  wa = whatsApp();
  await saveCentreSwitches(s.store, { off: { mat_booking_confirmed: true }, confirmEssential: ["mat_booking_confirmed"] });
  const off = await sendBookingConfirmedWhatsApp(s.env as never, confirm, wa.fetchImpl);
  assert.equal(off.sent, false);
  assert.equal(s.r.jobs.length, 0);
  console.log("OK  a message switched off in the Centre is not queued for a card");
  console.log("\n3 checks passed");
}
main().catch((e) => { console.error(e); process.exit(1); });
