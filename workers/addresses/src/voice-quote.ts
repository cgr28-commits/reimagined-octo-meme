/**
 * POST /voice/quote — live fixed price for the phone assistant (fonio "API Request" tool).
 *
 * Same path as WhatsApp quotes: availability rules first, then the website pricing engine via
 * createPricedQuickQuote, which also stores a Quick Quote so the caller can be sent a booking
 * link (`/book-quote/?id=…` → existing Stripe Checkout via /payments). Never prices from the
 * request; never reveals surcharges; never collects cards. Answers fast (fonio waits ~5s).
 */
import { voiceQuoteDraft, voiceQuoteSay, type VoiceQuoteInput } from "../shared/voice-quote";
import {
  VOICE_BOOKING_AFTER_PAYMENT_SAY,
  VOICE_LINK_SENT_EMAIL_SAY,
  VOICE_LINK_SENT_WHATSAPP_SAY,
  VOICE_RECEIPT_CHECK_ASK,
  VOICE_RECEIPT_NOT_YET_SAY,
  VOICE_RECEIPT_THEN_HELP_ASK,
  VOICE_STAY_ON_LINE_ASK,
} from "../shared/voice-greeting";
import { whatsAppDraftToQuoteBody, whatsAppQuoteLinkHours, WHATSAPP_SHORT_NOTICE_LINK_HOURS } from "../shared/whatsapp-quote-bot";
import { resolveGooglePlaceDetails } from "../shared/google-places";
import { btDistrict, isVoiceOutOfAreaJourney, VOICE_OUT_OF_AREA_SAY } from "../shared/voice-service-area";
import { servedAirportFromPlaceId } from "../shared/served-airports";
import { parseHouseNumberPlaceId, withCallerHouseNumber } from "../shared/voice-address-guards";
import { createPricedQuickQuote } from "./quick-quote-handlers";
import { buildFestiveQuotationSpoken, buildPriceObjectionSpoken, explainQuickQuote, isFestiveQuotation } from "../shared/fare-explanation";
import { fareExplanationFigures } from "../shared/fare-explanation-settings";
import { readFareExplanationSettings } from "./fare-explanation";
import { fareExplanationEligibility } from "./fare-explanation-eligibility";
import { consumeQuickQuoteCreateQuota } from "./quick-quote-store";
import { checkWhatsAppAvailability, sendWhatsAppQuoteFormTo, type WhatsAppEnv } from "./whatsapp-handlers";
import { linkOutcome, sendQuoteLinkWhatsApp, tripWhen, type WhatsAppTemplateEnv } from "./whatsapp-templates";
import { markVoiceLinkSent } from "./voice-followup";
import { checkVoiceRecipient, cleanVoiceField, voiceWhatsAppMobile } from "./voice-recipient";
import { voiceBookingToolsEnabled, VOICE_BOOKING_TOOLS_DISABLED_SAY } from "../shared/voice-live-gates";
import { sendEmail, trySendResendOnlyCustomerEmail, type WorkerEmailEnv } from "./worker-email";
import { spokenAmountLabel, voiceLinkFor, VOICE_MEMO_TTL_SECONDS, voiceMemoKey, type VoiceLink, type VoiceQuoteMemo } from "./voice-offer";
import { atOfferPrice, checkPriceOffer, whatsAppOfferPermission } from "./price-offer";
import { anyOffer, offerDb } from "./promotional-offer";
import { readPromotionalOfferSettings } from "./promotional-offer-store";
import type { PromoEnv } from "./promo-store";
import { formatOfferPence, promotionalOfferDurationLabel, promotionalOfferMinutesFor } from "../shared/promotional-offer";
import { recordLinkDelivered, recordLinkDeliveryFailure, type LinkDeliveryFailureReason } from "./voice-link-delivery";

