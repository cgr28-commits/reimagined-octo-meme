/**
 * End to end through the WhatsApp webhook (19 Dec 2026): a pickup point asked for by booking
 * reference is given only to the number the booking was made with. Fictional customer only.
 */
import assert from "node:assert/strict";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import { savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { processWhatsAppWebhook } from "../workers/addresses/src/whatsapp-handlers";

class MemoryKV {
  map = new Map<string, string>();
  async get(key: string, type?: unknown) {
    const v = this.map.get(key);
    if (v == null) return /backfilled/i.test(key) ? "done" : null;
    return type === "json" || (typeof type === "object" && (type as { type?: string })?.type === "json") ? JSON.parse(v) : v;
  }
  async put(key: string, value: string) { this.map.set(key, String(value)); }
  async delete(key: string) { this.map.delete(key); }
  async list(options: { prefix?: string } = {}) {
    const keys = [...this.map.keys()].filter((k) => k.startsWith(options.prefix ?? ""));
    return { keys: keys.map((name) => ({ name })), list_complete: true, cursor: "" };
  }
}

const OWNER_OF_BOOKING = "447700900123";
const STRANGER = "447700900456";
const day = (n: number) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

const booking = {
  paymentReference: "TAAATEST900",
  customerReference: "MAT-0123",
  customerName: "Casey Example",
  customerEmail: "casey@example.com",
  mobileNumber: "07700 900123",
  status: "confirmed",
  pickupLabel: "Belfast International Airport",
  dropoffLabel: "12 Example Street, Lisburn BT28 1AA",
  isFromAirport: true,
  airportCode: "BFS",
  returnJourney: false,
  tripDate: day(5),
  tripTime: "14:35",
  airportAccessOption: "express",
  createdAt: new Date().toISOString(),
} as unknown as PaidBookingRecord;

let n = 0;
const inbound = (from: string, text: string) => ({
  object: "whatsapp_business_account",
  entry: [{ changes: [{ field: "messages", value: {
    messaging_product: "whatsapp",
    contacts: [{ wa_id: from, profile: { name: "Test" } }],
    messages: [{ id: `wamid.pickup${++n}`, from, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: text } }],
  } }] }],
});

async function main() {
  const store = new MemoryKV();
  await savePaidBookingRecord(store as unknown as KVNamespace, booking);
  const sent: { to: string; text: string }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (/\/messages$/.test(u) && typeof init?.body === "string") {
      const body = JSON.parse(init.body);
      sent.push({ to: body.to, text: JSON.stringify(body) });
      return new Response(JSON.stringify({ messages: [{ id: "wamid.out" }] }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const env = { TRACKING_STORE: store as unknown as KVNamespace, D360_API_KEY: "test-key", WHATSAPP_TEAM_NUMBER: "447549815538" };
  const ask = async (from: string, text: string) => {
    const before = sent.length;
    await processWhatsAppWebhook(inbound(from, text), env as never);
    return sent.slice(before).filter((m) => m.to === from).map((m) => m.text).join("\n");
  };
  try {
    const own = await ask(OWNER_OF_BOOKING, "Where do I get picked up? MAT-0123");
    assert.match(own, /Your airport pickup \(MAT-0123\)/, "the booking's own number gets the pickup point by reference");
    assert.match(own, /14:35/);
    console.log("OK  booking's own number + reference: pickup point given");

    const ownNoRef = await ask(OWNER_OF_BOOKING, "Where do I get picked up?");
    assert.match(ownNoRef, /Your airport pickup/, "the booking's own number gets it without a reference too");
    console.log("OK  booking's own number, no reference: pickup point given");

    const stranger = await ask(STRANGER, "Where do I get picked up? MAT-0123");
    assert.match(stranger, /couldn't find an upcoming airport pickup for MAT-0123/i, "another number is told nothing");
    assert.doesNotMatch(stranger, /14:35|Your airport pickup|Belfast International/, "no time or place leaks");
    console.log("OK  unrelated number + reference: nothing revealed");

    const strangerNoRef = await ask(STRANGER, "Where do I get picked up?");
    assert.doesNotMatch(strangerNoRef, /14:35|Your airport pickup/, "no booking for that number");
    console.log("OK  unrelated number, no reference: nothing revealed");
  } finally {
    globalThis.fetch = realFetch;
  }
  console.log("All pickup-by-reference checks passed.");
}

main().catch((error) => { console.error(error); process.exit(1); });
