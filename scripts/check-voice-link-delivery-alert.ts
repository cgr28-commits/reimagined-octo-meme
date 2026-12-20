/**
 * Booking link not delivered → one immediate owner alert (owner, 14 Dec 2026), end to end with
 * no phone call: fonio's Send Booking Link and After Call requests are simulated, and the push
 * the owner's phone would receive is decrypted.
 */
import assert from "node:assert/strict";
import { b64urlEncode } from "../workers/addresses/src/web-push";
import { handleVoiceCallEnded } from "../workers/addresses/src/voice-followup";
import { handleVoiceSendLink } from "../workers/addresses/src/voice-quote";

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

/** The owner's phone: a real push subscription key pair that can decrypt what it receives. */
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
    return JSON.parse(new TextDecoder().decode(plain.slice(0, -1))) as { title: string; body: string; url: string };
  };
  return { keys, decrypt };
}

function kv() {
  const map = new Map<string, string>();
  return {
    map,
    get: async (k: string, type?: string) => {
      const v = map.get(k);
      return v == null ? null : type === "json" ? JSON.parse(v) : v;
    },
    put: async (k: string, v: string) => void map.set(k, v),
    delete: async (k: string) => void map.delete(k),
  } as any;
}


const T = new Date("2026-12-15T09:00:00Z");
const QUOTE = {
  amountLabel: "£289",
  journeyLabel: "Belfast International Airport to Dublin Airport",
  whenLabel: "Fri 18 Dec at 16:00",
  heldFor: "24 hours",
};

function newStore(phoneKeys: unknown) {
  const store = kv();
  store.map.set(
    "owner-push:subscriptions",
    JSON.stringify([{ endpoint: "https://web.push.apple.com/owner-phone-test", keys: phoneKeys, label: "Owner iPhone", createdAt: "2026-12-01T00:00:00Z" }]),
  );
  return store;
}

async function quote(store: any, id: string) {
  await store.put(`voice:quote:${id}`, JSON.stringify({ ...QUOTE, bookingUrl: `https://www.myairporttaxini.co.uk/book-quote/?id=${id}` }));
}