type Env = Omit<Parameters<typeof createPricedQuickQuote>[1], "TRACKING_STORE"> &
  WorkerEmailEnv &
  PromoEnv & {
    TRACKING_STORE?: KVNamespace;
    OWNER_APPROVAL_WHATSAPP?: string;
    GOOGLE_PLACES_API_KEY?: string;
    VOICE_ENABLE_BOOKING_TOOLS?: string;
  };

/** Ready-to-send text message with the booking link (fonio "Send SMS" backup to WhatsApp). */
function smsText(memo: VoiceQuoteMemo, bookingUrl: string): string {
  if (!memo.whenLabel) {
    // No date or time given on the call (not asked while no time-based surcharge is on).
    return `My Airport Taxi NI: your fixed price for ${memo.journeyLabel} is ${memo.amountLabel}, held for ${memo.heldFor}. Choose your date and time and book here: ${bookingUrl}`;
  }
  return `My Airport Taxi NI: your fixed price for ${memo.journeyLabel} on ${memo.whenLabel} is ${memo.amountLabel}, held for ${memo.heldFor}. Check your details and book here: ${bookingUrl}`;
}
const MEMO_TTL_SECONDS = VOICE_MEMO_TTL_SECONDS;
const memoKey = voiceMemoKey;

/** "BT74" from a formatted address, or null (Google sometimes leaves postalCode empty). */
function btPostcodeIn(address: string | undefined): string | null {
  const district = btDistrict(String(address ?? ""));
  return district == null ? null : `BT${district}`;
}

function placeName(label: string | undefined): string {
  return String(label ?? "").split(",")[0]!.trim();
}

const VOICE_QUOTES_PER_HOUR = 60;

