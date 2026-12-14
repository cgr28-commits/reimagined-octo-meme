/**
 * POST /voice/website-link — "Send Website Link" phone tool (owner, 14 Dec 2026).
 *
 * When the phone receptionist can't get a caller a price (address can't be placed, the
 * WhatsApp form can't be sent, or the caller would rather do it themselves), she can send
 * our website quote page — only after the caller agrees. No price or quote is needed.
 *
 * Body (fonio may wrap it in parameters/args/data): { channel?, mobile?, email?, name?, pickup?, dropoff?,
 *   callerNumber ({{personNumber}}, set by fonio), numberSource?, confirmToken? } — see voice-recipient.ts.
 * - channel `whatsapp` (default when a mobile is given): the approved mat_call_followup template
 *   (it already carries the "Get my price" website button and works for callers who have
 *   never messaged us). It shares the after-call follow-up's once-a-day key, and marks the
 *   number so the after-call follow-up isn't sent as well.
 * - channel `email`: a short email with the same link.
 * Reply: { ok, sent, channel, say }. Never a text message (fonio Send SMS is off).
 *
 * Abuse limits (the /voice/* routes are only locked when VOICE_WEBHOOK_SECRET is set): each
 * WhatsApp number and each email address gets it at most once a day, and no more than
 * VOICE_WEBSITE_LINKS_PER_HOUR are sent in total each hour. Over the limit, nothing is sent and
 * Olivia reads out the website address instead.
 */
import { markVoiceLinkSent } from "./voice-followup";
import { sendCallFollowUpWhatsApp, type WhatsAppTemplateEnv } from "./whatsapp-templates";
import { checkVoiceRecipient, voiceWhatsAppMobile } from "./voice-recipient";
import { sendEmail, type WorkerEmailEnv } from "./worker-email";
import { VOICE_RECEIPT_CHECK_ASK, VOICE_RECEIPT_NOT_YET_SAY, VOICE_RECEIPT_THEN_HELP_ASK } from "../shared/voice-greeting";

export const VOICE_WEBSITE_URL = "https://www.myairporttaxini.co.uk/?src=call#quote";
export const VOICE_WEBSITE_LINKS_PER_HOUR = 20;
const SAY_WEBSITE_ALOUD = "You can go to myairporttaxini.co.uk for an instant price — it only takes a minute.";

type Env = WhatsAppTemplateEnv & WorkerEmailEnv & { TRACKING_STORE?: KVNamespace };

function reply(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function readInput(body: unknown): Record<string, unknown> {
  const root = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  for (const key of ["parameters", "args", "arguments", "data", "input"]) {
    const inner = root[key];
    if (inner && typeof inner === "object" && !Array.isArray(inner)) return { ...root, ...(inner as object) };
  }
  return root;
}

/** Ignore unfilled fonio placeholders such as "{{mobile}}". */
function field(input: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = String(input[key] ?? "").trim();
    if (value && !/^\{\{.*\}\}$/.test(value)) return value;
  }
  return "";
}

function linkChannel(raw: string, hasMobile: boolean, hasEmail: boolean): "whatsapp" | "email" {
  const value = raw.toLowerCase();
  if (value.includes("mail")) return "email";
  if (value.includes("whats") || value === "wa" || value.includes("text") || value === "sms") return "whatsapp";
  return !hasMobile && hasEmail ? "email" : "whatsapp";
}


function enquiryLabel(pickup: string, dropoff: string): string {
  const place = (s: string) => s.split(",")[0]!.trim().slice(0, 60);
  if (pickup && dropoff) return `a taxi from ${place(pickup)} to ${place(dropoff)}`;
  if (dropoff) return `a taxi to ${place(dropoff)}`;
  if (pickup) return `a taxi from ${place(pickup)}`;
  return "your transfer";
}

// Owner, 14 Dec 2026: check it arrived before explaining the next step (afterReceiptSay).
const SENT_WHATSAPP_SAY = `I've sent our website link to your WhatsApp. ${VOICE_RECEIPT_CHECK_ASK}`;
const SENT_EMAIL_SAY = `I've emailed you our website link. ${VOICE_RECEIPT_CHECK_ASK}`;
const RECEIPT = {
  receiptCheck: true,
  notYetSay: VOICE_RECEIPT_NOT_YET_SAY,
  afterReceiptSay: `Just open it, pop in your addresses and your fixed price comes straight up. ${VOICE_RECEIPT_THEN_HELP_ASK}`,
};

function londonDay(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(now);
}

/** Counts this send against the hourly cap; false when the cap is reached (nothing counted). */
async function takeHourlySlot(store: KVNamespace, now: Date): Promise<boolean> {
  const key = `voice:website-link:hour:${now.toISOString().slice(0, 13)}`;
  const used = Number((await store.get(key)) ?? 0) || 0;
  if (used >= VOICE_WEBSITE_LINKS_PER_HOUR) return false;
  await store.put(key, String(used + 1), { expirationTtl: 2 * 60 * 60 });
  return true;
}

