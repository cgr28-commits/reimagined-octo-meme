/**
 * Booking protection: the owner's edit on the Driver page moves the booking's reserved time (independent audit
 * 18 Dec 2026, B1; fixed 19 Dec 2026). /driver/bookings/update changed a paid booking's date, time or addresses
 * and never told the reservation ledger: the old time stayed blocked and the new time could be sold to someone
 * else. It now behaves like the dashboard's owner edit: the edit is saved, the old time released, the new time
 * recorded (a changed address is measured again), a clash is saved and the owner alerted, and an edit made while
 * the ledger is unreachable is recovered before anyone else can book.
 *
 * Review of #1246 (19 Dec 2026): a changed address measured successfully holds the measured drive (the route lookup is
 * stubbed here), and while reservations are off no route lookup is made at all.
 *
 * Real ledger class, in-memory KV, the owner's phone decrypting the pushes it receives. Fictional bookings; no
 * network (route lookups fail, so a changed address falls back to the cautious estimate, except where a section stubs
 * the lookup).
 *
 * Run: npx tsx scripts/check-driver-page-edit-ledger.ts
 */
import assert from "node:assert/strict";
import { BookingReservations, reservationLedger } from "../workers/addresses/src/booking-reservations-do";
import { confirmPaid, reconcilePending, reserveForCheckout } from "../workers/addresses/src/booking-reservations-wiring";
import { handleDriverUpdateBookingRequest } from "../workers/addresses/src/driver-booking-handlers";
import { getPaidBookingRecord, savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { createTrackingJobFromBooking, findTrackingJobsByPaymentReference } from "../workers/addresses/src/tracking-store";
import { occupancyClaimsForBooking } from "../shared/booking-occupancy";
import { b64urlEncode } from "../workers/addresses/src/web-push";

let passed = 0;
const ok = (name: string) => {
  passed++;
  console.log(`OK  ${name}`);
};

// ── The owner's phone: a real push subscription that decrypts what it receives ─────────────────────
const enc = new TextEncoder();
async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, len: number) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, len * 8));
}
const cat = (...p: Uint8Array[]) => {
  const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0));
  let i = 0;
  for (const x of p) {
    o.set(x, i);
    i += x.length;
  }
  return o;
};
async function ownerPhone() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const keys = { p256dh: b64urlEncode(pub), auth: b64urlEncode(auth) };
  const decrypt = async (body: Uint8Array) => {
    const salt = body.slice(0, 16);
    const idlen = body[20]!;
    const serverPub = body.slice(21, 21 + idlen);
    const ciphertext = body.slice(21 + idlen);
    const serverKey = await crypto.subtle.importKey("raw", serverPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
    const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: serverKey }, pair.privateKey, 256));
    const ikm = await hkdf(auth, shared, cat(enc.encode("WebPush: info\0"), pub, serverPub), 32);
    const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
    const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
    const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
    const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, ciphertext));
    return JSON.parse(new TextDecoder().decode(plain.slice(0, -1))) as { title: string; body: string };
  };
  return { keys, decrypt };
}

const pushes: Uint8Array[] = [];
/** Route lookups attempted (Google place search, road router). */
let routeLookups = 0;
/** When set, the route lookup answers with this many minutes of driving (a stand-in for Google and the road router). */
let stubbedDriveMinutes: number | null = null;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith("https://web.push.apple.com/")) {
    pushes.push(new Uint8Array(await new Response(init?.body ?? null).arrayBuffer()));
    return new Response(null, { status: 201 });
  }
  if (/googleapis\.com|\/route\/v1\//.test(url)) routeLookups++;
  if (stubbedDriveMinutes !== null && url === "https://places.googleapis.com/v1/places:searchText") {
    return Response.json({ places: [{ location: { latitude: 54.5162, longitude: -6.058 } }] });
  }
  if (stubbedDriveMinutes !== null && url.includes("/route/v1/driving/")) {
    return Response.json({ code: "Ok", routes: [{ distance: 141_000, duration: stubbedDriveMinutes * 60 }] });
  }
  // Route lookups (a changed address is measured again): unavailable here, so the cautious estimate is used.
  return new Response(JSON.stringify({ error: "no network in this check" }), { status: 503 });
}) as typeof fetch;

