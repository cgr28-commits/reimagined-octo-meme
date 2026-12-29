/**
 * The picture-card runner (Durable Object) order (20 Dec 2026): a message waiting to go always runs
 * before a driver picture is prepared, and preparing never sends anything.
 * Every person, booking and number is made up. WhatsApp is a stand-in; nothing is sent anywhere.
 *
 * Run: npx tsx scripts/check-whatsapp-card-runner.ts
 */
import assert from "node:assert/strict";
import { WhatsAppReplyRunner } from "../workers/addresses/src/whatsapp-reply-runner";
import { savePictureCardSettings } from "../workers/addresses/src/whatsapp-picture-card-settings";
import { TEMPLATE_CARD_JOB_KIND, TEMPLATE_CARD_PREPARE_JOB_KIND } from "../workers/addresses/src/whatsapp-template-card-queue";

const CUSTOMER = "447700900101"; // Alex Example
const REF = "MAT-0102-TEST";
const TOKEN = "tok-0102-example";

function memoryKv() {
  const data = new Map<string, string>();
  return {
    data,
    async get(key: string, type?: string) {
      const v = data.get(key);
      if (v == null) return null;
      return type === "json" ? JSON.parse(v) : v;
    },
    async getWithMetadata(key: string) {
      return { value: data.get(key) ?? null, metadata: null };
    },
    async put(key: string, value: string) {
      data.set(key, value);
    },
    async delete(key: string) {
      data.delete(key);
    },
    async list({ prefix }: { prefix: string }) {
      return { keys: [...data.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true, cursor: "" };
    },
  } as unknown as KVNamespace & { data: Map<string, string> };
}

/** Durable Object storage stand-in: keys in order, list with prefix/end/limit. */
function doStorage() {
  const data = new Map<string, unknown>();
  let alarm: number | null = null;
  return {
    data,
    async get(key: string) {
      return data.get(key);
    },
    async put(key: string, value: unknown) {
      data.set(key, value);
    },
    async delete(key: string) {
      return data.delete(key);
    },
    async list<T>({ prefix, end, limit }: { prefix: string; end?: string; limit?: number }) {
      const keys = [...data.keys()].filter((k) => k.startsWith(prefix) && (end === undefined || k < end)).sort();
      return new Map(keys.slice(0, limit ?? keys.length).map((k) => [k, data.get(k) as T]));
    },
    async getAlarm() {
      return alarm;
    },
    async setAlarm(t: number) {
      alarm = t;
    },
  };
}

async function main() {
  const store = memoryKv();
  await store.put(
    `booking:ref:${REF}`,
    JSON.stringify({
      paymentReference: REF,
      status: "confirmed",
      paymentMethod: "FULL_ONLINE",
      pickupLabel: "Belfast International Airport (BFS)",
      dropoffLabel: "14 Sample Road, Lisburn BT27 4ZZ",
      tripDate: "2027-02-10",
      tripTime: "04:15",
      flightNumber: "ZZ1234",
      mobileNumber: "07700 900101",
    }),
  );
  await store.put(
    `track:job:${TOKEN}`,
    JSON.stringify({ token: TOKEN, paymentReference: REF, pickupLabel: "Belfast International Airport (BFS)", dropoffLabel: "14 Sample Road, Lisburn BT27 4ZZ", tripDate: "2027-02-10", tripTime: "04:15", journeyLeg: "outbound" }),
  );
  await savePictureCardSettings(store, { mode: "on" });

  const posts: string[] = [];
  const uploads: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    const u = String(url);
    if (u.endsWith("/media")) {
      uploads.push(u);
      return Response.json({ id: `media-${uploads.length}` });
    }
    posts.push(u);
    return Response.json({ messages: [{ id: `wamid.${posts.length}` }] });
  }) as typeof fetch;

  const events: string[] = [];
  const realLog = console.log;
  console.log = (line: unknown) => {
    try {
      const e = JSON.parse(String(line)) as { event?: string; template?: string; kind?: string };
      if (e.event) events.push(`${e.event}:${e.template ?? e.kind ?? ""}`);
    } catch {
      /* not an event line */
    }
  };

  try {
    const storage = doStorage();
    const env = { TRACKING_STORE: store, D360_API_KEY: "test-key", OWNER_APPROVAL_WHATSAPP: "07700 900199" };
    const runner = new WhatsAppReplyRunner({ storage } as never, env as never);
    const source = { kind: "driver_arrived", trackingToken: TOKEN, paymentReference: REF, journeyLeg: "outbound" };

    // A picture is waiting to be prepared (queued earlier) when the driver taps "arrived".
    await storage.put(
      "job:zprep:000000000000001:a",
      JSON.stringify({ kind: TEMPLATE_CARD_PREPARE_JOB_KIND, to: CUSTOMER, cardKind: "driver_on_the_way", source: { ...source, kind: "driver_on_the_way" }, queuedAt: new Date().toISOString() }),
    );
    const markerKey = "whatsapp:tpl:mat_driver_arrived_airport:tok-0102-example";
    await store.put(markerKey, "card:claim-0102");
    await storage.put(
      `job:${Date.now().toString().padStart(15, "0")}:b`,
      JSON.stringify({
        kind: TEMPLATE_CARD_JOB_KIND,
        name: "mat_driver_arrived_airport",
        to: CUSTOMER,
        bodyParams: ["Alex", "Belfast International Airport"],
        markerKey,
        claim: "claim-0102",
        queuedAt: new Date().toISOString(),
        source,
      }),
    );
    await runner.alarm();
    assert.equal(events[0], "whatsapp_template_sent:mat_driver_arrived_airport", `the waiting message went first: ${events.join(", ")}`);
    assert.equal(posts.length, 1, "one message sent; preparing sends nothing");
    assert.ok(events.includes("whatsapp_template_card_prepared:driver_on_the_way"), "the queued picture was then prepared");
    assert.equal([...storage.data.keys()].filter((k) => k.startsWith("job:")).length, 0, "queue empty");
    realLog("OK  runner: a waiting message goes before any picture is prepared; preparing sends nothing");
    realLog("\n1 checks passed");
  } finally {
    globalThis.fetch = realFetch;
    console.log = realLog;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