function reply(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/** fonio may send the fields at the top level or wrapped (parameters / args / data). */
function readInput(body: unknown): VoiceQuoteInput {
  const root = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  for (const key of ["parameters", "args", "arguments", "data", "input"]) {
    const inner = root[key];
    if (inner && typeof inner === "object" && !Array.isArray(inner)) return { ...root, ...(inner as object) } as VoiceQuoteInput;
  }
  return root as VoiceQuoteInput;
}

/**
 * Resolve a confirmed Place ID to the customer-facing journey label.
 * Prefer displayAddress so hotel/business names are kept (Google's formattedAddress
 * is often street-only, e.g. "15 Hope Street" without the hotel name).
 */
async function resolveVoicePlaceLabel(
  env: Env,
  placeId: string,
  suggestionName?: string,
): Promise<{ label: string; formattedAddress: string; placeId: string; placeName: string | null; postalCode?: string | null } | null> {
  const id = placeId.trim();
  if (!id) return null;
  // Caller's own house number on a nearby place in the same street + postcode (owner, 14 Dec 2026):
  // price from the base place, but every label keeps the number the caller said and confirmed.
  const withNumber = parseHouseNumberPlaceId(id);
  if (withNumber) {
    const base = await resolveVoicePlaceLabel(env, withNumber.basePlaceId, suggestionName);
    if (!base) return null;
    return {
      ...base,
      label: withCallerHouseNumber(base.label, withNumber.houseNumber),
      formattedAddress: withCallerHouseNumber(base.formattedAddress, withNumber.houseNumber),
    };
  }
  const served = servedAirportFromPlaceId(id);
  if (served) {
    return {
      label: served.formattedAddress,
      formattedAddress: served.formattedAddress,
      placeId: served.placeId,
      placeName: served.name,
    };
  }
  const key = env.GOOGLE_PLACES_API_KEY?.trim();
  if (!key) return null;
  const details = await resolveGooglePlaceDetails(key, id, "A2A", undefined, undefined, suggestionName);
  if (!details?.formattedAddress) return null;
  const label = (details.displayAddress || details.formattedAddress).trim();
  return {
    label,
    formattedAddress: details.formattedAddress,
    placeId: details.placeId,
    placeName: details.placeName,
    postalCode: details.postalCode ?? null,
  };
}

/** "24 hours", or "30 minutes" for a pickup less than a day away: the owner's length for this journey. */
async function offerLasts(env: PromoEnv, draft: { outboundDate?: string; outboundTime?: string }): Promise<string> {
  const { minutes } = await readPromotionalOfferSettings(offerDb(env)!);
  return promotionalOfferDurationLabel(promotionalOfferMinutesFor({ now: new Date(), minutes, pickupDate: draft.outboundDate ?? "", pickupTime: draft.outboundTime ?? "" }));
}

export async function handleVoiceQuote(request: Request, env: Env): Promise<Response> {
  const store = env.TRACKING_STORE;
  if (!store) {
    return reply({
      ok: false,
      toolFailed: true,
      say: "I'm sorry — I can't get a price right now. Can I take your name and mobile so the team can text you back?",
    }, 503);
  }

  const body = await request.json().catch(() => null);
  const input = readInput(body);
  const pickupPlaceId = String(input.pickupPlaceId ?? "").trim();
  const dropoffPlaceId = String(input.dropoffPlaceId ?? "").trim();

  // Prefer verified Google / catalogue places when Fonio already confirmed them.
  // Use display labels (hotel name + street) so /book-quote shows the venue, not street alone.
  let pickupText = String(input.pickup ?? "").trim();
  let dropoffText = String(input.dropoff ?? "").trim();
  let resolvedPickupPlaceId = pickupPlaceId;
  let resolvedDropoffPlaceId = dropoffPlaceId;
  // Postcodes Google gave for the confirmed places, for the out-of-area check below.
  let pickupPostalCode: string | null = null;
  let dropoffPostalCode: string | null = null;
  if (pickupPlaceId) {
    const resolved = await resolveVoicePlaceLabel(env, pickupPlaceId, pickupText || undefined);
    if (resolved) {
      pickupText = resolved.label;
      resolvedPickupPlaceId = resolved.placeId;
      pickupPostalCode = resolved.postalCode ?? btPostcodeIn(resolved.formattedAddress);
    }
  }
  if (dropoffPlaceId) {
    const resolved = await resolveVoicePlaceLabel(env, dropoffPlaceId, dropoffText || undefined);
    if (resolved) {
      dropoffText = resolved.label;
      resolvedDropoffPlaceId = resolved.placeId;
      dropoffPostalCode = resolved.postalCode ?? btPostcodeIn(resolved.formattedAddress);
    }
  }

  // Owner decision (15 Nov 2026): the phone always asks the date and pickup time.
  const checked = voiceQuoteDraft(
    { ...input, pickup: pickupText || input.pickup, dropoff: dropoffText || input.dropoff },
    new Date(),
    { scheduleUpFront: true },
  );
  if (!checked.ok) {
    return reply({
      ok: false,
      missing: checked.missing,
      ...(checked.askNext ? { askNext: checked.askNext } : {}),
      say: checked.say,
    });
  }
  const draft = checked.draft;

  // Owner decision (27 Dec 2026, phone only): no price when the home / hotel end is in Fermanagh,
  // Tyrone or the Derry / Mid-Ulster west. The drive out from our base isn't in the fare, so the
  // owner prices these himself: Olivia takes the details and the after-call alert asks him to ring back.
  if (
    isVoiceOutOfAreaJourney({
      pickupAddress: draft.pickupAddress ?? "",
      dropoffAddress: draft.dropoffAddress ?? "",
      airportCode: draft.airportCode,
      fromAirport: draft.fromAirport,
      pickupPostalCode,
      dropoffPostalCode,
    })
  ) {
    console.log(JSON.stringify({ event: "voice_quote_out_of_area" }));
    // quoteOutcome is for fonio's After Call quote_outcome field: the call's own record of the answer.
    return reply({ ok: false, outOfArea: true, quoteOutcome: "out_of_area", takeDetailsForCallback: true, say: VOICE_OUT_OF_AREA_SAY });
  }

  if ((await consumeQuickQuoteCreateQuota(store, "voice:fonio", VOICE_QUOTES_PER_HOUR)) === "limited") {
    return reply({
      ok: false,
      say: "I've given a lot of prices just now. Can I take your name and mobile so the team can text you the price?",
    });
  }

  // Owner decision (15 Nov 2026): never turn a caller away ("too soon", "closed", "fully booked").
  // Always price and send the booking link; the website applies the dashboard availability
  // settings (request + payment held for the owner to accept, released if not accepted).
  const availability = await checkWhatsAppAvailability(draft, store);
  const requestOnly = !availability.ok || availability.requestOnly;

  const quoteBody = {
    ...whatsAppDraftToQuoteBody(draft),
    ...(resolvedPickupPlaceId ? { pickupPlaceId: resolvedPickupPlaceId } : {}),
    ...(resolvedDropoffPlaceId ? { dropoffPlaceId: resolvedDropoffPlaceId } : {}),
  };
  // The owner's offer (#1458): the WhatsApp switches decide for the phone too. Owner only: his own caller ID.
  const offerEnv = { ...env, TRACKING_STORE: store };
  const callerPhone = voiceWhatsAppMobile((input as Record<string, unknown>).callerNumber);
  const offering = !requestOnly && anyOffer(await whatsAppOfferPermission(offerEnv, callerPhone));
  const priced = await createPricedQuickQuote(
    quoteBody,
    { ...env, TRACKING_STORE: store },
    { createdByOwner: false, ...(offering ? { withOfferPricing: true } : {}) },
  );
  if (!priced.ok) {
    return reply({
      ok: false,
      needsClearerAddress: true,
      say: "I couldn't quite place that journey. Could you confirm the hotel or street name, or a postcode?",
    });
  }

  const amount = priced.record.quotedAmount;
  const linkHours = whatsAppQuoteLinkHours(draft);
  const shortNotice = linkHours === WHATSAPP_SHORT_NOTICE_LINK_HOURS;
  const memo: VoiceQuoteMemo = {
    amountLabel: priced.record.quotedAmountLabel,
    journeyLabel: `${placeName(draft.pickupAddress)} to ${placeName(draft.dropoffAddress)}${draft.returnJourney ? " (return)" : ""}`,
    whenLabel: tripWhen(draft.outboundDate, draft.outboundTime),
    heldFor: `${linkHours} hours`,
    bookingUrl: priced.bookingUrl,
  };
  const checkedOffer = priced.offerPricing ? await checkPriceOffer(offerEnv, priced.record, {}, callerPhone, new Date(), { pricing: priced.offerPricing }) : null;
  const offer = checkedOffer?.ok ? checkedOffer : null;
  if (offer) {
    memo.offer = { amounts: offer.amounts, journeyKey: offer.identity.journeyKey, placeKey: offer.identity.placeKey, belfastDublin: offer.belfastDublin, noticeHours: offer.noticeHours };
  }
  /** The quotation as the caller hears it: at the offer's price when there is one. */
  const told = offer ? atOfferPrice(priced.record, offer.amounts) : priced.record;
  await store.put(memoKey(priced.record.id), JSON.stringify(memo), { expirationTtl: MEMO_TTL_SECONDS });
  // Fare explanation (#1390; off unless the owner switched it on). Off: the reply is exactly as before.
  const settings = await readFareExplanationSettings(store);
  // A journey the owner confirms first (or that could not be checked) keeps today's answer.
  const eligible = settings.phone === "on" && !requestOnly ? await fareExplanationEligibility(env, store, priced.record) : null;
  const explaining = eligible?.ok ? { basis: eligible.basis, ...fareExplanationFigures(settings) } : null;
  const objection = explaining ? explainQuickQuote(told, "price_objection", explaining) : null;
  const festive = explaining && isFestiveQuotation(priced.record.journey) ? explainQuickQuote(told, "festive_quotation", explaining) : null;
  return reply({
    ok: true,
    quoteId: priced.record.id,
    price: told.quotedAmountLabel,
    priceGbp: told.quotedAmount,
    ...(offer ? { offer: true, offerPercent: offer.amounts.percent, fullPrice: priced.record.quotedAmountLabel } : {}),
    returnJourney: Boolean(draft.returnJourney),
    requestOnly,
    // With an offer, its own link is made when Send Booking Link knows who it is for: the full-price one is not read out or sent.
    ...(offer ? {} : { priceHeldHours: linkHours, bookingLink: priced.bookingUrl, smsText: smsText(memo, priced.bookingUrl) }),
    vehicle: priced.record.journey.vehicleType ?? null,
    say: voiceQuoteSay({
      amount,
      draft,
      vehicle: priced.record.journey.vehicleType,
      requestOnly,
      shortNotice,
      ...(offer ? { offer: { percent: offer.amounts.percent, totalGbp: told.quotedAmount, lasts: await offerLasts(offerEnv, draft) } } : {}),
      ...(festive ? { explanation: buildFestiveQuotationSpoken(festive) } : {}),
    }),
    // Spoken only if the caller says the price is too high (review copy of the prompt, not pasted into fonio).
    ...(objection ? { priceObjectionSay: buildPriceObjectionSpoken(objection) } : {}),
  });
}

/**
 * Booking links go by WhatsApp or email only — never a text (fonio Send SMS is off, owner 11 Dec 2026).
 * A caller who asks for a "text" gets WhatsApp instead.
 */
function preferredLinkChannel(raw: unknown): "whatsapp" | "email" | "auto" {
  const value = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (/^(sms|text|txt|message)$/.test(value) || (value.includes("text") && !value.includes("whatsapp"))) return "whatsapp";
  if (/^(whats?app|wa)$/.test(value) || value.includes("whatsapp")) return "whatsapp";
  if (/^(email|e-mail|mail)$/.test(value) || value.includes("email") || value.includes("e-mail")) return "email";
  return "auto";
}


/**
 * Owner, 14 Dec 2026: after a send, check it arrived first; the next step and "anything else?"
 * come once they say yes (afterReceiptSay). Staying on while they pay is only for callers who
 * want to book now (stayOnLineAsk) — never a push.
 */
function afterLinkSay(sentLine: string): string {
  return `${sentLine} ${VOICE_RECEIPT_CHECK_ASK}`;
}

const AFTER_LINK_RECEIPT = {
  receiptCheck: true,
  notYetSay: VOICE_RECEIPT_NOT_YET_SAY,
  afterReceiptSay: `${VOICE_BOOKING_AFTER_PAYMENT_SAY} ${VOICE_RECEIPT_THEN_HELP_ASK}`,
  stayOnLineAsk: VOICE_STAY_ON_LINE_ASK,
};

/** Resend answered and said no, or was never asked. No answer, or a fault at their end, is not a no: it may have arrived. */
const certainlyNotEmailed = (error = "") =>
  /^Resend is not configured/.test(error) || (/^Resend request failed: /.test(error) && !/^Resend request failed: (?:HTTP 5|internal_server_error|application_error)/.test(error));

async function emailBookingLink(
  env: Env,
  input: { email: string; name: string; memo: VoiceQuoteMemo; link: VoiceLink },
): Promise<{ ok: true } | { ok: false; error: string; uncertain?: boolean }> {
  const { link } = input, bookingUrl = link.bookingUrl;
  const first = input.name.trim().split(/\s+/)[0] || "there";
  const subject = `Your transfer booking link — My Airport Taxi NI`;
  // No date or time given on the call (not asked while no time-based surcharge is on).
  const whenPart = input.memo.whenLabel ? ` on ${input.memo.whenLabel}` : "";
  // The offer's own line: the amounts, the deadline and the email address it belongs to.
  const offerLines = link.offer
    ? [
        `That's ${link.offer.amounts.percent}% off your ${formatOfferPence(link.offer.amounts.vehicleFarePence)} vehicle fare: was ${formatOfferPence(link.offer.amounts.originalPence)}, you save ${formatOfferPence(link.offer.amounts.savingPence)}.`,
        `Offer valid until ${link.offer.untilLabel} (UK time). Please book with this email address.`,
      ]
    : [];
  const held = link.offer ? "" : ` (held for ${link.heldFor})`;
  const body = [
    `Hi ${first},`,
    "",
    `Your fixed price for ${input.memo.journeyLabel}${whenPart} is ${link.amountLabel}${held}.`,
    "",
    ...offerLines.flatMap((line) => [line, ""]),
    input.memo.whenLabel ? `Check your details and complete booking here:` : `Choose your date and time and complete booking here:`,
    bookingUrl,
    "",
    `My Airport Taxi NI`,
  ].join("\n");
  const htmlBody = `<p>Hi ${first},</p><p>Your fixed price for <strong>${input.memo.journeyLabel}</strong>${whenPart} is <strong>${link.amountLabel}</strong>${held}.</p>${offerLines.map((line) => `<p>${line}</p>`).join("")}<p><a href="${bookingUrl}">${input.memo.whenLabel ? "Check your details and complete booking" : "Choose your date and time and complete booking"}</a></p><p>My Airport Taxi NI</p>`;
  try {
    const email = {
      to: input.email,
      toName: input.name || undefined,
      subject,
      body,
      htmlBody,
      requireHtml: true,
      customerDelivery: true,
    };
    if (link.offer) {
      // Resend alone, whose answer can be trusted: an offer has to know whether its link went.
      const sent = await trySendResendOnlyCustomerEmail(env, email);
      return sent.sent ? { ok: true } : { ok: false, error: sent.error ?? "email_failed", uncertain: !certainlyNotEmailed(sent.error) };
    }
    await sendEmail(env, email);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "email_failed" };
  }
}