// ── Stand-ins: the ledger's Durable Object (with an outage switch) and KV ──────────────────────────
function ledgerNamespace() {
  const storage = new Map<string, unknown>();
  let chain: Promise<unknown> = Promise.resolve();
  let alarm: number | null = null;
  const state = {
    storage: {
      async list<T>({ prefix }: { prefix: string }) {
        return new Map([...storage].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v) as T]));
      },
      async get<T>(key: string) {
        return storage.has(key) ? (structuredClone(storage.get(key)) as T) : undefined;
      },
      async put(entries: Record<string, unknown>) {
        for (const [k, v] of Object.entries(entries)) storage.set(k, structuredClone(v));
      },
      async delete(keys: string[]) {
        for (const k of keys) storage.delete(k);
      },
      async getAlarm() {
        return alarm;
      },
      async setAlarm(at: number) {
        alarm = at;
      },
    },
    blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
      const next = chain.then(fn, fn);
      chain = next.catch(() => undefined);
      return next;
    },
  };
  const instance = new BookingReservations(state as never, {});
  const ctl = { down: false };
  const ns = {
    idFromName: (n: string) => n,
    get: () => ({
      fetch: async (url: string, init: RequestInit) => {
        if (ctl.down) throw new Error("Durable Object unreachable (simulated outage)");
        return instance.fetch(new Request(url, init));
      },
    }),
  } as unknown as DurableObjectNamespace;
  return { ns, ctl, ledger: reservationLedger(ns) };
}
function memoryKv() {
  const data = new Map<string, string>();
  return {
    data,
    kv: {
      async get(key: string, type?: unknown) {
        const v = data.get(key);
        if (v == null) return null;
        const t = typeof type === "object" && type ? (type as { type?: string }).type : type;
        return t === "json" ? JSON.parse(v) : v;
      },
      async put(key: string, value: string) {
        data.set(key, value);
      },
      async delete(key: string) {
        data.delete(key);
      },
      async list(opts?: { prefix?: string; limit?: number }) {
        const keys = [...data.keys()].filter((k) => !opts?.prefix || k.startsWith(opts.prefix)).sort();
        const limit = opts?.limit ?? 1000;
        return { keys: keys.slice(0, limit).map((name) => ({ name })), list_complete: keys.length <= limit, cursor: "" };
      },
    } as unknown as KVNamespace,
  };
}

const quiet = () => undefined;
const DAY = (offset: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(Date.now() + offset * 86_400_000));
const D = DAY(30);
const hhmm = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(ms));
const OWNER_KEY = "owner-key-driver-page";

function paidBooking(ref: string, time: string, extra: Record<string, unknown> = {}) {
  return {
    paymentReference: ref,
    checkoutId: `chk_${ref}`,
    amount: 60,
    currency: "GBP",
    amountPaidLabel: "£60.00",
    customerName: "Test Customer",
    customerEmail: `${ref.toLowerCase()}@example.invalid`,
    mobileNumber: "07700900123",
    tripLabel: "Airport transfer",
    pickupLabel: "Lisburn BT28 1AA",
    dropoffLabel: "Belfast City Hall, Belfast BT1 5GS",
    tripDate: D,
    tripTime: time,
    returnJourney: false,
    returnDate: "",
    returnTime: "",
    flightNumber: "",
    passengers: 2,
    suitcases: 1,
    vehicle: "Standard Saloon (1–4 passengers)",
    routeDurationMinutes: 30,
    isAirportTrip: false,
    calendarEventIds: [],
    status: "confirmed",
    operationalStatus: "confirmed",
    paymentStatus: "paid",
    createdAt: new Date().toISOString(),
    ...extra,
  };
}

async function setup(mode = "enforce") {
  const { ns, ctl, ledger } = ledgerNamespace();
  const { kv, data } = memoryKv();
  const phone = await ownerPhone();
  data.set("owner-push:subscriptions", JSON.stringify([{ endpoint: "https://web.push.apple.com/owner-phone-test", keys: phone.keys, label: "Owner iPhone", createdAt: "2026-12-01T00:00:00Z" }]));
  const env = { TRACKING_STORE: kv, BOOKING_RESERVATIONS: ns, BOOKING_RESERVATIONS_MODE: mode, OWNER_ACCESS_KEY: OWNER_KEY, GOOGLE_PLACES_API_KEY: "test-key" };
  /** A booking paid at checkout (held, then confirmed), saved as the payment saves it, with its driver jobs. */
  const pay = async (b: ReturnType<typeof paidBooking>) => {
    const r = await reserveForCheckout(env as never, { booking: b as never, reference: `CK-${b.paymentReference}`, channel: "website" }, quiet);
    assert.ok(r.ok, `checkout for ${b.paymentReference}`);
    await confirmPaid(env as never, { booking: b as never, checkoutReference: `CK-${b.paymentReference}`, paymentReference: b.paymentReference }, quiet);
    await savePaidBookingRecord(kv, b as never);
    await createTrackingJobFromBooking(kv, b as never, b.paymentReference);
    return b;
  };
  const edit = async (token: string, changes: Record<string, unknown>) => {
    const res = await handleDriverUpdateBookingRequest(
      new Request("https://worker.example/driver/bookings/update", { method: "POST", headers: { "X-Driver-Key": OWNER_KEY, "Content-Type": "application/json" }, body: JSON.stringify({ token, ...changes }) }),
      env as never,
      null,
    );
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };
  const legToken = async (ref: string, leg: "outbound" | "return") => (await findTrackingJobsByPaymentReference(kv, ref)).find((j) => (j.journeyLeg ?? "outbound") === leg)!.token;
  const live = async (ref?: string) =>
    (await ledger.list(0, 9e15)).reservations.filter((r) => r.stage !== "released" && r.stage !== "invalidated" && (!ref || r.paymentReference === ref));
  const rival = async (time: string, extra: Record<string, unknown> = {}) =>
    (await reserveForCheckout(env as never, { booking: paidBooking(`RIVAL-${Math.random().toString(36).slice(2, 8)}`, time, extra) as never, reference: `CK-R-${Math.random().toString(36).slice(2, 8)}`, channel: "website" }, quiet)).ok;
  const alerts = async () => Promise.all(pushes.splice(0).map((p) => phone.decrypt(p)));
  return { env, kv, ctl, ledger, pay, edit, legToken, live, rival, alerts };
}