export async function handleVoiceWebsiteLink(request: Request, env: Env, now = new Date()): Promise<Response> {
  const store = env.TRACKING_STORE;
  // No store means no limits can be kept: never send, just read the address out.
  if (!store) return reply({ ok: false, sent: false, say: SAY_WEBSITE_ALOUD });
  const input = readInput(await request.json().catch(() => null));
  const rawMobile = field(input, ["mobile", "phone", "whatsapp"]);
  const rawEmail = field(input, ["email"]).toLowerCase();
  const name = field(input, ["name", "customerName"]).slice(0, 40);
  const pickup = field(input, ["pickup"]).slice(0, 120);
  const dropoff = field(input, ["dropoff", "destination"]).slice(0, 120);
  const channel = linkChannel(field(input, ["channel", "sendVia", "preferredChannel"]), Boolean(rawMobile), Boolean(rawEmail));
  // Recipient checked here, not left to the receptionist: genuine caller ID or a confirmed read-back.
  const recipient = await checkVoiceRecipient(store, {
    channel,
    mobile: rawMobile,
    email: rawEmail,
    callerNumber: field(input, ["callerNumber"]),
    readBackAnswer: field(input, ["readBackAnswer"]),
    conversationId: field(input, ["conversationId"]),
    numberSource: field(input, ["numberSource"]),
    confirmToken: field(input, ["confirmToken"]),
  });
  if (!recipient.ok) return reply(recipient.reply);
  const to = recipient.mobile ?? "";
  const callerTo = voiceWhatsAppMobile(field(input, ["callerNumber"]));

  if (channel === "email") {
    const email = recipient.email!;
    const emailKey = `voice:website-link:email:${email}:${londonDay(now)}`;
    if (await store.get(emailKey)) {
      return reply({ ok: true, sent: true, channel: "email", alreadySentToday: true, say: SENT_EMAIL_SAY, ...RECEIPT });
    }
    if (!(await takeHourlySlot(store, now))) {
      console.log(JSON.stringify({ event: "voice_website_link_hourly_cap" }));
      return reply({ ok: false, sent: false, say: SAY_WEBSITE_ALOUD });
    }
    const first = name.split(/\s+/)[0] || "there";
    try {
      await sendEmail(env, {
        to: email,
        toName: name || undefined,
        subject: "Get your fixed price — My Airport Taxi NI",
        body: [
          `Hi ${first},`,
          "",
          "Thanks for calling My Airport Taxi NI. Get your fixed price online in under a minute here:",
          VOICE_WEBSITE_URL,
          "",
          "My Airport Taxi NI",
        ].join("\n"),
        htmlBody: `<p>Hi ${first},</p><p>Thanks for calling My Airport Taxi NI. Get your fixed price online in under a minute:</p><p><a href="${VOICE_WEBSITE_URL}">Get my price</a></p><p>My Airport Taxi NI</p>`,
        requireHtml: true,
        customerDelivery: true,
      });
    } catch (err) {
      console.log(JSON.stringify({ event: "voice_website_link_email_failed", error: err instanceof Error ? err.message : "email_failed" }));
      return reply({
        ok: false,
        sent: false,
        say: callerTo
          ? "I couldn't email that just now. Shall I send it on WhatsApp instead?"
          : `I couldn't email that just now. ${SAY_WEBSITE_ALOUD}`,
      });
    }
    await store.put(emailKey, now.toISOString(), { expirationTtl: 26 * 60 * 60 });
    if (callerTo) await markVoiceLinkSent(store, callerTo).catch(() => undefined);
    return reply({ ok: true, sent: true, channel: "email", say: SENT_EMAIL_SAY, ...RECEIPT });
  }

  const dayKey = londonDay(now);
  if (!(await takeHourlySlot(store, now))) {
    console.log(JSON.stringify({ event: "voice_website_link_hourly_cap" }));
    return reply({ ok: false, sent: false, say: SAY_WEBSITE_ALOUD });
  }
  const sent = await sendCallFollowUpWhatsApp(env, {
    mobile: to,
    customerName: name,
    enquiry: enquiryLabel(pickup, dropoff),
    dayKey,
  });
  if (sent.sent || sent.reason === "already_sent") {
    await markVoiceLinkSent(store, to).catch(() => undefined);
    return reply({ ok: true, sent: true, channel: "whatsapp", say: SENT_WHATSAPP_SAY, ...RECEIPT });
  }
  console.log(JSON.stringify({ event: "voice_website_link_failed", reason: sent.reason, phoneSuffix: to.slice(-4) }));
  return reply({
    ok: false,
    sent: false,
    whatsappFailed: true,
    say: "WhatsApp didn't go through just now. I can email the link instead, or you can go to myairporttaxini.co.uk for an instant price.",
  });
}
