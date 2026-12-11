/**
 * Safety net for the phone line (11 Dec 2026, 09:00 call ending 1325): Olivia told the
 * caller "I am sending the booking link to your WhatsApp now" but never called Send
 * Booking Link, so nothing was sent. When a call ends with the booking link promised
 * (fonio's after-call flag) and a quote from this call, the Worker sends that quote's link
 * to the caller's WhatsApp itself. The WhatsApp template is de-duplicated per quote, so a
 * link that did go out during the call is never sent twice. If it still can't be sent
 * (no mobile, quote expired, WhatsApp refused), the owner is emailed the details instead.
 */
import { sendQuoteLinkWhatsApp, whatsAppRecipient, type WhatsAppTemplateEnv } from "./whatsapp-templates";
import { sendEmail, type WorkerEmailEnv } from "./worker-email";

/** Same key and shape as voice-quote.ts (kept separate to avoid an import cycle). */
const quoteMemoKey = (id: string) => `voice:quote:${id}`;
type QuoteMemo = { amountLabel: string; journeyLabel: string; whenLabel: string; heldFor: string; bookingUrl?: string };

/**
 * A caller's mobile WhatsApp can reach: UK 07…, Irish 08… (+353 8…), or another country's
 * number given with its code. UK landlines (01/02/03…) and withheld numbers give "".
 */
export function callerMobileForLink(raw: string): string {
  const digits = raw.replace(/[^\d+]/g, "");
  if (!digits) return "";
  if (/^(\+?44|0)7\d{9}$/.test(digits)) return whatsAppRecipient(digits);
  if (/^(\+?353|0)8[3-9]\d{7}$/.test(digits)) {
    return whatsAppRecipient(digits.startsWith("0") ? `+353${digits.slice(1)}` : digits);
  }
  if (/^(\+|00)(?!44)(?!353)[1-9]\d{7,14}$/.test(digits)) return whatsAppRecipient(digits.replace(/^00/, "+"));
  return "";
}

export type PromisedLinkResult = "sent" | "already_sent" | "no_mobile" | "no_quote" | "failed";

export async function sendPromisedQuoteLink(
  env: WhatsAppTemplateEnv & WorkerEmailEnv,
  store: KVNamespace,
  input: { quoteId: string; mobile: string; name?: string; conversationId?: string },
): Promise<PromisedLinkResult> {
  const quoteId = input.quoteId.trim();
  const memo = /^[a-f0-9]{16,64}$/i.test(quoteId) ? await store.get<QuoteMemo>(quoteMemoKey(quoteId), "json") : null;
  let result: PromisedLinkResult;
  if (!memo?.bookingUrl) result = "no_quote";
  else if (!input.mobile) result = "no_mobile";
  else {
    const sent = await sendQuoteLinkWhatsApp(env, {
      quoteId,
      customerName: input.name ?? "",
      mobile: input.mobile,
      journeyLabel: memo.journeyLabel,
      whenLabel: memo.whenLabel || "a date you choose",
      amountLabel: memo.amountLabel,
      heldFor: memo.heldFor,
    }).catch(() => ({ sent: false, reason: "error" as const }));
    result = sent.sent ? "sent" : sent.reason === "already_sent" ? "already_sent" : "failed";
  }
  console.log(JSON.stringify({ event: "voice_promised_link", result, phoneSuffix: input.mobile.slice(-4) }));

  if (result === "no_mobile" || result === "no_quote" || result === "failed") {
    // Couldn't send it ourselves: make sure the owner knows a customer is waiting for a link.
    const lines = [
      "Olivia told a caller their booking link was on its way, but it wasn't sent — and it couldn't be sent automatically after the call.",
      "",
      `Caller: ${input.name || "(name not given)"}`,
      `Mobile: ${input.mobile ? `+${input.mobile}` : "(not available — check the call in fonio)"}`,
      memo ? `Journey: ${memo.journeyLabel}${memo.whenLabel ? ` on ${memo.whenLabel}` : ""}` : "",
      memo ? `Price quoted: ${memo.amountLabel}` : "",
      memo?.bookingUrl ? `Booking link to send them: ${memo.bookingUrl}` : "The quote has expired — send a fresh quote.",
      input.conversationId ? `fonio conversation: ${input.conversationId}` : "",
      `Why: ${result === "no_mobile" ? "no mobile number to send to" : result === "no_quote" ? "quote not found or expired" : "WhatsApp refused the message"}`,
    ].filter((l) => l !== "");
    await sendEmail(env, {
      to: env.BOOKING_TO_EMAIL || "bookings@myairporttaxini.co.uk",
      subject: `Phone: booking link not sent — ${input.name || "caller"}${input.mobile ? ` (…${input.mobile.slice(-4)})` : ""}`,
      body: lines.join("\n"),
      preferWorkerProviders: true,
    }).catch(() => undefined);
  }
  return result;
}
