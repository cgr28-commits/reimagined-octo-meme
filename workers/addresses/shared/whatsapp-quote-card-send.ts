/**
 * Sends the WhatsApp quotation as one message: picture header, text and a "Book now" button.
 *
 * Rules this module keeps:
 * - One quotation, one message. The ordinary quotation may be sent instead only when WhatsApp
 *   answered with a refusal (so nothing was delivered) or nothing was sent at all. When a send
 *   fails without an answer, nobody can know whether it arrived, so nothing else is sent.
 * - A quotation with the festive fare comparison (#1416) or an offer (#1458) is asked for once in each form, and another
 *   form follows only a definite refusal. A server or gateway error, or an acceptance without a
 *   message id, is reported as unconfirmed: it is neither sent again nor called failed.
 * - A customer's picture is uploaded straight to WhatsApp and referred to by media id. It never
 *   has a web address and is not stored by us.
 * - Off by default. WHATSAPP_QUOTE_CARD="test" limits it to the numbers in
 *   WHATSAPP_QUOTE_CARD_TEST_NUMBERS (the owner's own phone); "on" is for everyone.
 */
import {
  D360_API_BASE,
  normalizeWhatsAppNumber,
  postWhatsAppMessage,
  resolveWhatsAppProvider,
  whatsAppRejected,
  whatsAppGraphBase,
  type WhatsAppCloudEnv,
} from "./whatsapp-cloud";
import {
  buildQuoteCardFacts,
  buildQuoteCardInteractive,
  buildQuoteCardMessageText,
  renderQuoteCardPng,
  withQuoteCardOffer,
  type QuoteCardMessageInput,
} from "./whatsapp-quote-card";

export type WhatsAppQuoteCardEnv = WhatsAppCloudEnv & {
  WHATSAPP_QUOTE_CARD?: string;
  WHATSAPP_QUOTE_CARD_TEST_NUMBERS?: string;
};
export type WhatsAppQuoteCardMode = "off" | "test" | "on";

const UPLOAD_TIMEOUT_MS = 6000;

export function whatsAppQuoteCardMode(env: WhatsAppQuoteCardEnv): WhatsAppQuoteCardMode {
  const raw = (env.WHATSAPP_QUOTE_CARD ?? "").trim().toLowerCase();
  return raw === "on" ? "on" : raw === "test" ? "test" : "off";
}

export function whatsAppQuoteCardEnabledFor(env: WhatsAppQuoteCardEnv, phone: string): boolean {
  const mode = whatsAppQuoteCardMode(env);
  if (mode === "on") return true;
  if (mode !== "test") return false;
  // "07700 900101", "+44 7700 900101" and "447700900101" are the same phone.
  const canonical = (value: string) => normalizeWhatsAppNumber(value).replace(/^0(?=7)/, "44");
  // Only a complete international mobile number counts (10–15 digits). A missing, empty or malformed
  // test number keeps picture quotations off for everyone (owner rule, 19 Dec 2026).
  const valid = (value: string) => /^[1-9]\d{9,14}$/.test(value);
  const target = canonical(phone);
  if (!valid(target)) return false;
  return (env.WHATSAPP_QUOTE_CARD_TEST_NUMBERS ?? "")
    .split(",")
    .map(canonical)
    .filter(valid)
    .includes(target);
}

/** Uploads a PNG to WhatsApp and returns its media id. Nothing here creates a web address. */
export async function uploadWhatsAppQuotePicture(
  env: WhatsAppQuoteCardEnv,
  png: Uint8Array,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; mediaId: string } | { ok: false; error: string }> {
  const provider = resolveWhatsAppProvider(env);
  let endpoint: string;
  let auth: Record<string, string>;
  if (provider === "360dialog") {
    endpoint = `${D360_API_BASE}/media`;
    auth = { "D360-API-KEY": env.D360_API_KEY!.trim() };
  } else if (provider === "meta") {
    endpoint = `${whatsAppGraphBase(env)}/${encodeURIComponent(env.WHATSAPP_PHONE_NUMBER_ID!.trim())}/media`;
    auth = { Authorization: `Bearer ${env.WHATSAPP_ACCESS_TOKEN!.trim()}` };
  } else {
    return { ok: false, error: "WhatsApp is not configured" };
  }
  const form = new FormData();
  form.append("messaging_product", "whatsapp");
  form.append("type", "image/png");
  form.append("file", new Blob([png as unknown as BlobPart], { type: "image/png" }), "quotation.png");
  try {
    const res = await fetchImpl(endpoint, { method: "POST", headers: auth, body: form, signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS) });
    const data = (await res.json().catch(() => null)) as { id?: string | number } | null;
    if (!res.ok || !data?.id) return { ok: false, error: `picture upload failed (HTTP ${res.status})` };
    return { ok: true, mediaId: String(data.id) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "picture upload failed" };
  }
}