let whatsappWorks = false;
async function sendLink(store: any, body: Record<string, unknown>) {
  const env: Record<string, unknown> = { TRACKING_STORE: store, VOICE_ENABLE_BOOKING_TOOLS: "1" };
  if (whatsappWorks) env.D360_API_KEY = "test-key";
  const res = await handleVoiceSendLink(
    new Request("https://w/voice/send-link", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    env as never,
  );
  return (await res.json()) as Record<string, any>;
}

async function afterCall(store: any, body: Record<string, unknown>) {
  const res = await handleVoiceCallEnded(
    new Request("https://w/voice/call-ended", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    { TRACKING_STORE: store } as never,
    T,
  );
  return (await res.json()) as Record<string, any>;
}

async function main() {
  const phone = await ownerPhone();
  const pushes: Uint8Array[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://web.push.apple.com/")) {
      pushes.push(new Uint8Array(init!.body as ArrayBuffer));
      return new Response(null, { status: 201 });
    }
    if (url.includes("/v1/configs/templates")) {
      return Response.json({ waba_templates: [{ name: "mat_quote_link", status: "APPROVED", language: "en_GB" }] });
    }
    if (whatsappWorks && url.includes("/messages")) return Response.json({ messages: [{ id: "wamid.test" }] });
    return new Response("{}", { status: 404 });
  }) as typeof fetch;

  try {
    // 1) Caller accepted the link, WhatsApp failed, nothing else worked, call ended → one alert.
    {
      const store = newStore(phone.keys);
      const id = "a625ca2a04f27312a8acd96c8acf0d8d";
      await quote(store, id);
      const r = await sendLink(store, { quoteId: id, channel: "whatsapp", mobile: "07700900093", callerNumber: "+447700900093", conversationId: "call-1" });
      assert.equal(r.ok, false);
      assert.equal(r.whatsappFailed, true);
      const body = { fromNumber: "+447700900093", conversationId: "call-1", quoteId: id, bookingLinkSent: "no", pickup: "Belfast International Airport", destination: "Dublin Airport", name: "Sam" };
      let out = await afterCall(store, body);
      assert.equal(out.linkDeliveryAlerted, true);
      assert.equal(out.ownerAlerted, false, "the missed-quote alert is for calls with no price");
      assert.equal(pushes.length, 1);
      const n = await phone.decrypt(pushes[0]!);
      assert.equal(n.title, "Booking link not delivered — ring back 07700 900093");
      assert.match(n.body, /Sam, 07700 900093/);
      assert.match(n.body, /Belfast International Airport to Dublin Airport/);
      assert.match(n.body, /Fri 18 Dec at 16:00/);
      assert.match(n.body, /Quoted £289/);
      assert.match(n.body, /Why: WhatsApp didn't send/);
      console.log(`OK  link not delivered → "${n.title}" / "${n.body}"`);

      // fonio retries the After Call webhook → never a second alert for the same call.
      out = await afterCall(store, body);
      assert.equal(out.linkDeliveryAlerted, false);
      out = await afterCall(store, { ...body, conversationId: "call-1-retry" });
      assert.equal(out.linkDeliveryAlerted, false, "one alert per quote too");
      assert.equal(pushes.length, 1);
      console.log("OK  no duplicate alert for the same call or quote");
    }

    // 2) WhatsApp failed, then the alternative (a working send) succeeded → no alert.
    {
      const store = newStore(phone.keys);
      const id = "b625ca2a04f27312a8acd96c8acf0d8d";
      await quote(store, id);
      await sendLink(store, { quoteId: id, channel: "whatsapp", mobile: "07700900093", callerNumber: "+447700900093" });
      whatsappWorks = true;
      const ok = await sendLink(store, { quoteId: id, channel: "whatsapp", mobile: "07700900093", callerNumber: "+447700900093" });
      whatsappWorks = false;
      assert.equal(ok.ok, true);
      const before = pushes.length;
      const out = await afterCall(store, { fromNumber: "+447700900093", conversationId: "call-2", quoteId: id, bookingLinkSent: "yes", pickup: "Lisburn", destination: "Dublin Airport" });
      assert.equal(out.linkDeliveryAlerted, false);
      assert.equal(pushes.length, before);
      console.log("OK  no alert when another way got the link through");
    }

    // 3) A number that can't take WhatsApp and nothing else worked → alert with that reason.
    {
      const store = newStore(phone.keys);
      const id = "c625ca2a04f27312a8acd96c8acf0d8d";
      await quote(store, id);
      const r = await sendLink(store, { quoteId: id, channel: "whatsapp", mobile: "12345", callerNumber: "" });
      assert.equal(r.invalidMobile, true);
      const out = await afterCall(store, { fromNumber: "+447700900555", conversationId: "call-3", quoteId: id, pickup: "Newry", destination: "Belfast City Airport" });
      assert.equal(out.linkDeliveryAlerted, true);
      const n = await phone.decrypt(pushes[pushes.length - 1]!);
      assert.match(n.body, /Why: number given couldn't take WhatsApp/);
      console.log("OK  unusable number → alert");
    }

    // 4) Price only / declined the link / "I'll book later": Send Booking Link never called → no alert.
    //    A read-back still waiting for the caller's yes is not a failure either.
    {
      const store = newStore(phone.keys);
      const id = "d625ca2a04f27312a8acd96c8acf0d8d";
      await quote(store, id);
      const before = pushes.length;
      let out = await afterCall(store, { fromNumber: "+447700900666", conversationId: "call-4", quoteId: id, bookingLinkSent: "no", pickup: "Derry Airport", destination: "Europa Hotel", summary: "Got a price, will book later." });
      assert.equal(out.linkDeliveryAlerted, false);
      const id2 = "e625ca2a04f27312a8acd96c8acf0d8d";
      await quote(store, id2);
      const rb = await sendLink(store, { quoteId: id2, channel: "whatsapp", mobile: "07700900777", callerNumber: "" });
      assert.equal(rb.needsConfirmation, true);
      out = await afterCall(store, { fromNumber: "+447700900777", conversationId: "call-5", quoteId: id2, pickup: "Bangor", destination: "Belfast City Airport" });
      assert.equal(out.linkDeliveryAlerted, false);
      assert.equal(pushes.length, before);
      console.log("OK  no alert for price-only, declined or 'book later' calls, or a pending read-back");
    }
  } finally {
    globalThis.fetch = realFetch;
  }
  console.log("check-voice-link-delivery-alert: OK");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