/**
 * POST /voice/send-link — send the booking link for a quote this phone line just gave.
 * Quotes from /voice/quote in the last 3 hours only.
 * Pass `channel`: `whatsapp` (UK or international) | `email` | omit/auto. `sms`/`text` is treated as WhatsApp.
 * If WhatsApp can't send, the caller is offered email — the link is never sent by text.
 */
export async function handleVoiceSendLink(request: Request, env: Env & WhatsAppTemplateEnv): Promise<Response> {
  if (!voiceBookingToolsEnabled(env)) {
    return reply({
      ok: false,
      bookingToolsDisabled: true,
      say: VOICE_BOOKING_TOOLS_DISABLED_SAY,
    });
  }
  const store = env.TRACKING_STORE;
  const fallback = "No problem – the team will send you the booking link shortly.";
  if (!store) return reply({ ok: false, say: fallback });
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const input = (body && typeof body === "object" ? (body.parameters as Record<string, unknown>) ?? body : {}) as Record<string, unknown>;
  const quoteId = String(input.quoteId ?? "").trim();
  const mobile = String(input.mobile ?? "").trim();
  const email = String(input.email ?? "").trim().toLowerCase();
  const name = String(input.name ?? "").trim().slice(0, 40);
  const channel = preferredLinkChannel(input.channel ?? input.preferredChannel ?? input.sendVia);
  if (!/^[a-f0-9]{16,64}$/i.test(quoteId)) {
    return reply({ ok: false, say: "Let me get the fixed price first, then I can send you the booking link." });
  }
  const memo = await store.get<VoiceQuoteMemo>(memoKey(quoteId), "json");
  if (!memo) return reply({ ok: false, say: "That price has timed out. Let me get a fresh one, then I'll send the link." });
  // Owner, 14 Dec 2026: every failed or successful send is recorded for the quote, so a link the
  // caller wanted but never got raises one immediate owner alert when the call ends.
  const memoDetails = { journey: memo.journeyLabel, price: spokenAmountLabel(memo), when: memo.whenLabel };
  const linkFailed = (reason: LinkDeliveryFailureReason, failedChannel: "whatsapp" | "email") =>
    recordLinkDeliveryFailure(store, quoteId, { reason, channel: failedChannel }, memoDetails).catch(() => undefined);
  if (!memo.bookingUrl) {
    await linkFailed("link_unavailable", channel === "email" ? "email" : "whatsapp");
    return reply({ ok: false, say: fallback });
  }

  // Recipient checked here, not left to the receptionist (owner, 14 Dec 2026): the caller's own
  // caller ID, or a number / email the tool has read back and the caller confirmed.
  const recipientChannel: "whatsapp" | "email" =
    channel === "email" || (channel === "auto" && !cleanVoiceField(mobile) && Boolean(cleanVoiceField(email))) ? "email" : "whatsapp";
  const recipient = await checkVoiceRecipient(store, {
    channel: recipientChannel,
    mobile,
    email,
    callerNumber: String(input.callerNumber ?? ""),
    readBackAnswer: String(input.readBackAnswer ?? ""),
    conversationId: String(input.conversationId ?? ""),
    numberSource: String(input.numberSource ?? ""),
    confirmToken: String(input.confirmToken ?? ""),
  });
  if (!recipient.ok) {
    // A number / email that can't be used is a delivery failure; a read-back still waiting for
    // the caller's yes, or a number not yet given, is not.
    const r = recipient.reply as Record<string, unknown>;
    if (r.invalidMobile) await linkFailed("invalid_mobile", "whatsapp");
    else if (r.invalidEmail) await linkFailed("invalid_email", "email");
    return reply(recipient.reply);
  }
  const waTo = recipient.mobile ?? "";
  const callerWa = voiceWhatsAppMobile(String(input.callerNumber ?? ""));

  // The link for the price they were told: an offer is claimed here, for the number or address just confirmed (#1458).
  const link = await voiceLinkFor(env, store, quoteId, { ...memo, bookingUrl: memo.bookingUrl }, {
    channel: recipientChannel, contact: recipientChannel === "email" ? recipient.email! : waTo, callerPhone: callerWa,
  });
  if (!link.ok) return reply({ ok: false, sent: false, offerEnded: true, price: memo.amountLabel, say: link.say });
  /** Said after "sent", so the caller knows the deadline that is now running. */
  const withDeadline = (line: string) => (link.offer ? `${line} Your offer price is valid until ${link.offer.untilLabel}.` : line);

  if (recipientChannel === "email") {
    const mailed = await emailBookingLink(env, { email: recipient.email!, name, memo, link });
    // Refused: the offer is free again. No clear answer: it may have arrived, so its link stays good until another place is given.
    await link.settle(mailed.ok ? "accepted" : mailed.uncertain ? "uncertain" : "not_sent");
    if (!mailed.ok) {
      console.log(JSON.stringify({ event: "voice_send_link_email_failed", error: mailed.error }));
      await linkFailed("email_failed", "email");
      return reply({
        ok: false,
        say: callerWa
          ? "I couldn't email that just now. Shall I send it on WhatsApp instead?"
          : "I couldn't email that just now. Could I try WhatsApp, or another email address?",
      });
    }
    if (callerWa) await markVoiceLinkSent(store, callerWa).catch(() => undefined);
    await recordLinkDelivered(store, quoteId, "email").catch(() => undefined);
    return reply({
      ok: true,
      channel: "email",
      messageStatus: "accepted",
      delivered: false,
      say: afterLinkSay(withDeadline(VOICE_LINK_SENT_EMAIL_SAY)),
      ...AFTER_LINK_RECEIPT,
    });
  }

  if (recipientChannel === "whatsapp") {
    const sent = await sendQuoteLinkWhatsApp(env, {
      quoteId: link.quoteId,
      customerName: name,
      mobile: waTo,
      journeyLabel: memo.journeyLabel,
      // The approved WhatsApp template needs a value here; with no date given yet it says so.
      whenLabel: memo.whenLabel || "a date you choose",
      amountLabel: link.amountLabel,
      heldFor: link.heldFor,
    });
    await link.settle(linkOutcome(sent));
    if (sent.sent || sent.reason === "already_sent") {
      await markVoiceLinkSent(store, waTo).catch(() => undefined);
      await recordLinkDelivered(store, quoteId, "whatsapp").catch(() => undefined);
      return reply({
        ok: true,
        channel: "whatsapp",
        messageStatus: "accepted",
        delivered: false,
        say: afterLinkSay(withDeadline(VOICE_LINK_SENT_WHATSAPP_SAY)),
        ...AFTER_LINK_RECEIPT,
      });
    }
    console.log(
      JSON.stringify({
        event: "voice_send_link_failed",
        reason: sent.reason,
        phoneSuffix: waTo.slice(-4),
        preferred: channel,
      }),
    );
    await linkFailed("whatsapp_failed", "whatsapp");
    // WhatsApp didn't send: offer email (never a text — fonio Send SMS is off).
    return reply({
      ok: false,
      whatsappFailed: true,
      say: "WhatsApp didn't go through just now. Can I email the link instead, or try a different mobile?",
    });
  }

  return reply({ ok: false, messageStatus: "generated", delivered: false, say: fallback });
}

