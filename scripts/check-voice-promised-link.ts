/**
 * Phone line safety net (December 2026, fictional caller): Olivia said "I am sending the
 * booking link to your WhatsApp now" but never called Send Booking Link. When a call ends
 * with the link promised, the Worker sends that quote's link itself (once per quote), or
 * emails the owner if it can't.
 * Run: npx tsx scripts/check-voice-promised-link.ts
 */
import assert from "node:assert/strict";
import { handleVoiceCallEnded } from "../workers/addresses/src/voice-followup";
import { callerMobileForLink } from "../workers/addresses/src/voice-promised-link";

function memoryStore() {
  const kv = new Map<string, string>();
  return {
    kv,
    async get(key: string, type?: string) {
      const v = kv.get(key);
      return v == null ? null : type === "json" ? JSON.parse(v) : v;
    },
    async put(key: string, value: string) {
      kv.set(key, value);
    },
    async delete(key: string) {
      kv.delete(key);
    },
  };
}

const whatsapp: Array<Record<string, unknown>> = [];
const emails: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (url.pathname.endsWith("/v1/configs/templates")) {
    return Response.json({
      waba_templates: [
        { name: "mat_quote_link", status: "APPROVED", language: "en_GB" },
        { name: "mat_call_followup", status: "APPROVED", language: "en_GB" },
      ],
    });
  }
  if (url.pathname.endsWith("/messages")) {
    whatsapp.push(JSON.parse(String(init?.body)));
    return Response.json({ messages: [{ id: `m${whatsapp.length}` }] });
  }
  if (url.hostname === "api.resend.com") {
    emails.push(String(init?.body));
    return Response.json({ id: "e1" });
  }
  throw new Error(`Unexpected ${url.href}`);
}) as typeof fetch;

const call = (body: Record<string, unknown>) =>
  new Request("https://w/voice/call-ended", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });

const QUOTE = "7fdf521c40bc9c4b08cc98386594b793c1bede75d352f690";
const memo = {
  amountLabel: "£60",
  journeyLabel: "Belfast International Airport to 590 Antrim Road",
  whenLabel: "Fri 4 Dec at 23:59",
  heldFor: "2 hours",
  bookingUrl: `https://www.myairporttaxini.co.uk/book-quote/?id=${QUOTE}`,
};

async function main() {
  // Numbers WhatsApp can reach: UK and Irish mobiles, other countries with their code.
  assert.equal(callerMobileForLink("+353 83 000 0456"), "353830000456");
  assert.equal(callerMobileForLink("083 000 0456"), "353830000456");
  assert.equal(callerMobileForLink("07700 900123"), "447700900123");
  assert.equal(callerMobileForLink("+49 151 23456789"), "4915123456789");
  assert.equal(callerMobileForLink("028 9602 2952"), "", "UK landline");
  assert.equal(callerMobileForLink("+353 1 234 5678"), "", "Irish landline");
  assert.equal(callerMobileForLink(""), "");

  const t0 = new Date("2026-12-11T09:03:43Z");
  const env = (store: ReturnType<typeof memoryStore>) => ({
    TRACKING_STORE: store as unknown as KVNamespace,
    D360_API_KEY: "k",
    RESEND_API_KEY: "re_test",
  });

  // 1) A fictional call: link promised, never sent, Irish caller ID → sent after the call.
  {
    const store = memoryStore();
    store.kv.set(`voice:quote:${QUOTE}`, JSON.stringify(memo));
    const before = whatsapp.length;
    const r = await (
      await handleVoiceCallEnded(
        call({ fromNumber: "+353830000456", name: "Robin Sample", quoteId: QUOTE, bookingLinkSent: "yes", conversationId: "conv-test-0001" }),
        env(store),
        t0,
      )
    ).json();
    assert.equal(r.ok, true);
    assert.equal(whatsapp.length, before + 1, "the promised link is sent");
    const msg = whatsapp.at(-1)! as { to: string; template: { name: string } };
    assert.equal(msg.to, "353830000456");
    assert.equal(msg.template.name, "mat_quote_link");
    assert.match(JSON.stringify(msg), new RegExp(QUOTE), "the link for this quote");
    assert.match(JSON.stringify(msg), /£60/);
    const log = [...store.kv.entries()].find(([k]) => k.startsWith("voice:calls"))?.[1] ?? JSON.stringify([...store.kv.values()]);
    assert.match(log, /booking_link_sent_after_call/);

    // The same call reported twice (or the link already went during the call) → never sent twice.
    await handleVoiceCallEnded(
      call({ fromNumber: "+353830000456", name: "Robin Sample", quoteId: QUOTE, bookingLinkSent: "yes" }),
      env(store),
      t0,
    );
    assert.equal(whatsapp.length, before + 1, "de-duplicated per quote");
  }

  // 2) Promised but no mobile at all → the owner is emailed the details and the link.
  {
    const store = memoryStore();
    store.kv.set(`voice:quote:${QUOTE}`, JSON.stringify(memo));
    const before = whatsapp.length;
    const mails = emails.length;
    await handleVoiceCallEnded(call({ fromNumber: "", name: "Robin", quoteId: QUOTE, bookingLinkSent: "yes" }), env(store), t0);
    assert.equal(whatsapp.length, before, "nothing to send to");
    assert.equal(emails.length, mails + 1, "owner emailed");
    const mail = emails.at(-1)!;
    assert.match(mail, /booking link not sent/);
    assert.match(mail, /Robin/);
    assert.match(mail, /£60/);
    assert.match(mail, new RegExp(QUOTE));
  }

  // 3) Link not promised (caller only wanted a price) → nothing extra is sent.
  {
    const store = memoryStore();
    store.kv.set(`voice:quote:${QUOTE}`, JSON.stringify(memo));
    const before = whatsapp.length;
    const mails = emails.length;
    await handleVoiceCallEnded(call({ fromNumber: "+353830000456", quoteId: QUOTE }), env(store), t0);
    assert.ok(
      !whatsapp.slice(before).some((m) => (m as { template?: { name?: string } }).template?.name === "mat_quote_link"),
      "no quote link without a promise",
    );
    assert.equal(emails.length, mails);
  }

  // 4) Owner rule of 14 Dec 2026: only the caller's own caller ID, never a number spoken on the call,
  //    and nothing at all when the caller asked not to be contacted.
  {
    const store = memoryStore();
    store.kv.set(`voice:quote:${QUOTE}`, JSON.stringify(memo));
    const before = whatsapp.length;
    await handleVoiceCallEnded(
      call({ fromNumber: "", mobile: "07700 900104", name: "Robin", quoteId: QUOTE, bookingLinkSent: "yes" }),
      env(store),
      t0,
    );
    assert.ok(
      !whatsapp.slice(before).some((m) => (m as { template?: { name?: string } }).template?.name === "mat_quote_link"),
      "a number only spoken on the call is never sent to automatically",
    );
    const before2 = whatsapp.length;
    const mails = emails.length;
    await handleVoiceCallEnded(
      call({ fromNumber: "+353830000456", name: "Robin", quoteId: QUOTE, bookingLinkSent: "yes", doNotContact: "yes" }),
      env(store),
      t0,
    );
    assert.ok(
      !whatsapp.slice(before2).some((m) => (m as { template?: { name?: string } }).template?.name === "mat_quote_link"),
      "do not contact: nothing sent",
    );
    assert.equal(emails.length, mails, "do not contact: no owner email for a link either");
  }

  console.log("check-voice-promised-link: OK");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
