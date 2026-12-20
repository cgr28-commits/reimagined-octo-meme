/**
 * Missed-quote owner alert, end to end, with no phone call.
 *
 * Simulates fonio's "After Call" request (POST /voice/call-ended) exactly as fonio sends it,
 * with an owner phone registered for push. The push the Worker sends is captured and decrypted
 * (as the phone would), so the test proves what the owner would actually see.
 */
import assert from "node:assert/strict";
import { b64urlEncode } from "../workers/addresses/src/web-push";
import { handleVoiceCallEnded } from "../workers/addresses/src/voice-followup";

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

async function afterCall(store: any, body: Record<string, unknown>) {
  const res = await handleVoiceCallEnded(
    new Request("https://w/voice/call-ended", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    { TRACKING_STORE: store } as never,
    new Date("2026-12-14T07:38:19Z"),
  );
  return (await res.json()) as Record<string, any>;
}

async function main() {
  const phone = await ownerPhone();
  const store = kv();
  store.map.set(
    "owner-push:subscriptions",
    JSON.stringify([{ endpoint: "https://web.push.apple.com/owner-phone-test", keys: phone.keys, label: "Owner iPhone", createdAt: "2026-12-01T00:00:00Z" }]),
  );
  // The owner switched "Phone calls" off: a missed quote still gets through.
  store.map.set("owner-push:prefs", JSON.stringify({ calls: false }));

  const sent: { url: string; body: Uint8Array }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://web.push.apple.com/")) {
      sent.push({ url, body: new Uint8Array(init!.body as ArrayBuffer) });
      return new Response(null, { status: 201 });
    }
    // The WhatsApp follow-up to the caller is out of scope here (templates are off in tests).
    return new Response("{}", { status: 404 });
  }) as typeof fetch;

  try {
    // 1) The 07:35 call on 14 Dec: address not found, caller hung up. fonio's After Call body.
    let out = await afterCall(store, {
      fromNumber: "+447700900093",
      conversationId: "c3c5079b-test",
      summary: "Caller requested a taxi quote, but repeated address-matching problems prevented a quote before they hung up.",
      followUpConsent: "no",
      bookingLinkSent: "no",
      existingBooking: "no",
      name: "{{name}}",
      pickup: "26 Brookdown Manor, BT67 9ZZ (caller also initially said Accolade; address not confirmed)",
      destination: "Dublin Airport",
      quoteId: "{{quoteId}}",
      bookingReference: "",
    });
    assert.equal(out.ok, true);
    assert.equal(out.ownerAlerted, true);
    assert.equal(sent.length, 1);
    const notice = await phone.decrypt(sent[0]!.body);
    assert.equal(notice.title, "No price given — ring back 07700 900093");
    assert.match(notice.body, /07700 900093/);
    assert.match(notice.body, /26 Brookdown Manor → Dublin Airport/);
    assert.match(notice.body, /Why: Caller requested a taxi quote, but repeated address-matching problems/);
    assert.ok(notice.body.length <= 220);
    console.log(`OK  missed quote → owner phone: "${notice.title}" / "${notice.body}"`);

    // 2) An Irish mobile, with the reason fonio extracts.
    out = await afterCall(store, {
      fromNumber: "+353830000456",
      conversationId: "8f97f2f0-test",
      summary: "Caller wanted a one-way taxi from Belfast International Airport to Dublin today.",
      bookingLinkSent: "no",
      existingBooking: "no",
      pickup: "Belfast International Airport",
      destination: "Dublin",
      quoteId: "",
      quoteFailReason: "Hung up while choosing Dublin Airport or Dublin city centre",
    });
    assert.equal(out.ownerAlerted, true);
    const notice2 = await phone.decrypt(sent[1]!.body);
    assert.equal(notice2.title, "No price given — ring back +353 83 000 0456");
    assert.match(notice2.body, /Belfast International Airport → Dublin/);
    assert.match(notice2.body, /Why: Hung up while choosing/);
    console.log(`OK  Irish number → "${notice2.title}"`);

    // 3) No alert when the call worked, was about a booking, or said nothing.
    const before = sent.length;
    for (const body of [
      { fromNumber: "+447700900123", pickup: "Europa Hotel", destination: "Dublin Airport", quoteId: "0af5148dabb0", bookingLinkSent: "no" },
      { fromNumber: "+447700900123", pickup: "Europa Hotel", destination: "Dublin Airport", quoteId: "", bookingLinkSent: "yes" },
      { fromNumber: "+447700900123", pickup: "", destination: "", existingBooking: "yes" },
      { fromNumber: "+447700900123", pickup: "{{pickup}}", destination: "{{destination}}" },
    ]) {
      out = await afterCall(store, body);
      assert.equal(out.ok, true);
      assert.equal(out.ownerAlerted, false);
    }
    assert.equal(sent.length, before);
    console.log("OK  no alert for priced calls, links sent, existing bookings or silent calls");

    // 4) Withheld number: still alerted, without a number to ring.
    out = await afterCall(store, { fromNumber: "", pickup: "Aghalee", destination: "Dublin Airport", quoteId: "", summary: "Address not found." });
    assert.equal(out.ownerAlerted, true);
    const notice3 = await phone.decrypt(sent[sent.length - 1]!.body);
    assert.equal(notice3.title, "No price given on a call");
    assert.match(notice3.body, /number withheld/);
    console.log("OK  withheld number → alert says 'number withheld'");
  } finally {
    globalThis.fetch = realFetch;
  }
  console.log("check-voice-missed-quote-alert: OK");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