export type WhatsAppQuoteCardResult = {
  sent: boolean;
  messageId?: string;
  /** What the delivered message carried above the text. */
  header: "picture" | "banner" | "none";
  /** True only when WhatsApp refused the message (or nothing was sent): the ordinary quotation may go instead. */
  safeToFallBack: boolean;
  /** The text that was sent, for the chat record. */
  body: string;
  error?: string;
  pictureError?: string;
  renderMs?: number;
  uploadMs?: number;
  pictureBytes?: number;
  /** The text carries the festive fare comparison (#1416), so no second message is needed for it. */
  fareComparison?: boolean;
  /** Festive quotations and offers only: it may have arrived, so nothing else may be sent and it is not a failure. */
  unconfirmed?: true;
};

/** A refusal WhatsApp actually answered with. A network failure has no "HTTP" in front of it. */
function refused(error: string | undefined): boolean {
  return /^HTTP \d{3}/.test(error ?? "");
}

export async function sendWhatsAppQuoteCard(
  env: WhatsAppQuoteCardEnv,
  to: string,
  input: QuoteCardMessageInput & {
    bookingUrl: string;
    staticBannerUrl?: string;
    /**
     * False where there is no processing allowance to draw a picture (the webhook's own request, which
     * Cloudflare may cap at 10 ms of processing): the same message then goes out with the brand banner.
     */
    picture?: boolean;
    /**
     * Other wording for the same message (the follow-up reminder, 20 Dec 2026). Given whether the
     * personal picture is above it; the picture, button and fallbacks are unchanged. Omitted: the
     * quotation's own wording.
     */
    messageText?: (withPicture: boolean) => { body: string; footer: string; button: string; fareComparison?: true };
  },
  fetchImpl: typeof fetch = fetch,
): Promise<WhatsAppQuoteCardResult> {
  const words = (withPicture: boolean) =>
    input.messageText ? input.messageText(withPicture) : buildQuoteCardMessageText(input, withPicture ? { withPicture: true } : {});
  const text = words(false);
  const result: WhatsAppQuoteCardResult = { sent: false, header: "none", safeToFallBack: true, body: text.body, ...(text.fareComparison ? { fareComparison: true } : {}) };

  let header: { mediaId: string } | { staticBannerUrl: string } | null = null;
  if (input.picture !== false) try {
    const started = Date.now();
    // The picture shows the comparison only when the text carries it too.
    const comparison = text.fareComparison ? input.fareComparison?.comparison ?? null : null;
    const png = await renderQuoteCardPng({ ...withQuoteCardOffer(buildQuoteCardFacts(input.journey, input.amountLabel, input.now), input.offer), ...(comparison ? { comparison } : {}) });
    result.renderMs = Date.now() - started;
    result.pictureBytes = png.length;
    const uploadStarted = Date.now();
    const upload = await uploadWhatsAppQuotePicture(env, png, fetchImpl);
    result.uploadMs = Date.now() - uploadStarted;
    if (upload.ok) {
      header = { mediaId: upload.mediaId };
      result.header = "picture";
    } else {
      result.pictureError = upload.error;
    }
  } catch (err) {
    result.pictureError = err instanceof Error ? err.message : "picture failed";
  }
  if (!header && input.staticBannerUrl) {
    header = { staticBannerUrl: input.staticBannerUrl };
    result.header = "banner";
  }

  const once = Boolean(input.fareComparison || input.offer);
  const isRefused = once ? whatsAppRejected : refused;
  // With the picture the text drops what the picture already shows; with the banner it carries everything.
  const pictureText = words(true);
  const send = (withHeader: typeof header) => {
    const words = withHeader && "mediaId" in withHeader ? pictureText : text;
    result.body = words.body;
    return postWhatsAppMessage(env, to, buildQuoteCardInteractive({ ...words, url: input.bookingUrl, header: withHeader }), fetchImpl, once ? 1 : undefined);
  };

  let outcome = await send(header);
  if (!outcome.sent && result.header === "picture" && isRefused(outcome.error) && input.staticBannerUrl) {
    // WhatsApp refused the message with the picture, so nothing was delivered: once more with the banner.
    result.pictureError = outcome.error;
    result.header = "banner";
    outcome = await send({ staticBannerUrl: input.staticBannerUrl });
  }
  if (once && (outcome.sent ? !outcome.messageId : !isRefused(outcome.error))) {
    return { ...result, safeToFallBack: false, unconfirmed: true, error: outcome.error ?? "accepted without a message id" };
  }
  if (outcome.sent) {
    return { ...result, sent: true, messageId: outcome.messageId, safeToFallBack: false };
  }
  return { ...result, header: "none", safeToFallBack: isRefused(outcome.error), error: outcome.error };
}