async function main() {
  // ── 1. A time change on the Driver page moves the reservation ──────────────────────────────────────
  {
    const t = await setup();
    const b = await t.pay(paidBooking("PAY-EDIT-1", "10:00"));
    const res = await t.edit(await t.legToken(b.paymentReference, "outbound"), { tripTime: "13:00" });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal((await getPaidBookingRecord(t.kv, b.paymentReference))?.tripTime, "13:00", "the booking moved");
    const mine = await t.live(b.paymentReference);
    assert.deepEqual(mine.map((r) => hhmm(r.startMs + 30 * 60_000)), ["13:00"], "the reservation moved with it: 13:00 held, 10:00 released");
    assert.equal(mine[0].stage, "confirmed");
    assert.equal(await t.rival("13:00"), false, "another customer is refused for the booking's new time");
    assert.equal(await t.rival("10:00"), true, "the old time is free again");
    ok("1. a time change on the Driver page releases the old time and holds the new one; a rival for the new time is refused");
  }

  // ── 2. Into a taken time: saved, flagged and the owner alerted (as the dashboard edit) ───────────
  {
    const t = await setup();
    const a = await t.pay(paidBooking("PAY-EDIT-A", "10:00"));
    await t.pay(paidBooking("PAY-EDIT-B", "16:00"));
    await t.alerts();
    const res = await t.edit(await t.legToken(a.paymentReference, "outbound"), { tripTime: "16:00" });
    assert.equal(res.status, 200, "the owner's edit is never refused");
    assert.equal((await getPaidBookingRecord(t.kv, a.paymentReference))?.tripTime, "16:00", "the edit is saved");
    const mine = await t.live(a.paymentReference);
    assert.equal(mine.length, 1);
    assert.equal(hhmm(mine[0].startMs + 30 * 60_000), "16:00");
    assert.ok(mine[0].conflict, "the clash is flagged on the moved booking");
    const sent = await t.alerts();
    assert.ok(sent.some((n) => n.title === "Check this booking's time" && n.body.includes("PAY-EDIT-A")), `owner alerted: ${JSON.stringify(sent)}`);
    ok("2. an edit into a taken time is saved, the clash flagged on the booking, and the owner's phone alerted");
  }

  // ── 3. A changed address: the road time is measured again (or cleared), and the hold follows ─────
  {
    const t = await setup();
    const b = await t.pay(paidBooking("PAY-EDIT-ADDR", "10:00", { routeDurationMinutes: 30 }));
    const res = await t.edit(await t.legToken(b.paymentReference, "outbound"), { dropoffLabel: "Dublin Airport, Dublin, Ireland" });
    assert.equal(res.status, 200);
    const saved = (await getPaidBookingRecord(t.kv, b.paymentReference))!;
    assert.equal(saved.dropoffLabel, "Dublin Airport, Dublin, Ireland");
    assert.equal(saved.routeDurationMinutes ?? null, null, "the old route's 30 minutes is not kept for the new address");
    const claim = occupancyClaimsForBooking(saved as never, { reference: saved.paymentReference })[0];
    assert.ok(claim.journeyMinutes > 30, "the cautious estimate for the new route is longer");
    const mine = await t.live(b.paymentReference);
    assert.equal(mine.length, 1);
    assert.deepEqual([mine[0].startMs, mine[0].endMs], [claim.startMs, claim.endMs], "the reservation now covers the new route's journey");
    ok("3. a changed address clears the old road time (re-measured when possible) and the reservation grows to the new journey");
  }

  // ── 4. A return-leg card moves only the return's reservation ─────────────────────────────────────
  {
    const t = await setup();
    const b = await t.pay(paidBooking("PAY-EDIT-RET", "09:00", { returnJourney: true, returnDate: DAY(33), returnTime: "18:00" }));
    const before = await t.live(b.paymentReference);
    assert.equal(before.length, 2);
    const res = await t.edit(await t.legToken(b.paymentReference, "return"), { tripDate: DAY(33), tripTime: "20:30" });
    assert.equal(res.status, 200);
    const saved = (await getPaidBookingRecord(t.kv, b.paymentReference))!;
    assert.deepEqual([saved.tripTime, saved.returnTime], ["09:00", "20:30"], "the outbound is untouched; the return moved");
    const times = (await t.live(b.paymentReference)).map((r) => hhmm(r.startMs + 30 * 60_000)).sort();
    assert.deepEqual(times, ["09:00", "20:30"], "the outbound hold stays; the return hold moved");
    assert.equal(await t.rival("20:30", { tripDate: DAY(33) }), false);
    ok("4. a return-leg edit moves only the return's reservation; the outbound keeps its time");
  }

  // ── 5. Ledger unreachable: the edit is saved and recovered before anyone else can book ───────────
  {
    const t = await setup();
    const b = await t.pay(paidBooking("PAY-EDIT-OUT", "10:00"));
    t.ctl.down = true;
    const res = await t.edit(await t.legToken(b.paymentReference, "outbound"), { tripTime: "14:00" });
    assert.equal(res.status, 200, "an owner edit never depends on the ledger");
    assert.ok([...(await (t.kv.list({ prefix: "reservations:reconcile:" }) as Promise<{ keys: Array<{ name: string }> }>)).keys].length >= 1, "the missed change is on the recovery list");
    assert.equal(await t.rival("14:00"), false, "while the ledger is still down, checkouts are refused");
    t.ctl.down = false;
    assert.equal(await reconcilePending(t.env as never, Date.now(), quiet), true);
    assert.deepEqual((await t.live(b.paymentReference)).map((r) => hhmm(r.startMs + 30 * 60_000)), ["14:00"]);
    assert.equal(await t.rival("14:00"), false, "once recovered, the new time is protected");
    ok("5. an edit made while the ledger is unreachable is saved, queued, and recovered before a rival can take the new time");
  }

  // ── 6. A changed address measured successfully: the booking and its reservation hold the measured drive ──
  {
    const t = await setup();
    const b = await t.pay(paidBooking("PAY-EDIT-MEAS", "10:00", { routeDurationMinutes: 30 }));
    stubbedDriveMinutes = 75;
    const res = await t.edit(await t.legToken(b.paymentReference, "outbound"), { dropoffLabel: "Dublin Airport, Dublin, Ireland" });
    stubbedDriveMinutes = null;
    assert.equal(res.status, 200, `${res.status} ${res.json.code ?? ""} ${res.json.error ?? ""}`);
    const saved = (await getPaidBookingRecord(t.kv, b.paymentReference))!;
    assert.equal(saved.routeDurationMinutes, 75, "the new route's measured road time is saved");
    const claim = occupancyClaimsForBooking(saved as never, { reference: saved.paymentReference })[0];
    assert.deepEqual([claim.durationSource, claim.journeyMinutes], ["stored", 75]);
    const mine = await t.live(b.paymentReference);
    assert.deepEqual(mine.map((r) => [r.stage, r.startMs, r.endMs]), [["confirmed", claim.startMs, claim.endMs]], "the reservation holds the measured 75-minute drive");
    ok("6. a changed address measured successfully: the measured road time is saved and the reservation holds exactly that drive");
  }

  // ── 7. Reservations off: no route lookup on the Driver page ──────────────────────────────────────
  {
    const t = await setup("off");
    const b = await t.pay(paidBooking("PAY-EDIT-OFF", "10:00", { routeDurationMinutes: 30 }));
    routeLookups = 0;
    const res = await t.edit(await t.legToken(b.paymentReference, "outbound"), { dropoffLabel: "Dublin Airport, Dublin, Ireland" });
    assert.equal(res.status, 200);
    assert.equal(routeLookups, 0, "no route lookup while reservations are off");
    const saved = (await getPaidBookingRecord(t.kv, b.paymentReference))!;
    assert.equal(saved.dropoffLabel, "Dublin Airport, Dublin, Ireland");
    assert.equal(saved.routeDurationMinutes ?? null, null, "the old route's road time is still not kept for the new address");
    ok("7. with reservations off, an address change on the Driver page makes no route lookup (the old road time is cleared)");
  }

  console.log(`\nAll Driver-page edit protection checks passed (${passed}). Fictional bookings; no network.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