/**
 * POST /voice/quote-form — when the phone receptionist can't pin down an address, send the
 * caller our WhatsApp quote form (the same Flow the WhatsApp assistant uses): they tap their
 * own addresses, date, time and bags, and the fixed price comes back in WhatsApp
 * (owner decision 15 Nov 2026). Body: { mobile, pickup?, dropoff? }.
 * WhatsApp only lets us send the form to someone who has messaged us in the last 24 hours,
 * so this can fail; the reply then says what to do next instead.
 */
export async function handleVoiceQuoteForm(request: Request, env: Env & WhatsAppEnv): Promise<Response> {
  const store = env.TRACKING_STORE;
  const notSent = {
    ok: false,
    sent: false,
    say: "I couldn't send that to WhatsApp just now. Could you give me the postcode instead?",
  };
  if (!store) return reply(notSent);
  const input = readInput(await request.json().catch(() => null)) as Record<string, unknown>;
  // Recipient checked here, not left to the receptionist (owner, 14 Dec 2026).
  const recipient = await checkVoiceRecipient(store, {
    channel: "whatsapp",
    mobile: String(input.mobile ?? input.phone ?? ""),
    callerNumber: String(input.callerNumber ?? ""),
    readBackAnswer: String(input.readBackAnswer ?? ""),
    conversationId: String(input.conversationId ?? ""),
    numberSource: String(input.numberSource ?? ""),
    confirmToken: String(input.confirmToken ?? ""),
  });
  if (!recipient.ok) return reply(recipient.reply);
  const to = recipient.mobile!;
  const sent = await sendWhatsAppQuoteFormTo(env, store, to, {
    pickup: String(input.pickup ?? "").trim().slice(0, 120),
    dropoff: String(input.dropoff ?? "").trim().slice(0, 120),
  }).catch(() => false);
  if (!sent) return reply(notSent);
  return reply({
    ok: true,
    sent: true,
    say: `I've sent you a short form on WhatsApp. ${VOICE_RECEIPT_CHECK_ASK}`,
    receiptCheck: true,
    notYetSay: VOICE_RECEIPT_NOT_YET_SAY,
    afterReceiptSay: `Just tap Get my price, pick your addresses from the list, and your fixed price comes straight back to you there. ${VOICE_RECEIPT_THEN_HELP_ASK}`,
  });
}
