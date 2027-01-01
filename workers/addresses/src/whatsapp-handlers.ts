/**
 * WhatsApp Business Platform webhook — quote assistant.
 *
 * GET  /whatsapp/webhook — Meta verification handshake (hub.challenge).
 * POST /whatsapp/webhook — signed message notifications. Customers chat to get a
 *      fixed price; the reply carries a Quick Quote link where they book and pay.
 *
 * GET  /whatsapp/connect — 360dialog only: points the number's webhook at this
 *      Worker (with the shared secret header). No key needed: it can only ever
 *      point the webhook back at this Worker, so it is safe to open; a short
 *      cooldown stops it being hammered.
 *
 * Coexistence-friendly: when the owner replies from the WhatsApp Business app
 * (smb_message_echoes), the assistant pauses for that customer so it never talks
 * over a human. Typing AGENT still hands off (not advertised: the owner wants the
 * assistant to handle quotes itself).
 *
 * Separate-number mode (WHATSAPP_TEAM_NUMBER set, e.g. a 360dialog virtual number):
 * handoffs send the customer a link to chat with the team's own WhatsApp instead,
 * and the owner gets an email.
 */

import { sendWhatsAppQuoteCard, whatsAppQuoteCardEnabledFor } from "../shared/whatsapp-quote-card-send";
import {
  buildFestiveFollowOnNote,
  buildQuoteCardFareComparison,
  buildPriceObjectionText,
  explainQuickQuote,
  isFestiveQuotation,
} from "../shared/fare-explanation";
import { fareExplanationAllowedOnWhatsApp, fareExplanationFigures, type FareExplanationFigures } from "../shared/fare-explanation-settings";
import { readFareExplanationSettings } from "./fare-explanation";
import {
  PRICE_OFFER_ACKNOWLEDGEMENT,
  PRICE_OFFER_DELAY_MS,
  PRICE_OFFER_LATEST_MS,
  QUICK_REMINDER_DELAY_MS,
  buildNoPriceOfferText,
  buildPriceOfferText,
  buildQuotationOffer,
  PRICE_OFFER_QUIET_MS,
  PRICE_OFFER_RESENDS,
  PRICE_OFFER_RESEND_MS,
  PRICE_OFFER_STILL_CHECKING,
  pendingPriceCheck,
  priceCheckMessage,
  whatsAppPriceOfferNoteFor,
  withCurrentPriceOffer,
} from "../shared/price-offer";
import { isBelfastDublinOfferRoute, offerEndKnown } from "../shared/promotional-offer";
import { checkPriceOffer, type PriceOfferCheck, issueWhatsAppPriceOffer, readPriceOfferSettings, settleWhatsAppPriceOffer, whatsAppOfferPermission } from "./price-offer";
import { schedulePriceOffer, type PriceOfferJob } from "./price-offer-timer";
import { anyOffer } from "./promotional-offer";
import { QUOTE_CARD_BUTTON_LABEL, buildQuoteCardInteractive, buildQuoteCardMessageText, quoteCardFooter, quoteCardValidUntil, type QuoteCardMessageInput, type QuoteCardOffer } from "../shared/whatsapp-quote-card";
import { recordWhatsAppOptOutMessage, whatsAppCustomerOptedOut } from "./tap-wifi-invite";
import { recordCentreStatus, whatsAppAutomaticMessagesHeld } from "./whatsapp-centre-store";
import { handleReviewWhatsAppReply, recordReviewWhatsAppStatus } from "./review-sequence";
import { emailCentreDeps } from "./email-centre-wiring";
import { applyWhatsAppGolfRule, mentionsGolfEquipment } from "../shared/whatsapp-golf";
import { handleWhatsAppPromoMessage, type WhatsAppPromoEnv } from "./whatsapp-promo";
import {
  D360_WEBHOOK_SECRET_HEADER,
  normalizeWhatsAppNumber,
  parseWhatsAppWebhook,
  register360dialogWebhook,
  sendWhatsAppButtons,
  sendWhatsAppFlow,
  sendWhatsAppImage,
  sendWhatsAppList,
  sendWhatsAppLocation,
  sendWhatsAppText,
  postWhatsAppMessage,
  whatsAppRejected,
  update360dialogBusinessProfile,
  upload360dialogProfilePicture,
  verify360dialogWebhookSecret,
  verifyWhatsAppSignature,
  resolveWhatsAppProvider,
  whatsAppCloudConfigured,
  whatsAppVerifyChallenge,
  type WhatsAppCloudEnv,
  type WhatsAppInboundMessage,
  type WhatsAppReplyButton,
  type WhatsAppReplyList,
} from "../shared/whatsapp-cloud";
import {
  buildWhatsAppAlternativeTimeButtons,
  buildWhatsAppUnavailableReply,
  buildWhatsAppQuoteFailedReply,
  buildWhatsAppQuestion,
  buildWhatsAppDiscountOfferReply,
  buildWhatsAppPriceValueReply,
  buildWhatsAppQuoteReply,
  WHATSAPP_BOOK_NOW_DISCOUNT_PERCENT,
  WHATSAPP_BOOKED_NOT_NEEDED_REPLY,
  decideWhatsAppReply,
  describeWhatsAppDraft,
  describeWhatsAppField,
  detectWhatsAppIntent,
  conversationAsksSchedule,
  isWhatsAppSendQuoteMessage,
  newWhatsAppConversation,
  nextMissingField,
  parseWhatsAppMenuChoice,
  WHATSAPP_QUOTED_BUTTONS,
  WHATSAPP_BOOKING_FORM_INTRO,
  WHATSAPP_BOOKING_NOT_NOW_REPLY,
  WHATSAPP_BOOKING_STALE_REPLY,
  WHATSAPP_JOURNEY_QUESTION,
  WHATSAPP_JOURNEY_FORM_INTRO,
  whatsAppJourneyRequestDraft,
  buildWhatsAppBookingQuestion,
  buildWhatsAppBookingQuestionButtons,
  newWhatsAppBookingQuestionTag,
  isWhatsAppNewQuoteRequest,
  parseWhatsAppBookingAnswer,
  whatsAppDraftToQuoteBody,
  whatsAppNeedsSevenSeater,
  whatsAppQuoteLegs,
  whatsAppQuoteLinkHours,
  buildWhatsAppSplitQuoteReply,
  buildWhatsAppLargeGroupFromLine,
  buildWhatsAppLargeGroupRequestReply,
  type WhatsAppAiTask,
  type WhatsAppAddressCheck,
  type WhatsAppAddressField,
  type WhatsAppAddressOption,
  type WhatsAppAddressPick,
  type WhatsAppBenefitsJourney,
  type WhatsAppConversation,
  type WhatsAppJourneyLeg,
  type WhatsAppQuoteDraft,
  shortNoticeNote,
  isWhatsAppPriceObjection,
  isWhatsAppTooExpensive,
} from "../shared/whatsapp-quote-bot";
import { quoteNeedsScheduleUpFront } from "../shared/owner-pricing-config";
import { getOwnerPricingSettings } from "./owner-pricing-store";
import { loadOwnerPricingOrDefault } from "./owner-pricing-handlers";
import { requestStartingPrices } from "../shared/request-starting-prices";
import {
  WHATSAPP_ADDRESS_MAX_OPTIONS,
  buildWhatsAppAddressPrompt,
  buildWhatsAppAddressRetry,
  clearStaleWhatsAppPlaces,
  buildWhatsAppFullAddressRequest,
  hasFullPostcode,
  whatsAppPostcodeOnlyField,
  parseWhatsAppAddressReply,
  whatsAppAddressFieldToCheck,
  whatsAppAddressNotFoundReply,
  whatsAppFullAddress,
} from "../shared/whatsapp-address-check";
import { resolveGooglePlaceDetails } from "../shared/google-places";
import { describeWhatsAppEventForAi, matchWhatsAppEvent } from "../shared/whatsapp-events";
import {
  applyClaudeLedTurn,
  buildClaudeLedContext,
  isWhatsAppMachineReply,
  type ClaudeLedDecision,
} from "../shared/whatsapp-claude-led";
import { claudeLedClient } from "./whatsapp-claude-led";
import { describeEarliestPickup, earliestWhatsAppPickup } from "../shared/whatsapp-earliest-pickup";
import { timeSuggestionRuleForLeg } from "../shared/airport-time-safety";
import { isWhatsAppOutOfAreaJourney, WHATSAPP_OUT_OF_AREA_REPLY } from "../shared/whatsapp-service-area";
import { voiceAddressMatchScore } from "../shared/voice-address-search";
import { collectVoiceAddressSuggestions } from "./voice-address";
import { isBelowMinimumShortNoticeLead, isWithinMinimumBookingNotice } from "../shared/booking-notice";
import { isPickupTooSoonForOwnerOvernight } from "../shared/owner-quiet-hours";
import type { PaidBookingDetails } from "../shared/booking-notifications";
import { formatExpressDropOffGbp, resolveExpressDropOff } from "../shared/express-drop-off";
import { applyOwnerMorningStart, getBookingSettings } from "./booking-settings-store";
import { fareExplanationEligibility } from "./fare-explanation-eligibility";
import { evaluateOwnerNoAvailabilityFromStore, shouldForceShortNotice } from "./short-notice-handlers";
import { enforceCustomerSmartAvailabilityGate } from "./smart-ops-handlers";
import { createPricedQuickQuote, priceQuickQuoteForOffer, saloonOneWayFareGbp, type OfferPricing } from "./quick-quote-handlers";
import { answerWhatsAppQuestion } from "./whatsapp-ai";
import {
  appendWhatsAppChat,
  formatWhatsAppChatTranscript,
  getWhatsAppChat,
  isWhatsAppChatDueForEmail,
  listWhatsAppChats,
  markWhatsAppChatEmailed,
} from "./whatsapp-chat-log";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import { displayBookingReference, normalizeCustomerBookingReference } from "../shared/customer-booking-reference";
import { getPaidBookingRecordByCustomerReference, listUpcomingPaidBookings } from "./paid-booking-store";
import {
  WHATSAPP_BOOKING_NOT_FOUND_REPLY,
  WHATSAPP_PICKUP_NOT_FOUND_REPLY,
  buildWhatsAppBookingDetails,
  buildWhatsAppPickupInfo,
  extractCustomerBookingReference,
  isWhatsAppBookingCheckQuestion,
  isWhatsAppPickupLocationQuestion,
  resolveWhatsAppTeamNumber,
  sameCustomerPhone,
  upcomingAirportCollections,
  upcomingCustomerBookings,
} from "../shared/whatsapp-pickup-info";
import { buildManageBookingUrl } from "../shared/manage-booking-token";
import { consumeQuickQuoteCreateQuota, getQuickQuote } from "./quick-quote-store";
import {
  WHATSAPP_FOLLOW_UP_MIN_REMAINING_MS,
  buildWhatsAppFollowUpCardText,
  buildWhatsAppFollowUpText,
  cancelWhatsAppFollowUp,
  deferWhatsAppFollowUp,
  getWhatsAppFollowUp,
  isInsideWhatsAppServiceWindow,
  isWhatsAppFollowUpOptOut,
  listDueWhatsAppFollowUps,
  scheduleWhatsAppFollowUp,
  whatsAppFollowUpDelayMs,
  type WhatsAppFollowUp,
} from "./whatsapp-follow-up";
import { buildQuickQuoteCustomerUrl, quickQuoteStandsAt, type QuickQuoteRecord } from "../shared/quick-quote";
import { formatUkDate, todayLondonDate } from "../shared/uk-time";
import { addCalendarDays, airportLabel } from "../shared/quick-quote-parse";
import {
  buildWhatsAppDriverContactReply,
  isWhatsAppDriverContactQuestion,
  pickDriverContactJob,
  resolveWhatsAppDriverContact,
  WHATSAPP_DRIVER_NO_NUMBER_REPLY,
  WHATSAPP_DRIVER_NOT_FOUND_REPLY,
} from "../shared/whatsapp-driver-contact";
import { OWNER_VEHICLE_PROFILE_KEY } from "../shared/driver-vehicle";
import { WHATSAPP_BRAND_HEADER_URL } from "./whatsapp-templates";
import {
  freeCancellationClosedAssistantNote,
  pickQuotedJourneyFacts,
  quotedJourneyIncludesBelfastTerminalAccess,
} from "../shared/quote-benefits";
import { isTerminalAccessAlwaysIncluded } from "../shared/terminal-access-config";
import { getDriverVehicleProfile } from "./driver-vehicle-store";
import { listTrackingJobsForDateRange } from "./tracking-store";
import { trySendOwnerOperationalEmail, type WorkerEmailEnv } from "./worker-email";
import { quoteFormSchemaFrom, type QuoteFormSession } from "../shared/whatsapp-quote-form";
import {
  QUOTE_FORM_SESSION_TTL_SECONDS,
  quoteFormSessionKey,
  registerQuoteFormPublicKey,
} from "./whatsapp-quote-form-endpoint";
import { recordVoiceFollowUpStatus } from "./voice-followup";

export type WhatsAppEnv = WhatsAppCloudEnv & WorkerEmailEnv & {
  DRIVER_DB?: unknown;
  PROMO_HASH_SECRET?: string;
  /** "false" stops the assistant sending promo codes on request. */
  WHATSAPP_PROMO_ENABLED?: string;
  /** Quotation picture with a Book now button: unset or "off" (default), "test" (listed numbers only) or "on". */
  WHATSAPP_QUOTE_CARD?: string;
  /** Comma-separated numbers that get the picture quotation while WHATSAPP_QUOTE_CARD is "test". */
  WHATSAPP_QUOTE_CARD_TEST_NUMBERS?: string;
  TRACKING_STORE?: KVNamespace;
  SITE_ORIGIN?: string;
  GOOGLE_PLACES_API_KEY?: string;
  /** Set to "false" to stop automatic replies (webhook still verifies and dedupes). */
  WHATSAPP_BOT_ENABLED?: string;
  /** Runs replies without the 30-second waitUntil limit, so the assistant can take its time. */
  WHATSAPP_REPLY_RUNNER?: DurableObjectNamespace;
  /** Hours the assistant stays quiet after a handoff or an owner reply (default 0.5 = 30 minutes). */
  WHATSAPP_HANDOFF_HOURS?: string;
  /** "true" emails the owner a copy of every finished chat. Default off: handoff emails only. */
  WHATSAPP_CHAT_EMAILS?: string;
  /**
   * The team's own WhatsApp number (e.g. 447549815538) when the assistant runs on a
   * separate number. Handoffs then link the customer to this number.
   */
  WHATSAPP_TEAM_NUMBER?: string;
  /** Minutes after the customer's last message to send one quote reminder; "0" turns it off. Default 5. */
  WHATSAPP_FOLLOW_UP_MINUTES?: string;
  BOOKING_TO_EMAIL?: string;
  /** Worker secret: lets the assistant answer customer questions with Claude. */
  ANTHROPIC_API_KEY?: string;
  /**
   * Quick-tap choices (passenger/suitcase/airport lists, Today/Tomorrow buttons). Unset or "off":
   * nobody; "all": everyone; otherwise comma-separated numbers to pilot with (e.g. "447700900123").
   * Set as a Worker secret so it survives deploys.
   */
  WHATSAPP_QUICK_CHOICES?: string;
  /**
   * Google address check: an address typed without a postcode is looked up and the customer
   * confirms the full address. Same values as WHATSAPP_QUICK_CHOICES (off / numbers / "all").
   */
  WHATSAPP_ADDRESS_CHECK?: string;
  /**
   * Claude-led chat: Claude reads every message and runs the conversation (prices still only
   * from the quote engine). Same values as WHATSAPP_QUICK_CHOICES (off / numbers / "all").
   */
  WHATSAPP_CLAUDE_LED?: string;
  /**
   * The quote form that opens inside WhatsApp (a WhatsApp Flow) for customers the bot struggles
   * with. Same values as WHATSAPP_QUICK_CHOICES (off / numbers / "all"); needs WHATSAPP_QUOTE_FORM_ID.
   */
  WHATSAPP_QUOTE_FORM?: string;
  /** The form's Flow id from WhatsApp Manager. */
  WHATSAPP_QUOTE_FORM_ID?: string;
  /** "draft" to send the form before it's published (testing); otherwise published. */
  WHATSAPP_QUOTE_FORM_MODE?: string;
  /**
   * Which Flow JSON is published for WHATSAPP_QUOTE_FORM_ID: "2" = the 31 Dec 2026 Flow (prefill,
   * fixed airports, editing caption); anything else = the Flow published before it. Pinned on each
   * form when it is sent. Switch it to "2" together with WHATSAPP_QUOTE_FORM_ID pointing at a new,
   * separately published Flow (owner approval), so forms already sent keep their own Flow.
   */
  WHATSAPP_QUOTE_FORM_SCHEMA?: string;
  /** The owner's verified mobile: who gets the fare explanation while its switch is "Owner only". */
  OWNER_APPROVAL_WHATSAPP?: string;
};

/** Pilot switch: unset/"off" nobody, "all" everyone, else comma-separated numbers. */
function whatsAppPilotEnabled(setting: string | undefined, phone: string): boolean {
  const value = setting?.trim().toLowerCase();
  if (!value || value === "off") return false;
  if (value === "all") return true;
  const pilot = value.split(",").map(normalizeWhatsAppNumber).filter(Boolean);
  return pilot.includes(normalizeWhatsAppNumber(phone));
}

function pilotSettingLabel(setting: string | undefined): "off" | "all" | "pilot" {
  const value = setting?.trim().toLowerCase();
  return !value || value === "off" ? "off" : value === "all" ? "all" : "pilot";
}

/** Whether this customer gets the quick-tap choices (see WHATSAPP_QUICK_CHOICES). */
export function whatsAppQuickChoicesEnabled(env: WhatsAppEnv, phone: string): boolean {
  return whatsAppPilotEnabled(env.WHATSAPP_QUICK_CHOICES, phone);
}

/** Whether Claude runs this customer's chat (see WHATSAPP_CLAUDE_LED); needs ANTHROPIC_API_KEY. */
export function whatsAppClaudeLedEnabled(env: WhatsAppEnv, phone: string): boolean {
  return Boolean(env.ANTHROPIC_API_KEY?.trim()) && whatsAppPilotEnabled(env.WHATSAPP_CLAUDE_LED, phone);
}

/**
 * The 8-Seater starting price to name for this journey, or null when it would mislead: the #1429
 * rule (owner's pricing loaded, and above what a Saloon costs one way on this journey).
 */
async function largeGroupFromGbp(env: WhatsAppEnv, draft: WhatsAppQuoteDraft): Promise<number | null> {
  try {
    const [pricing, saloon] = await Promise.all([
      loadOwnerPricingOrDefault(env as never),
      saloonOneWayFareGbp(whatsAppDraftToQuoteBody(draft), env as never),
    ]);
    return requestStartingPrices(pricing, saloon).minibus;
  } catch {
    return null;
  }
}

/** Whether this customer can be sent the quote form (see WHATSAPP_QUOTE_FORM). */
export function whatsAppQuoteFormEnabled(env: WhatsAppEnv, phone: string): boolean {
  return Boolean(env.WHATSAPP_QUOTE_FORM_ID?.trim()) && whatsAppPilotEnabled(env.WHATSAPP_QUOTE_FORM, phone);
}

/** Customer asks for the form ("form", "quote form", "send me the form"). */
export function isWhatsAppQuoteFormRequest(text: string): boolean {
  return /^\s*(?:(?:can you |please )?send(?: me)?(?: the)? )?(?:quote |price |booking )?form(?: please)?[.!]?\s*$/i.test(text);
}

/** Whether typed addresses are checked on Google for this customer (see WHATSAPP_ADDRESS_CHECK). */
export function whatsAppAddressCheckEnabled(env: WhatsAppEnv, phone: string): boolean {
  return whatsAppPilotEnabled(env.WHATSAPP_ADDRESS_CHECK, phone);
}

const ADDRESS_LOOKUPS_PER_CUSTOMER_PER_HOUR = 20;

/**
 * Google calls used by the address check (the phone receptionist's lookup + Place Details).
 * Replaceable in checks so no real Google requests are made.
 */
export const whatsAppAddressLookup = {
  suggest: (env: WhatsAppEnv, query: string, bias: string) => collectVoiceAddressSuggestions(env, query, bias),
  details: (env: WhatsAppEnv, placeId: string, bias: string, typed: string) =>
    resolveGooglePlaceDetails(env.GOOGLE_PLACES_API_KEY!.trim(), placeId, bias, undefined, typed),
};

/**
 * Google matches for a typed address: up to three full addresses with postcode (one when
 * there's a clear winner); "not_found" when Google has nothing; null when the lookup can't
 * run (no key, rate limited, Google down). Used by the chat and the quote form.
 */
export async function findWhatsAppAddressMatches(
  env: WhatsAppEnv,
  store: KVNamespace,
  phone: string,
  typed: string,
  bias: string,
  options: { maxOptions?: number; alwaysOffer?: boolean } = {},
): Promise<WhatsAppAddressOption[] | "not_found" | null> {
  if (!env.GOOGLE_PLACES_API_KEY?.trim()) return null;
  try {
    const quota = await consumeQuickQuoteCreateQuota(
      store,
      `whatsapp-address:${phone}`,
      ADDRESS_LOOKUPS_PER_CUSTOMER_PER_HOUR,
    );
    if (quota === "limited") return null;
    const { suggestions } = await whatsAppAddressLookup.suggest(env, typed, bias);
    // The phone receptionist's scoring: one clear winner is confirmed on its own. Unlike the
    // phone, same-street matches in different towns stay separate — on screen they're readable.
    const scored = suggestions
      .filter((s) => s.id && s.label)
      .map((s) => ({
        placeId: s.id,
        score: voiceAddressMatchScore(typed, {
          placeId: s.id,
          label: s.label,
          mainText: s.mainText || s.label,
          secondaryText: s.secondaryText ?? "",
        }),
      }))
      .sort((a, b) => b.score - a.score);
    const [top, second] = scored;
    if (!top) return "not_found";
    const max = options.maxOptions ?? WHATSAPP_ADDRESS_MAX_OPTIONS;
    const clearWinner =
      !options.alwaysOffer &&
      (scored.length === 1 ||
        (top.score >= 0.6 && (!second || top.score - second.score >= 0.25 || second.score < 0.45)));
    const candidates = clearWinner ? [top] : scored.slice(0, max);
    const places = await Promise.all(
      candidates.map((c) => whatsAppAddressLookup.details(env, c.placeId, bias, typed).catch(() => null)),
    );
    const found = places
      .filter((p): p is NonNullable<typeof p> => Boolean(p?.placeId))
      .map((p) => ({ placeId: p.placeId, address: whatsAppFullAddress(p) }))
      .filter((o) => o.address);
    return found.length ? found : "not_found";
  } catch (error) {
    console.error("whatsapp address lookup failed", error instanceof Error ? error.message : error);
    return null;
  }
}

/**
 * Look the typed address up on Google: up to three full addresses with postcode;
 * "not_found" when Google has nothing for it (e.g. a hotel name the customer has wrong);
 * or null (no key, rate limited, Google down) — then the chat carries on as before.
 */
async function lookUpWhatsAppAddress(
  env: WhatsAppEnv,
  store: KVNamespace,
  phone: string,
  conversation: WhatsAppConversation,
  field: WhatsAppAddressField,
): Promise<WhatsAppAddressCheck | "not_found" | null> {
  const typed = conversation.draft[field]!.trim();
  // Same bias as the website's address box: the journey's airport, else island-wide.
  const bias = conversation.draft.airportCode ?? "A2A";
  const found = await findWhatsAppAddressMatches(env, store, phone, typed, bias);
  if (found === null || found === "not_found") return found;
  return { field, typed, options: found };
}

/** Matches the WhatsApp customer service window — free-form replies are allowed inside it. */
const CONVERSATION_TTL_SECONDS = 60 * 60 * 24;
const DEDUPE_TTL_SECONDS = 60 * 60 * 48;
/** Ignore redelivered messages older than this (e.g. after an outage). */
const MAX_MESSAGE_AGE_SECONDS = 60 * 60 * 6;
const QUOTES_PER_CUSTOMER_PER_HOUR = 10;

const conversationKey = (phone: string) => `whatsapp:convo:${phone}`;
const pausedKey = (phone: string) => `whatsapp:paused:${phone}`;
const messageKey = (id: string) => `whatsapp:msg:${id}`;
const DIAG_KEY = "whatsapp:diag";
const DIAG_TTL_SECONDS = 60 * 60 * 24 * 14;

/** Last-seen timestamps and errors for GET /whatsapp/status (no message text or numbers). */
type WhatsAppDiag = {
  lastWebhookAt?: string;
  lastBadSignatureAt?: string;
  lastMessageAt?: string;
  lastSkip?: { at: string; reason: string };
  lastReplyOkAt?: string;
  lastReplyError?: { at: string; error: string };
  /** WhatsApp accepted a reply but later reported it undelivered (status webhook). */
  lastDeliveryFailure?: { at: string; error: string; phoneSuffix: string };
  lastProcessingError?: { at: string; error: string };
};

async function recordDiag(store: KVNamespace | undefined, patch: Partial<WhatsAppDiag>): Promise<void> {
  if (!store) return;
  try {
    const current = (await store.get<WhatsAppDiag>(DIAG_KEY, "json")) ?? {};
    await store.put(DIAG_KEY, JSON.stringify({ ...current, ...patch }), { expirationTtl: DIAG_TTL_SECONDS });
  } catch {
    // Diagnostics must never affect replies.
  }
}

const nowIso = () => new Date().toISOString();

export function isWhatsAppStatusPath(pathname: string): boolean {
  return pathname === "/whatsapp/status";
}

/** Owner troubleshooting: is the webhook arriving, and are replies being accepted? */
export async function handleWhatsAppStatus(env: WhatsAppEnv): Promise<Response> {
  const diag = env.TRACKING_STORE ? await env.TRACKING_STORE.get<WhatsAppDiag>(DIAG_KEY, "json") : null;
  const provider = resolveWhatsAppProvider(env);
  return new Response(
    JSON.stringify(
      {
        configured: whatsAppCloudConfigured(env),
        provider: provider ?? "none",
        providerSetting: env.WHATSAPP_PROVIDER?.trim() || null,
        botEnabled: env.WHATSAPP_BOT_ENABLED?.trim().toLowerCase() !== "false",
        teamNumberSet: Boolean(env.WHATSAPP_TEAM_NUMBER?.trim()),
        // "off" | "all" | "pilot" — never lists the pilot numbers.
        quickChoices: pilotSettingLabel(env.WHATSAPP_QUICK_CHOICES),
        addressCheck: pilotSettingLabel(env.WHATSAPP_ADDRESS_CHECK),
        claudeLed: pilotSettingLabel(env.WHATSAPP_CLAUDE_LED),
        claudeKeySet: Boolean(env.ANTHROPIC_API_KEY?.trim()),
        ...(diag ?? {}),
      },
      null,
      2,
    ),
    { status: 200, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } },
  );
}

/** Out-of-area enquiry: paused with no time limit until the owner hands it back (11 Dec 2026). */
const OUT_OF_AREA_PAUSE = "out_of_area";

/** Owner replied: pause for the usual handoff time, but never shorten an out-of-area hold. */
async function pauseAfterOwnerReply(env: WhatsAppEnv, store: KVNamespace, phone: string): Promise<void> {
  if ((await store.get(pausedKey(phone))) === OUT_OF_AREA_PAUSE) return;
  await store.put(pausedKey(phone), "owner", { expirationTtl: handoffTtlSeconds(env) });
}

function handoffTtlSeconds(env: WhatsAppEnv): number {
  const hours = Number(env.WHATSAPP_HANDOFF_HOURS);
  // Default 30 minutes (owner, Oct 2026): each owner reply restarts it, so a live chat stays human.
  return Math.round((Number.isFinite(hours) && hours > 0 ? Math.min(hours, 24 * 7) : 0.5) * 3600);
}

function logEvent(event: string, phone: string, extra: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ event, phoneSuffix: phone.slice(-4), ...extra }));
}

export function isWhatsAppWebhookPath(pathname: string): boolean {
  return pathname === "/whatsapp/webhook" || pathname === "/api/whatsapp/webhook";
}

export function isWhatsAppConnectPath(pathname: string): boolean {
  return pathname === "/whatsapp/connect";
}

function plain(text: string, status: number): Response {
  return new Response(text, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}

/** WhatsApp business profile applied by /whatsapp/connect (360dialog). */
const BUSINESS_PROFILE = {
  about: "Fixed-price airport taxis across Northern Ireland. Instant quotes here.",
  description:
    "Airport taxi transfers across Northern Ireland to Belfast International, George Best Belfast City " +
    "and Dublin Airport. Fixed prices agreed upfront, with no surge pricing or hidden extras. Message us " +
    "for an instant quote and book in minutes.",
  email: "bookings@myairporttaxini.co.uk",
  websites: ["https://www.myairporttaxini.co.uk"],
  vertical: "TRAVEL",
};
// New logo, words centred under the car and plane so it fits the round photo (owner, 13 Nov 2026).
const PROFILE_LOGO_PATH = "/whatsapp/profile.png";

async function applyBusinessProfile(apiKey: string, siteOrigin: string): Promise<string[]> {
  const lines: string[] = [];
  let pictureHandle: string | undefined;
  try {
    const logo = await fetch(`${siteOrigin}${PROFILE_LOGO_PATH}`);
    if (logo.ok) {
      const uploaded = await upload360dialogProfilePicture(
        apiKey,
        await logo.arrayBuffer(),
        logo.headers.get("Content-Type")?.split(";")[0] || "image/png",
      );
      if (uploaded.ok) pictureHandle = uploaded.handle;
      else lines.push(`Logo not uploaded: ${uploaded.error}. You can add it in 360dialog → Profile.`);
    } else {
      lines.push(`Logo not found (HTTP ${logo.status}). You can add it in 360dialog → Profile.`);
    }
  } catch {
    lines.push("Logo could not be downloaded. You can add it in 360dialog → Profile.");
  }
  // Photo on its own first, so a rejected photo can't block the profile text (and the reason shows).
  let photoSet = false;
  if (pictureHandle) {
    const photo = await update360dialogBusinessProfile(apiKey, { profile_picture_handle: pictureHandle });
    photoSet = photo.ok;
    lines.push(photo.ok ? "Profile photo updated ✅" : `Profile photo not accepted: ${photo.error ?? "unknown error"}`);
  }
  const updated = await update360dialogBusinessProfile(apiKey, BUSINESS_PROFILE);
  if (updated.ok) {
    lines.unshift(`Business profile updated ✅${photoSet ? " (with logo)" : ""}`);
  } else {
    lines.unshift(`Business profile text not updated: ${updated.error ?? "unknown error"}`);
  }
  return lines;
}

const CONNECT_COOLDOWN_KEY = "whatsapp:connect:last";
const CONNECT_COOLDOWN_SECONDS = 60;

/** Owner opens /whatsapp/connect once after adding D360_API_KEY. */
export async function handleWhatsAppConnect(request: Request, env: WhatsAppEnv): Promise<Response> {
  const explicit = env.WHATSAPP_PROVIDER?.trim().toLowerCase();
  if (explicit === "meta") {
    return plain(
      "WHATSAPP_PROVIDER=meta: /whatsapp/connect is for 360dialog only. " +
        "Configure the Meta app webhook (Callback URL + Verify Token) in Meta Developer settings instead.",
      400,
    );
  }
  const apiKey = env.D360_API_KEY?.trim();
  if (!apiKey) {
    return plain("D360_API_KEY is not set yet. Add it in Cloudflare (Variables and Secrets), then try again.", 503);
  }
  if (env.TRACKING_STORE) {
    if (await env.TRACKING_STORE.get(CONNECT_COOLDOWN_KEY)) {
      return plain("Please wait a minute and try again.", 429);
    }
    await env.TRACKING_STORE.put(CONNECT_COOLDOWN_KEY, "1", { expirationTtl: CONNECT_COOLDOWN_SECONDS });
  }
  const webhookUrl = `${new URL(request.url).origin}/whatsapp/webhook`;
  const result = await register360dialogWebhook(apiKey, webhookUrl);
  if (!result.ok) {
    return plain(
      `360dialog did not accept the webhook (status ${result.status}).\n${result.error ?? ""}\n\n` +
        "Check the API key was copied in full, then try again.",
      502,
    );
  }
  const siteOrigin = (env.SITE_ORIGIN?.trim() || "https://www.myairporttaxini.co.uk").replace(/\/+$/, "");
  const profileLines = await applyBusinessProfile(apiKey, siteOrigin);
  return plain(
    `Connected ✅\n\nWhatsApp messages to your 360dialog number now go to:\n${webhookUrl}\n\n` +
      `${profileLines.join("\n")}\n\n` +
      "Send the number a test message (e.g. \"Hi\") from another phone.",
    200,
  );
}

export async function handleWhatsAppWebhook(
  request: Request,
  env: WhatsAppEnv,
  ctx?: ExecutionContext,
): Promise<Response> {
  if (request.method === "GET") {
    const verifyToken = env.WHATSAPP_VERIFY_TOKEN?.trim();
    if (!verifyToken) return new Response("WhatsApp webhook not configured", { status: 503 });
    const challenge = whatsAppVerifyChallenge(new URL(request.url), verifyToken);
    if (!challenge) return new Response("Forbidden", { status: 403 });
    return new Response(challenge, { status: 200, headers: { "Content-Type": "text/plain" } });
  }

  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }
  if (!whatsAppCloudConfigured(env) || !env.TRACKING_STORE) {
    return new Response("WhatsApp webhook not configured", { status: 503 });
  }

  const rawBody = await request.text();
  const provider = resolveWhatsAppProvider(env);
  const validSignature =
    provider === "360dialog"
      ? await verify360dialogWebhookSecret(
          request.headers.get(D360_WEBHOOK_SECRET_HEADER),
          env.D360_API_KEY!,
        )
      : provider === "meta"
        ? await verifyWhatsAppSignature(
            rawBody,
            request.headers.get("X-Hub-Signature-256"),
            env.WHATSAPP_APP_SECRET!.trim(),
          )
        : false;
  if (!validSignature) {
    console.warn(JSON.stringify({ event: "whatsapp_webhook_bad_signature" }));
    if (request.headers.get(D360_WEBHOOK_SECRET_HEADER) || request.headers.get("X-Hub-Signature-256")) {
      await recordDiag(env.TRACKING_STORE, { lastBadSignatureAt: nowIso() });
    }
    return new Response("Invalid signature", { status: 401 });
  }
  await recordDiag(env.TRACKING_STORE, { lastWebhookAt: nowIso() });

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }

  // Hand the work to the reply runner (no time limit), so the assistant can think before replying.
  if (env.WHATSAPP_REPLY_RUNNER) {
    try {
      const runner = env.WHATSAPP_REPLY_RUNNER.get(env.WHATSAPP_REPLY_RUNNER.idFromName(whatsAppRunnerName(payload)));
      const queued = await runner.fetch("https://whatsapp-runner/enqueue", { method: "POST", body: rawBody });
      if (queued.ok) return new Response("EVENT_RECEIVED", { status: 200 });
    } catch (err) {
      console.error(
        JSON.stringify({ event: "whatsapp_runner_enqueue_failed", error: err instanceof Error ? err.message : String(err) }),
      );
    }
  }

  const work = processWhatsAppWebhook(payload, env).catch(async (err) => {
    const error = err instanceof Error ? err.message : String(err);
    console.error(JSON.stringify({ event: "whatsapp_webhook_error", error }));
    await recordDiag(env.TRACKING_STORE, { lastProcessingError: { at: nowIso(), error: error.slice(0, 300) } });
  });
  // Acknowledge quickly so Meta does not retry; pricing can take a few seconds.
  if (ctx) ctx.waitUntil(work);
  else await work;
  return new Response("EVENT_RECEIVED", { status: 200 });
}

/** Which reply runner a webhook goes to: the customer's number, so their messages stay in order. */
export function whatsAppRunnerName(payload: unknown): string {
  const parsed = parseWhatsAppWebhook(payload);
  return parsed.messages[0]?.from || parsed.echoes[0]?.to || parsed.failures[0]?.to || "other";
}

/** Where the work is running. The reply runner has a long processing allowance; the webhook's own request may not. */
export type WhatsAppProcessOptions = { insideReplyRunner?: boolean };

export async function processWhatsAppWebhook(
  payload: unknown,
  env: WhatsAppEnv,
  options: WhatsAppProcessOptions = {},
): Promise<void> {
  const store = env.TRACKING_STORE;
  if (!store) return;
  // Replies can run in the reply runner (its own Worker instance): load the morning start here too.
  await applyOwnerMorningStart(store);
  const { messages, echoes, failures, statuses } = parseWhatsAppWebhook(payload);

  // Phone-call follow-ups: record whether WhatsApp really delivered them (owner, 14 Dec 2026).
  for (const update of statuses) {
    const failure = update.status === "failed" ? failures.find((f) => f.id === update.id) : undefined;
    await recordVoiceFollowUpStatus(store, { ...update, error: failure?.error }).catch((err) =>
      console.error(JSON.stringify({ event: "voice_followup_status_error", error: err instanceof Error ? err.message : String(err) })),
    );
    // Google review reminders (staged sequence, off by default): delivered / read / failed for a
    // reminder it sent. Any other message is ignored. Never throws.
    await recordReviewWhatsAppStatus(env, update, failure, { emailDeps: emailCentreDeps(env as never) });
    // WhatsApp Message Centre: delivery status of logged messages and WhatsApp's own pricing. Never throws.
    await recordCentreStatus(store, update, failure);
  }

  for (const failure of failures) {
    logEvent("whatsapp_delivery_failed", failure.to, { code: failure.code, error: failure.error });
    await recordDiag(store, {
      lastDeliveryFailure: { at: nowIso(), error: failure.error, phoneSuffix: failure.to.slice(-4) },
    });
  }

  // Owner replied from the WhatsApp Business app — step back for this customer.
  for (const echo of echoes) {
    await pauseAfterOwnerReply(env, store, echo.to);
    logEvent("whatsapp_bot_paused_owner_reply", echo.to);
    // Keep what the owner wrote in the chat, so the assistant reads it before its next reply
    // (it used to see only its own and the customer's messages, 10 Nov 2026).
    if (await store.get(messageKey(echo.id))) continue;
    await store.put(messageKey(echo.id), "1", { expirationTtl: 60 * 60 * 24 * 3 });
    await appendWhatsAppChat(store, echo.to, { from: "team", text: echo.text || ownerEchoLabel(echo.type) });
  }

  for (const message of messages) {
    await handleInboundMessage(message, env, store, options);
  }
}

function ownerEchoLabel(type: string): string {
  if (type === "reaction") return "[Reacted]";
  if (type === "image") return "[Photo]";
  if (type === "audio") return "[Voice note]";
  if (type === "document") return "[File]";
  return "[Message]";
}

/** How many earlier chat messages the assistant reads before replying. */
const CHAT_HISTORY_FOR_AI = 25;

/** One earlier chat message for the assistant: who sent it (the team is the owner) and what it said. */
function chatLineForAi(m: { from: string; text: string }): string {
  const who = m.from === "customer" ? "Customer" : m.from === "team" ? "Team" : "Assistant";
  return `${who}: ${m.text.slice(0, 600)}`;
}

/** Chat-log line for a message that needs no reply, or null when it should be answered. */
function silentWhatsAppMessageLog(message: WhatsAppInboundMessage): string | null {
  if (message.type === "reaction") {
    return message.reactionEmoji ? `[Reacted ${message.reactionEmoji}]` : "[Removed a reaction]";
  }
  if (message.type === "revoke") return "[Deleted a message]";
  if (message.type === "sticker") return "[Sticker]";
  return null;
}

function describeNonTextWhatsAppMessage(type: string): string {
  if (type === "quote_form") return "[Filled in the quote form]";
  if (type === "image") return "[Photo]";
  if (type === "video") return "[Video]";
  if (type === "document") return "[File]";
  if (type === "audio") return "[Voice note]";
  if (type === "location") return "[Location]";
  if (type === "contacts") return "[Contact card]";
  return "[Message the assistant can't read]";
}

export const WHATSAPP_PHOTO_REPLY =
  "Thanks! I can't open photos or files here, so could you type the details instead? " +
  "For example your pickup address, destination, date and time, or your flight number.";
export const WHATSAPP_VOICE_NOTE_REPLY =
  "Thanks! I can't listen to voice notes here, so could you type your message instead?";
export const WHATSAPP_LOCATION_REPLY =
  "Thanks! Could you type the address or postcode as well, so I can get it exactly right?";
export const WHATSAPP_UNREADABLE_REPLY =
  "Sorry, I can't open that type of message here. Could you type it instead?";
export const WHATSAPP_MEDIA_HANDOFF_REPLY =
  "Thanks, I've passed this to our team and they'll reply to you here shortly.";

/**
 * A photo, file, voice note or location with no words. A customer with a booking is
 * usually sending something about it (a screenshot, a ticket), so the team takes it;
 * anyone else is asked to type it.
 */
async function replyToNonTextMessage(
  env: WhatsAppEnv,
  store: KVNamespace,
  message: WhatsAppInboundMessage,
  isTeamPhone: boolean,
): Promise<void> {
  const phone = message.from;
  const isMedia = message.type === "image" || message.type === "document" || message.type === "video";
  if (isMedia && !isTeamPhone && (await customerHasUpcomingBooking(store, phone))) {
    await store.put(pausedKey(phone), "customer", { expirationTtl: handoffTtlSeconds(env) });
    await cancelWhatsAppFollowUp(store, phone);
    const conversation =
      (await store.get<WhatsAppConversation>(conversationKey(phone), "json")) ?? newWhatsAppConversation(new Date());
    await notifyOwnerOfHandoff(env, phone, message.profileName, conversation, true);
    logEvent("whatsapp_media_handoff", phone, { type: message.type });
    await reply(env, phone, WHATSAPP_MEDIA_HANDOFF_REPLY);
    return;
  }
  const text = isMedia
    ? WHATSAPP_PHOTO_REPLY
    : message.type === "audio"
      ? WHATSAPP_VOICE_NOTE_REPLY
      : message.type === "location"
        ? WHATSAPP_LOCATION_REPLY
        : WHATSAPP_UNREADABLE_REPLY;
  await reply(env, phone, text);
}

/** Paid bookings still ahead (or just started) under this WhatsApp number, soonest first. */
async function findCustomerUpcomingBookings(store: KVNamespace, phone: string): Promise<PaidBookingRecord[]> {
  try {
    const upcoming = await listUpcomingPaidBookings(store, { pastDays: 1, futureDays: 180, limit: 250 });
    return upcomingCustomerBookings(upcoming.filter((b) => sameCustomerPhone(b.mobileNumber, phone)));
  } catch (err) {
    logEvent("whatsapp_booking_lookup_failed", phone, { error: err instanceof Error ? err.message : String(err) });
    return [];
  }
}

async function customerHasUpcomingBooking(store: KVNamespace, phone: string): Promise<boolean> {
  return (await findCustomerUpcomingBookings(store, phone)).length > 0;
}

export const WHATSAPP_QUOTE_FORM_INTRO =
  "Tap below to fill in your journey: pick the addresses from a list, then the date and time. Your fixed price will come straight back here.";

/** Sent with the quote form when the chat can't pin down an address after one list. */
export const WHATSAPP_ADDRESS_STRUGGLE_FORM_INTRO =
  "Let's get that address exactly right. Tap below to fill in your journey and search for the address from a list. Your price will come straight back here.";

/**
 * Send the quote form (a WhatsApp Flow) when it's switched on for this customer. Its
 * session remembers the number and what the chat already knows. False when not sent
 * (not enabled, no form id, or WhatsApp refused) — the caller then replies as normal.
 */
async function sendWhatsAppQuoteForm(
  env: WhatsAppEnv,
  store: KVNamespace,
  phone: string,
  conversation: WhatsAppConversation | null,
  body: string,
): Promise<boolean> {
  if (!whatsAppQuoteFormEnabled(env, phone)) return false;
  // The form can't open until WhatsApp has our public key (done once, re-checked every few hours).
  const key = await registerQuoteFormPublicKey(env, store).catch(() => null);
  if (!key?.ok) {
    logEvent("whatsapp_quote_form_key_not_registered", phone, { error: key?.error ?? "unknown" });
  }
  const token = `qf_${crypto.randomUUID()}`;
  const draft = conversation?.draft ?? {};
  // Only a named airport goes into the form's first screen: every other address is entered by
  // the customer there. The date, time, passengers and suitcases the chat already has are put
  // on the details screen (owner, 31 Dec 2026).
  const airportEnd = (pickupSide: boolean) =>
    draft.airportCode && Boolean(draft.fromAirport) === pickupSide ? airportLabel(draft.airportCode) : "";
  const session: QuoteFormSession = {
    phone,
    createdAt: nowIso(),
    // Pinned to the Flow this message is sent with: switching WHATSAPP_QUOTE_FORM_SCHEMA (with
    // a new WHATSAPP_QUOTE_FORM_ID for the new Flow) never changes forms already sent.
    schema: quoteFormSchemaFrom(env.WHATSAPP_QUOTE_FORM_SCHEMA),
    places: {},
    prefill: {
      pickup: airportEnd(true),
      dropoff: airportEnd(false),
      ...(draft.outboundDate ? { date: draft.outboundDate } : {}),
      ...(draft.outboundTime ? { time: draft.outboundTime } : {}),
      ...(draft.passengers ? { passengers: draft.passengers } : {}),
      ...(draft.suitcases != null ? { suitcases: draft.suitcases } : {}),
    },
  };
  await store.put(quoteFormSessionKey(token), JSON.stringify(session), {
    expirationTtl: QUOTE_FORM_SESSION_TTL_SECONDS,
  });
  const result = await sendWhatsAppFlow(env, phone, {
    body,
    cta: "Get my price",
    flowId: env.WHATSAPP_QUOTE_FORM_ID!.trim(),
    flowToken: token,
    mode: env.WHATSAPP_QUOTE_FORM_MODE?.trim().toLowerCase() === "draft" ? "draft" : "published",
  });
  if (!result.sent) {
    logEvent("whatsapp_quote_form_send_failed", phone, { error: result.error ?? "unknown" });
    return false;
  }
  await appendWhatsAppChat(store, phone, { from: "assistant", text: `${body}\n[Button: Get my price (quote form)]` });
  logEvent("whatsapp_quote_form_sent", phone);
  return true;
}

/**
 * The phone receptionist sends the same quote form when she can't pin down an address
 * (owner decision 15 Nov 2026). `phone` is WhatsApp digits (447…). False when it couldn't
 * be sent — e.g. WhatsApp refuses a form to someone who hasn't messaged us in 24 hours.
 */
export async function sendWhatsAppQuoteFormTo(
  env: WhatsAppEnv,
  store: KVNamespace,
  phone: string,
  prefill: { pickup?: string; dropoff?: string } = {},
): Promise<boolean> {
  const conversation = {
    draft: {
      ...(prefill.pickup ? { pickupAddress: prefill.pickup } : {}),
      ...(prefill.dropoff ? { dropoffAddress: prefill.dropoff } : {}),
    },
  } as unknown as WhatsAppConversation;
  return sendWhatsAppQuoteForm(
    env,
    store,
    phone,
    conversation,
    "Thanks for calling. " + WHATSAPP_QUOTE_FORM_INTRO,
  );
}

/**
 * A submitted form: its journey becomes the chat's quote, ready to price (stage "confirming",
 * as if the customer had tapped Yes on the summary). False if the form is unknown or unfinished.
 */
async function applySubmittedQuoteForm(store: KVNamespace, phone: string, token?: string): Promise<boolean> {
  if (!token) return false;
  const session = await store.get<QuoteFormSession>(quoteFormSessionKey(token), "json");
  if (!session?.draft || session.phone !== phone) return false;
  const stored = await store.get<WhatsAppConversation>(conversationKey(phone), "json");
  const conversation = stored ?? newWhatsAppConversation(new Date());
  conversation.draft = { ...session.draft };
  conversation.stage = "confirming";
  delete conversation.awaiting;
  delete conversation.addressCheck;
  delete conversation.bookingAsked;
  delete conversation.lastQuoteUrl;
  delete conversation.lastQuoteAmountLabel;
  delete conversation.splitQuote;
  conversation.updatedAt = nowIso();
  await store.put(conversationKey(phone), JSON.stringify(conversation), { expirationTtl: CONVERSATION_TTL_SECONDS });
  await store.delete(quoteFormSessionKey(token));
  logEvent("whatsapp_quote_form_submitted", phone);
  return true;
}

async function handleInboundMessage(
  message: WhatsAppInboundMessage,
  env: WhatsAppEnv,
  store: KVNamespace,
  options: WhatsAppProcessOptions = {},
): Promise<void> {
  if (await store.get(messageKey(message.id))) return;
  await store.put(messageKey(message.id), "1", { expirationTtl: DEDUPE_TTL_SECONDS });

  await recordDiag(store, { lastMessageAt: nowIso() });
  const skip = (reason: string) => recordDiag(store, { lastSkip: { at: nowIso(), reason } });

  // Reactions, deleted messages and stickers need no reply: logged for the dashboard only.
  // They used to get "Sorry, I can only read text messages" (customer chat, 7 Nov 2026).
  const silent = silentWhatsAppMessageLog(message);
  if (silent) {
    await appendWhatsAppChat(store, message.from, { from: "customer", text: silent }, message.profileName);
    return skip(`no reply needed (${message.type})`);
  }
  // An edited message: if the original was already answered, the edit is logged, not
  // answered again (a second reply to the same message reads as broken).
  if (message.type === "edit") {
    const alreadyAnswered = message.editOf ? Boolean(await store.get(messageKey(message.editOf))) : false;
    if (alreadyAnswered || !message.text) {
      await appendWhatsAppChat(
        store,
        message.from,
        { from: "customer", text: `[Edited a message${message.text ? `: ${message.text}` : ""}]` },
        message.profileName,
      );
      return skip("edit of a message already answered");
    }
  }

  await appendWhatsAppChat(
    store,
    message.from,
    { from: "customer", text: message.text || describeNonTextWhatsAppMessage(message.type) },
    message.profileName,
  );
  // Google review reminders (staged sequence, off by default): STOP ends them with one short
  // confirmation, and a clear "done" records that a review was left. True only when the
  // confirmation was sent here, so the same message is not answered twice. Never throws.
  const freshEnoughToAnswer = !(message.timestamp && Date.now() / 1000 - message.timestamp > MAX_MESSAGE_AGE_SECONDS);
  if (await handleReviewWhatsAppReply(env, message.from, message.text, { canReply: freshEnoughToAnswer })) {
    // The confirmation answered it. The existing STOP marker and quote-reminder cancel still apply.
    await recordWhatsAppOptOutMessage(store, message.from, message.text);
    await cancelWhatsAppFollowUp(store, message.from);
    return skip("review reminders stopped for this customer");
  }
  if (env.WHATSAPP_BOT_ENABLED?.trim().toLowerCase() === "false") return skip("bot disabled");
  if (message.timestamp && Date.now() / 1000 - message.timestamp > MAX_MESSAGE_AGE_SECONDS) {
    return skip("message too old");
  }

  const phone = message.from;
  const teamNumber = env.WHATSAPP_TEAM_NUMBER?.trim() ? resolveWhatsAppTeamNumber(env.WHATSAPP_TEAM_NUMBER) : undefined;
  const isTeamPhone = Boolean(teamNumber) && teamNumber === phone;
  // STOP / unsubscribe / opt out → permanent opt-out marker (START clears it). Best-effort; changes no reply.
  // Read by the guest Wi-Fi invitation before it sends.
  await recordWhatsAppOptOutMessage(store, phone, message.text);
  // Quote reminder: never while they are still chatting, never after "stop" / NEW.
  const priceOfferSettings = await readPriceOfferSettings(store);
  const usualFollowUpDelay = whatsAppFollowUpDelayMs(env.WHATSAPP_FOLLOW_UP_MINUTES);
  // The owner's five-minute reminder is the same one reminder, sooner (#1398). Reminders switched off stay off.
  const quickReminder = usualFollowUpDelay != null && priceOfferSettings.quickReminder === "on" ? { quick: true as const } : {};
  const followUpDelay = "quick" in quickReminder ? QUICK_REMINDER_DELAY_MS : usualFollowUpDelay;
  if (message.text && (isWhatsAppFollowUpOptOut(message.text) || detectWhatsAppIntent(message.text) === "reset")) {
    await cancelWhatsAppFollowUp(store, phone);
  } else if (followUpDelay) {
    await deferWhatsAppFollowUp(store, phone, followUpDelay);
  }
  const pausedAs = await store.get(pausedKey(phone));
  if (pausedAs) {
    // NEW wakes the assistant, except on an out-of-area hold (only the owner hands that back);
    // the team's own phone is never left paused (testing).
    if (isTeamPhone || (pausedAs !== OUT_OF_AREA_PAUSE && detectWhatsAppIntent(message.text) === "reset")) {
      await store.delete(pausedKey(phone));
    } else {
      return skip("paused for this customer (handoff or owner reply)");
    }
  }
  // A submitted quote form: its journey goes on the quote and is priced straight away.
  let fromQuoteForm = false;
  if (message.type === "quote_form") {
    if (!(await applySubmittedQuoteForm(store, phone, message.formToken))) {
      await reply(
        env,
        phone,
        "Sorry, that form has expired. Tap *Get my price* on the newest form, or just tell me your journey here.",
      );
      return;
    }
    fromQuoteForm = true;
    message = { ...message, text: "yes" };
  }
  if (!message.text) {
    await replyToNonTextMessage(env, store, message, isTeamPhone);
    return;
  }
  // A waiting "Are you looking to make a booking?" is answered only by its own Yes/No (or a
  // typed yes/no). Any other message drops it here, before the routes below that reply and
  // return (promo code, "form", driver, "My booking", pickup info, booking reference), so an
  // old Yes can't bring it back later (review of #1440).
  if (!fromQuoteForm) {
    const waiting = await store.get<WhatsAppConversation>(conversationKey(phone), "json");
    if (waiting?.bookingAsked && parseWhatsAppBookingAnswer(message.text, waiting.bookingAsked) === null) {
      const { bookingAsked: _dropped, ...rest } = waiting;
      await store.put(conversationKey(phone), JSON.stringify(rest), { expirationTtl: CONVERSATION_TTL_SECONDS });
    }
  }
  // "Can I have the promo code?": asks for their email and sends their code (deterministic, no AI).
  {
    const promoReply = await handleWhatsAppPromoMessage(env as WhatsAppPromoEnv, phone, message.text);
    if (promoReply) {
      await reply(env, phone, promoReply);
      return;
    }
  }
  // "Send me the form": the quote form, for customers who'd rather fill it in.
  if (isWhatsAppQuoteFormRequest(message.text)) {
    const current = await store.get<WhatsAppConversation>(conversationKey(phone), "json");
    if (await sendWhatsAppQuoteForm(env, store, phone, current, WHATSAPP_QUOTE_FORM_INTRO)) return;
  }

  // "Where's my driver?": the driver's name and mobile for today's journey.
  if (isWhatsAppDriverContactQuestion(message.text)) {
    await replyWithDriverContact(env, store, phone, message.profileName, isTeamPhone);
    return;
  }

  // "My booking" menu button: the bookings made with this WhatsApp number.
  if (parseWhatsAppMenuChoice(message.text) === "booking") {
    await replyWithBookingDetails(env, store, phone, null);
    return;
  }

  // "Where do I get picked up?": answer from the paid booking.
  const bookingRef = extractCustomerBookingReference(message.text);
  if (isWhatsAppPickupLocationQuestion(message.text)) {
    await replyWithPickupInfo(env, store, phone, bookingRef);
    return;
  }
  // "Can you check my booking?" or a booking reference on its own: the booking's details.
  // A reference sent with something to discuss (a change, a question) goes to Claude with the
  // booking looked up, and so does one that isn't theirs or can't be found, so the customer
  // is never asked again for the reference they just sent (11 Nov 2026).
  if (bookingRef || isWhatsAppBookingCheckQuestion(message.text)) {
    const discuss =
      whatsAppClaudeLedEnabled(env, phone) &&
      Boolean(bookingRef) &&
      (!isBookingRefOnlyMessage(message.text) || !(await isOwnBookingRef(store, phone, bookingRef!)));
    if (!discuss) {
      await replyWithBookingDetails(env, store, phone, bookingRef);
      return;
    }
  }

  let stored = withCurrentPriceOffer(await store.get<WhatsAppConversation>(conversationKey(phone), "json"), new Date());

  // They are waiting for the price check they were promised (#1455). A chase, or confirming the same journey, never cancels
  // it and is not a conversation to have: before it is due they are told it is still being checked, after that they get the answer.
  const promised = fromQuoteForm ? null : pendingPriceCheck(stored);
  if (stored && promised && stored.stage === "quoted") {
    const now = new Date();
    const kind = priceCheckMessage(message.text, stored.draft, now);
    if (kind === "declined") {
      stored = { ...stored };
      dropPriceOffer(stored);
      await store.put(conversationKey(phone), JSON.stringify(stored), { expirationTtl: CONVERSATION_TTL_SECONDS });
      logEvent("whatsapp_price_offer_stopped", phone, { idSuffix: promised.quoteId.slice(-6), reason: "declined" });
    } else if (kind === "chase" || kind === "unchanged" || (kind === "standing" && isWhatsAppPriceObjection(message.text) && !isWhatsAppTooExpensive(message.text))) {
      const due = promised.owed || now.getTime() >= Date.parse(promised.dueAt);
      if (due) {
        const job: PriceOfferJob = { kind: "whatsapp-price-offer", phone, quoteId: promised.quoteId, objectionAt: promised.objectionAt, dueAt: promised.dueAt };
        if ((await sendPriceOfferNow({ ...env, TRACKING_STORE: store }, job, now, { asked: true })).answered) return;
        // Not answered (the owner has stepped in, they are paying, messages are held): the usual reply, to the chat as it is now.
        stored = withCurrentPriceOffer(await store.get<WhatsAppConversation>(conversationKey(phone), "json"), new Date());
      } else if (kind !== "standing" && stored.priceOffer?.state === "checking") {
        const told = stored.priceOffer.told;
        logEvent("whatsapp_price_offer_chased", phone, { idSuffix: promised.quoteId.slice(-6), kind });
        if (told) return;
        await store.put(conversationKey(phone), JSON.stringify({ ...stored, priceOffer: { ...stored.priceOffer, told: true } }), { expirationTtl: CONVERSATION_TTL_SECONDS });
        await reply(env, phone, PRICE_OFFER_STILL_CHECKING);
        return;
      }
    }
  }

  // "Are you looking to make a booking?" (owner, 31 Dec 2026): a new quote starts with that
  // question, not "Where would you like to be picked up from?" and a list of guessed
  // addresses. Yes sends the quote form, where the customer enters every detail. A submitted
  // form is never caught here: it goes straight on to be priced.
  if (whatsAppQuoteFormEnabled(env, phone) && !fromQuoteForm) {
    const saveConversation = (c: WhatsAppConversation) =>
      store.put(conversationKey(phone), JSON.stringify(c), { expirationTtl: CONVERSATION_TTL_SECONDS });
    const answer = parseWhatsAppBookingAnswer(message.text, stored?.bookingAsked);
    if (answer === "stale") {
      // A tap on an older booking question: harmless, the chat and any quote stay as they are.
      logEvent("whatsapp_booking_question_stale_tap", phone);
      await reply(env, phone, WHATSAPP_BOOKING_STALE_REPLY);
      return;
    }
    if (answer) {
      const conversation: WhatsAppConversation = { ...(stored ?? newWhatsAppConversation(new Date())) };
      delete conversation.bookingAsked;
      conversation.updatedAt = nowIso();
      logEvent("whatsapp_booking_question_answered", phone, { answer });
      if (answer === "no") {
        await saveConversation(conversation);
        await reply(env, phone, WHATSAPP_BOOKING_NOT_NOW_REPLY);
        return;
      }
      await saveConversation(conversation);
      if (await sendWhatsAppQuoteForm(env, store, phone, conversation, WHATSAPP_BOOKING_FORM_INTRO)) return;
      // The form couldn't be sent: ask for the journey in the chat instead.
      conversation.awaiting = "pickupAddress";
      await saveConversation(conversation);
      await reply(env, phone, WHATSAPP_JOURNEY_QUESTION);
      return;
    }
    if (stored?.bookingAsked) {
      // They answered with something else (often the journey itself): carry on as normal.
      const { bookingAsked: _asked, ...rest } = stored;
      stored = rest;
    }
    const menuQuote = parseWhatsAppMenuChoice(message.text) === "quote";
    if (isWhatsAppNewQuoteRequest(message.text) || menuQuote) {
      const fresh = newWhatsAppConversation(new Date());
      if (stored?.knownPlaces) fresh.knownPlaces = stored.knownPlaces;
      if (menuQuote) {
        // "Get a quote" on the welcome menu already says yes: the form straight away. If it can't
        // be sent, the chat asks for the new journey; an older quote is never picked up again.
        await saveConversation(fresh);
        if (await sendWhatsAppQuoteForm(env, store, phone, fresh, WHATSAPP_BOOKING_FORM_INTRO)) return;
        fresh.awaiting = "pickupAddress";
        await saveConversation(fresh);
        await reply(env, phone, WHATSAPP_JOURNEY_QUESTION);
        return;
      } else {
        const tag = newWhatsAppBookingQuestionTag();
        fresh.bookingAsked = tag;
        await saveConversation(fresh);
        logEvent("whatsapp_booking_question_asked", phone);
        await reply(env, phone, buildWhatsAppBookingQuestion(message.profileName), buildWhatsAppBookingQuestionButtons(tag));
        return;
      }
    }
    // Every journey request gets the quote form (owner, 31 Dec 2026): the customer enters the
    // addresses (picked from a list), date, time, passengers and luggage there, and the price
    // comes back here. The form opens with the addresses they typed. Not while a journey is
    // already being put together in the chat, or an address question is waiting.
    const midQuote = Boolean(stored?.addressCheck) || (stored?.stage === "collecting" && Object.keys(stored.draft ?? {}).length > 0) || stored?.stage === "confirming";
    // Golf bags are never priced automatically (the owner checks luggage and vehicle): those
    // journeys go on to the golf rule as before.
    const journey = mentionsGolfEquipment(message.text) ? null : whatsAppJourneyRequestDraft(message.text);
    if (journey && (!midQuote || isWhatsAppSendQuoteMessage(message.text))) {
      const fresh = newWhatsAppConversation(new Date());
      if (stored?.knownPlaces) fresh.knownPlaces = stored.knownPlaces;
      fresh.draft = { ...journey };
      await saveConversation(fresh);
      logEvent("whatsapp_journey_form", phone);
      // A group for the 8-Seater Minibus uses the form like everyone else, and is told its
      // starting price first (owner, 31 Dec 2026).
      // The addresses aren't confirmed yet, so the starting price waits for the priced reply
      // (it is only named where it is believable for the journey, #1429 rule).
      const intro = whatsAppNeedsSevenSeater(journey.passengers, journey.suitcases)
        ? `${buildWhatsAppLargeGroupFromLine()}\n\n${WHATSAPP_JOURNEY_FORM_INTRO}`
        : WHATSAPP_JOURNEY_FORM_INTRO;
      if (await sendWhatsAppQuoteForm(env, store, phone, fresh, intro)) return;
      // The form couldn't be sent: the chat carries on with this new journey, never an older
      // quote's draft.
      stored = fresh;
    }
  }
  let existing = stored;
  // Answer to "Is this the right address?": a tapped match goes on the quote, "no" asks
  // again for the full address, anything else is handled as normal journey text.
  let addressPick: WhatsAppAddressPick | undefined;
  if (stored?.addressCheck) {
    const check = stored.addressCheck;
    const { addressCheck: _pending, ...rest } = stored;
    existing = { ...rest, draft: { ...stored.draft } };
    const answer = parseWhatsAppAddressReply(message.text, check);
    if (answer?.kind === "pick") {
      addressPick = { field: check.field, ...answer.option };
      logEvent("whatsapp_address_confirmed", phone);
    } else {
      existing.addressChecked = [...(existing.addressChecked ?? []), check.typed];
      if (answer?.kind === "none") {
        delete existing.draft[check.field];
        delete existing.draft[check.field === "pickupAddress" ? "pickupPlaceId" : "dropoffPlaceId"];
        existing.stage = "collecting";
        existing.awaiting = check.field;
        existing.updatedAt = nowIso();
        await store.put(conversationKey(phone), JSON.stringify(existing), {
          expirationTtl: CONVERSATION_TTL_SECONDS,
        });
        logEvent("whatsapp_address_declined", phone);
        if (
          await sendWhatsAppQuoteForm(
            env,
            store,
            phone,
            existing,
            "No problem. Tap below to fill in your journey and search for the right address. Your price will come straight back here.",
          )
        ) {
          return;
        }
        await reply(env, phone, buildWhatsAppAddressRetry(check.field));
        return;
      }
    }
  }
  // The date and time are asked for only while a time-based surcharge is on (owner dashboard).
  const scheduleUpFront = await whatsAppAsksSchedule(store);
  // Claude-led chat: Claude reads the message and decides; the rules flow is the fallback.
  const claudeLed =
    whatsAppClaudeLedEnabled(env, phone) &&
    !fromQuoteForm &&
    !isWhatsAppSendQuoteMessage(message.text) &&
    !isWhatsAppMachineReply(message.text);
  let decision: ClaudeLedDecision | null = null;
  if (claudeLed) {
    let base = existing;
    let said = message.text;
    if (addressPick) {
      // The customer tapped "Yes" on the Google address: it goes on the quote as confirmed.
      base = base ? { ...base, draft: { ...base.draft } } : newWhatsAppConversation(new Date());
      base.draft[addressPick.field] = addressPick.address;
      base.draft[addressPick.field === "pickupAddress" ? "pickupPlaceId" : "dropoffPlaceId"] = addressPick.placeId;
      said = `[The customer tapped to confirm the ${addressPick.field === "pickupAddress" ? "pickup" : "destination"} address: ${addressPick.address}]`;
    }
    decision = await decideWithClaude(env, store, phone, base, said, message.profileName, scheduleUpFront);
    if (decision) logEvent("whatsapp_claude_led", phone, { action: decision.action, endChat: Boolean(decision.endChat) });
  }
  if (!decision) {
    decision = decideWhatsAppReply(existing, message.text, {
      profileName: message.profileName,
      quickChoices: whatsAppQuickChoicesEnabled(env, phone),
      addressPick,
      scheduleUpFront,
    });
  }
  // Golf bags / golf clubs: never priced automatically; collected, then handed to the owner.
  decision = applyWhatsAppGolfRule(decision, { existing, messageText: message.text });
  if (decision.conversation.golfEquipment && !existing?.golfEquipment) logEvent("whatsapp_golf_equipment", phone);
  let conversation = decision.conversation;
  clearStaleWhatsAppPlaces(conversation, existing);
  if (addressPick && conversation.addressListsShown?.[addressPick.field]) {
    // Picked from the list: a later change to this address starts with a list again.
    const { [addressPick.field]: _picked, ...restLists } = conversation.addressListsShown;
    conversation.addressListsShown = restLists;
  }

  // Claude decided the form is the easier way (e.g. the chat is going round in circles).
  if (decision.sendQuoteForm) {
    await store.put(conversationKey(phone), JSON.stringify(conversation), {
      expirationTtl: CONVERSATION_TTL_SECONDS,
    });
    if (
      await sendWhatsAppQuoteForm(
        env,
        store,
        phone,
        conversation,
        decision.quoteFormIntro || decision.reply || WHATSAPP_QUOTE_FORM_INTRO,
      )
    ) {
      return;
    }
  }

  // Only a postcode (and maybe a house number) for an address, e.g. "12 BT28 1AA": ask for
  // the full address with street and town before any price. A postcode covers a whole street
  // or more, so it can't be confirmed as the customer's door, and it's never priced as it is
  // (owner, 31 Dec 2026). The website's prefilled request is caught here too.
  if (decision.action === "answer" || decision.action === "none" || decision.action === "quote") {
    const field = whatsAppPostcodeOnlyField(conversation);
    if (field) {
      const typed = conversation.draft[field]!.trim();
      conversation.stage = "collecting";
      conversation.awaiting = field;
      await store.put(conversationKey(phone), JSON.stringify(conversation), {
        expirationTtl: CONVERSATION_TTL_SECONDS,
      });
      logEvent("whatsapp_address_postcode_only", phone, { field });
      await reply(env, phone, buildWhatsAppFullAddressRequest(field, typed));
      return;
    }
  }

  // A pickup / destination typed without a postcode: confirm the full Google address
  // (with postcode) before it goes on the quote. No match or no Google: carry on as before.
  if (
    (decision.action === "answer" || decision.action === "none" || decision.action === "quote") &&
    whatsAppAddressCheckEnabled(env, phone)
  ) {
    const field = whatsAppAddressFieldToCheck(conversation, { includePostcoded: claudeLed });
    if (field) {
      const check = await lookUpWhatsAppAddress(env, store, phone, conversation, field);
      const typed = conversation.draft[field]!.trim();
      if (check === "not_found" && !hasFullPostcode(typed)) {
        // Not on the map (a hotel or place name spelt wrong, or a name that isn't real): ask,
        // rather than quote for it as typed (12 Nov 2026). If they send the same again, it's
        // taken as given, so the chat never gets stuck.
        conversation.addressChecked = [...(conversation.addressChecked ?? []), typed];
        conversation.stage = "collecting";
        await store.put(conversationKey(phone), JSON.stringify(conversation), {
          expirationTtl: CONVERSATION_TTL_SECONDS,
        });
        logEvent("whatsapp_address_not_found", phone, { field });
        // The quote form lets them pick the address from a list instead (12 Nov 2026).
        if (
          await sendWhatsAppQuoteForm(
            env,
            store,
            phone,
            conversation,
            `I couldn't find "${typed}" on the map. Tap below to fill in your journey and pick the addresses from a list. Your price will come straight back here.`,
          )
        ) {
          return;
        }
        await reply(env, phone, whatsAppAddressNotFoundReply(field, typed));
        return;
      }
      if (check && check !== "not_found") {
        const listsShown = conversation.addressListsShown?.[field] ?? 0;
        if (listsShown >= 1) {
          // A second "Which is your address?" list for the same address: the customer has
          // already typed instead of picking once, so send the quote form rather than go
          // round again (16 Nov 2026).
          conversation.addressChecked = [...(conversation.addressChecked ?? []), typed];
          conversation.stage = "collecting";
          conversation.awaiting = field;
          await store.put(conversationKey(phone), JSON.stringify(conversation), {
            expirationTtl: CONVERSATION_TTL_SECONDS,
          });
          if (
            await sendWhatsAppQuoteForm(
              env,
              store,
              phone,
              conversation,
              WHATSAPP_ADDRESS_STRUGGLE_FORM_INTRO,
            )
          ) {
            logEvent("whatsapp_address_form_instead_of_list", phone, { field });
            return;
          }
        }
        conversation.addressListsShown = { ...conversation.addressListsShown, [field]: listsShown + 1 };
        conversation.addressCheck = check;
        conversation.stage = "collecting";
        await store.put(conversationKey(phone), JSON.stringify(conversation), {
          expirationTtl: CONVERSATION_TTL_SECONDS,
        });
        logEvent("whatsapp_address_check", phone, { options: check.options.length });
        const prompt = buildWhatsAppAddressPrompt(check);
        await reply(env, phone, prompt.text, prompt.buttons, prompt.list);
        return;
      }
      conversation.addressChecked = [...(conversation.addressChecked ?? []), conversation.draft[field]!.trim()];
    }
  }
  let text = decision.reply;
  let buttons: WhatsAppReplyButton[] | undefined = decision.buttons;
  let quoteBanner = false;
  /** Set when this reply is a priced quotation that may go as the picture message instead. */
  let quoteCard: (QuoteCardMessageInput & { bookingUrl: string; picture: boolean }) | undefined;
  // Fare explanation (#1390; off unless the owner switched it on). Off: everything below is as before.
  /** The owner's offer, when it goes with this quotation (#1458). */
  let quotationOffer: QuotationOffer | null = null;
  /** Sets the one reminder for the quotation the customer was sent. */
  let remindOf: ((record: QuickQuoteRecord, bookingUrl: string) => Promise<void>) | undefined;
  /** The reply to a price objection, sent with a Book now button (or its link) in place of the usual wording. */
  let explainedReply: BookNowMessage | undefined;
  /** The note for a festive-date quotation, sent straight after the quotation itself. */
  let festiveNote: BookNowMessage | undefined;
  // Only set when asking for a journey detail; the quote/discount/handoff paths never carry one.
  let list: WhatsAppReplyList | undefined = decision.list;

  // Neither end in Greater Belfast or at an airport (e.g. Omagh → Dungannon): no instant
  // price — the details go to the owner to decide (owner, 11 Dec 2026; WhatsApp only).
  let outOfArea = false;
  if (decision.action === "quote" && isWhatsAppOutOfAreaJourney(conversation.draft)) {
    outOfArea = true;
    decision = { ...decision, action: "handoff" };
    text = WHATSAPP_OUT_OF_AREA_REPLY;
    buttons = undefined;
    list = undefined;
    logEvent("whatsapp_out_of_area_handoff", phone);
  }

  if (decision.action === "handoff") {
    if (isTeamPhone) {
      // The owner testing from the team phone: never pause, just explain.
      text = "This is the team's own number, so the assistant stays on. (Customers who ask for a person are handed to you on the dashboard.)";
      buttons = undefined;
    } else {
      // The team replies here, from the dashboard (WhatsApp chats), so the assistant steps back.
      // Out of area: no time limit — paused until the owner hands it back (11 Dec 2026).
      if (outOfArea) await store.put(pausedKey(phone), OUT_OF_AREA_PAUSE);
      else await store.put(pausedKey(phone), "customer", { expirationTtl: handoffTtlSeconds(env) });
    }
    logEvent("whatsapp_bot_handoff", phone, { outOfArea });
    await cancelWhatsAppFollowUp(store, phone);
    if (!isTeamPhone) {
      await notifyOwnerOfHandoff(env, phone, message.profileName, conversation, true, outOfArea ? "out_of_area" : "asked");
    }
  }

  if (decision.endChat) {
    // Claude-led: the customer no longer needs a taxi — no chaser for the old quote.
    await cancelWhatsAppFollowUp(store, phone);
    logEvent("whatsapp_quote_declined", phone);
  }

  if (((decision.action === "answer" && decision.ai?.declined) || decision.endChat) && !isTeamPhone) {
    // "Don't need the taxi" from someone with a paid booking is a cancellation, which
    // needs a person (refund terms), not a cheery goodbye (6 Nov 2026).
    let hasBooking = false;
    try {
      const upcoming = await listUpcomingPaidBookings(store, { pastDays: 0, futureDays: 180, limit: 250 });
      hasBooking = upcomingCustomerBookings(upcoming.filter((b) => sameCustomerPhone(b.mobileNumber, phone))).length > 0;
    } catch (err) {
      logEvent("whatsapp_booking_lookup_failed", phone, { error: err instanceof Error ? err.message : String(err) });
    }
    if (hasBooking) {
      await store.put(pausedKey(phone), "customer", { expirationTtl: handoffTtlSeconds(env) });
      await cancelWhatsAppFollowUp(store, phone);
      await notifyOwnerOfHandoff(env, phone, message.profileName, conversation, true);
      logEvent("whatsapp_booking_cancel_handoff", phone);
      await store.put(conversationKey(phone), JSON.stringify(conversation), {
        expirationTtl: CONVERSATION_TTL_SECONDS,
      });
      await reply(env, phone, WHATSAPP_BOOKED_NOT_NEEDED_REPLY);
      return;
    }
  }

  // "Too expensive, no thanks" or "too expensive, make it 11": a refusal or another journey, not a price check to promise on
  // this one (#1455). Where the 10% offer is on, the ordinary chat answers it.
  if (decision.action === "discount" && ["declined", "change"].includes(priceCheckMessage(message.text, conversation.draft, new Date())) && anyOffer(await whatsAppOfferPermission({ ...env, TRACKING_STORE: store }, phone))) {
    decision = { ...decision, action: "answer", ai: {} };
    text = decision.reply || buildWhatsAppPriceValueReply(conversation.draft);
  }

  // "Any discount?", "cheaper elsewhere": not the 5% offer's trigger, so the fare is explained without one.
  if (decision.action === "answer" && decision.ai?.priceObjection) {
    explainedReply = await explainQuotedFare(env, store, conversation, await fareExplanationFor(env, store, phone));
  }

  if (decision.action === "answer" && !explainedReply) {
    const answered = await answerCustomerQuestion(env, store, phone, message.text, conversation, decision.ai ?? {});
    if (answered) {
      text = answered.text;
      // The AI asked for journey details to start a quote: bare replies now fill them.
      if (answered.startQuote && conversation.stage === "collecting" && !conversation.awaiting) {
        conversation.awaiting = nextMissingField(conversation.draft, conversationAsksSchedule(conversation)) ?? undefined;
      }
      if (answered.endChat) {
        // No longer needed: close the quote, no "Today / Tomorrow" choices, no chaser.
        buttons = undefined;
        list = undefined;
        conversation = newWhatsAppConversation(new Date());
        await cancelWhatsAppFollowUp(store, phone);
        logEvent("whatsapp_quote_declined", phone);
      }
      if (answered.handoff) {
        // Handing over to the team: no "choose" options under that message.
        buttons = undefined;
        list = undefined;
        if (!isTeamPhone) await notifyOwnerOfHandoff(env, phone, message.profileName, conversation, false);
      }
    }
  }

  // Belfast ⇄ Dublin has its own offer switches (#1419), separate from the general one both ways. The instant 5% offer is
  // never made on that route: off means no discount at all (owner, 30 Dec 2026).
  const permission = decision.action === "discount" ? await whatsAppOfferPermission({ ...env, TRACKING_STORE: store }, phone) : null;
  const dublinRoute = permission !== null && (await onBelfastDublinOfferRoute(env, store, conversation));
  const delayedOffer = permission !== null && (dublinRoute ? permission.belfastDublinPercent !== null : permission.general);
  if (decision.action === "discount" && (delayedOffer || dublinRoute)) {
    // The 10% offer (#1398) in place of the instant 5% one: acknowledged now, sent by itself in three minutes.
    // Never offered twice in a chat, whatever happens next.
    conversation.discountOffered = true;
    const quoteId = quickQuoteIdFromUrl(conversation.lastQuoteUrl) ?? "";
    buttons = undefined;
    delete conversation.priceCheckOwed;
    const objectionAt = delayedOffer ? await startPriceOffer(env, store, phone, conversation, quoteId) : null;
    if (objectionAt) {
      conversation.priceOffer = { state: "checking", quoteId, objectionAt };
      text = PRICE_OFFER_ACKNOWLEDGEMENT;
    } else {
      conversation.priceOffer = { state: "none", quoteId };
      text = buildWhatsAppPriceValueReply(conversation.draft);
      explainedReply = await explainQuotedFare(env, store, conversation, await fareExplanationFor(env, store, phone));
    }
  } else if (decision.action === "discount") {
    // "Too expensive" after a price: one-time 5% "book now" link, priced by the engine.
    const offer = await createWhatsAppDiscountOffer(env, store, phone, conversation);
    if (offer) {
      const previousAmountLabel = conversation.lastQuoteAmountLabel;
      const previousQuoteUrl = conversation.lastQuoteUrl;
      conversation.discountOffered = true;
      conversation.lastQuoteUrl = offer.bookingUrl;
      conversation.lastQuoteAmountLabel = offer.amountLabel;
      // Benefits come from the journey as it was priced, not from the chat draft's own flags.
      text = buildWhatsAppDiscountOfferReply({ ...offer, previousAmountLabel, journey: offer.journey });
      buttons = WHATSAPP_QUOTED_BUTTONS;
      quoteBanner = true;
      // The same offer, price, link and trigger; with the switch on, the fare is explained beside it.
      // Already explained under this quotation (a festive date): the offer goes in its usual words.
      const explainedAlready = conversation.fareExplainedFor != null && quickQuoteIdFromUrl(previousQuoteUrl) === conversation.fareExplainedFor;
      const explaining = explainedAlready ? null : await fareExplanationFor(env, store, phone);
      if (explaining) {
        // A journey the owner confirms first, or that could not be checked, keeps the offer's usual words.
        const eligible = await fareExplanationEligibility(env, store, offer.record);
        const clarity = eligible.ok ? explainQuickQuote(offer.record, "price_objection", { ...explaining, basis: eligible.basis }) : null;
        if (clarity) {
          explainedReply = {
            body: buildPriceObjectionText(clarity, {
              percent: WHATSAPP_BOOK_NOW_DISCOUNT_PERCENT,
              amountLabel: offer.amountLabel,
              previousAmountLabel,
            }),
            bookingUrl: offer.bookingUrl,
            linkHours: offer.linkHours,
            expiresAt: offer.record.expiresAt,
          };
          conversation.fareExplainedFor = offer.quoteId;
        }
      }
      if (followUpDelay) {
        const draft = conversation.draft;
        const place = (label?: string) => (label ?? "").split(",")[0]!.trim();
        await scheduleWhatsAppFollowUp(
          store,
          {
            phone,
            ...quickReminder,
            name: message.profileName,
            quoteId: offer.quoteId,
            amountLabel: offer.amountLabel,
            bookingUrl: offer.bookingUrl,
            journeyLabel:
              `${place(draft.pickupAddress)} → ${place(draft.dropoffAddress)}` +
              (draft.outboundDate ? ` on ${formatUkDate(draft.outboundDate)}` : ""),
          },
          followUpDelay,
        );
      }
    } else {
      text = buildWhatsAppPriceValueReply(conversation.draft);
      buttons = WHATSAPP_QUOTED_BUTTONS;
      explainedReply = await explainQuotedFare(env, store, conversation, await fareExplanationFor(env, store, phone));
    }
  }

  if (decision.action === "quote") {
    const availability = await checkWhatsAppAvailability(conversation.draft, store);
    if (!availability.ok) {
      conversation.stage = "collecting";
      conversation.awaiting = availability.leg === "return" ? "returnTime" : "outboundTime";
      await store.put(conversationKey(phone), JSON.stringify(conversation), {
        expirationTtl: CONVERSATION_TTL_SECONDS,
      });
      logEvent("whatsapp_quote_unavailable", phone, { reason: availability.reason, leg: availability.leg });
      await reply(env, phone, availability.text, availability.buttons);
      return;
    }
    const quota = await consumeQuickQuoteCreateQuota(
      store,
      `whatsapp:${phone}`,
      QUOTES_PER_CUSTOMER_PER_HOUR,
    );
    if (quota === "limited") {
      text = "You've requested a lot of quotes in the last hour. Please try again a little later.";
      buttons = undefined;
    } else if (whatsAppQuoteLegs(conversation.draft).length === 2) {
      // Different group size each way, needing a different vehicle: two one-way prices.
      const legs = whatsAppQuoteLegs(conversation.draft);
      const priced: Array<Awaited<ReturnType<typeof createPricedQuickQuote>>> = [];
      for (const leg of legs) {
        priced.push(
          await createPricedQuickQuote(whatsAppDraftToQuoteBody(leg.draft), { ...env, TRACKING_STORE: store }, {
            createdByOwner: false,
          }),
        );
      }
      const failed = priced.find((p) => !p.ok);
      if (!failed) {
        const ok = priced.filter((p): p is Extract<(typeof priced)[number], { ok: true }> => p.ok);
        conversation.stage = "quoted";
        conversation.splitQuote = true;
        dropPriceOffer(conversation);
        conversation.lastQuoteUrl = ok[0]!.bookingUrl;
        conversation.lastQuoteAmountLabel = ok.map((p) => p.record.quotedAmountLabel).join(" + ");
        text = buildWhatsAppSplitQuoteReply({
          legs: legs.map((leg, i) => ({
            leg: leg.leg === "return" ? "return" : "outbound",
            amountLabel: ok[i]!.record.quotedAmountLabel,
            bookingUrl: ok[i]!.bookingUrl,
            passengers: leg.draft.passengers,
            sevenSeater: whatsAppNeedsSevenSeater(leg.draft.passengers, leg.draft.suitcases),
            linkHours: whatsAppQuoteLinkHours(leg.draft),
          })),
          // Both legs as they were priced: the outward record gives the addresses and direction,
          // and terminal access is only claimed when it is in the fare of both legs.
          journey: {
            ...pickQuotedJourneyFacts(ok[0]!.record.journey),
            returnJourney: true,
            expressDropOffSelected: undefined,
            expressDropOffFee: undefined,
            terminalAccessIncluded: ok.every((p) => quotedJourneyIncludesBelfastTerminalAccess(p.record.journey)),
          },
          requestOnly: availability.requestOnly,
          scheduleChosen: Boolean(conversation.draft.outboundDate && conversation.draft.outboundTime),
        });
        buttons = WHATSAPP_QUOTED_BUTTONS;
        quoteBanner = true;
        logEvent("whatsapp_quote_sent", phone, {
          idSuffix: ok.map((p) => p.record.id.slice(-6)).join("+"),
          quotedAmount: ok.reduce((sum, p) => sum + p.record.quotedAmount, 0),
          returnJourney: true,
          split: true,
          airportCode: conversation.draft.airportCode ?? null,
          requestOnly: availability.requestOnly,
        });
      } else if (!failed.ok && legs.some((leg) => whatsAppNeedsSevenSeater(leg.draft.passengers, leg.draft.suitcases))) {
        // The 8-Seater Minibus couldn't be priced online (it's on request): the starting price,
        // and the team confirms the fare.
        text = buildWhatsAppLargeGroupRequestReply(await largeGroupFromGbp(env, (legs.find((leg) => whatsAppNeedsSevenSeater(leg.draft.passengers, leg.draft.suitcases)) ?? legs[0]!).draft));
        buttons = undefined;
        logEvent("whatsapp_quote_failed", phone, { status: failed.status, reason: failed.reason, split: true, handoff: true });
        if (!isTeamPhone) await notifyOwnerOfHandoff(env, phone, message.profileName, conversation, false);
      } else if (!failed.ok) {
        conversation.stage = "collecting";
        text = buildWhatsAppQuoteFailedReply(failed.status === 422 ? undefined : failed.error);
        buttons = undefined;
        logEvent("whatsapp_quote_failed", phone, { status: failed.status, reason: failed.reason, split: true });
      }
    } else {
      const quoteDraft = whatsAppQuoteLegs(conversation.draft)[0]!.draft;
      // The owner has an offer on for this customer (#1458): it goes with the quotation, worked out from this one price.
      const offering = !availability.requestOnly && anyOffer(await whatsAppOfferPermission({ ...env, TRACKING_STORE: store }, phone));
      const priced = await createPricedQuickQuote(
        whatsAppDraftToQuoteBody(quoteDraft),
        { ...env, TRACKING_STORE: store },
        { createdByOwner: false, ...(offering ? { withOfferPricing: true } : {}) },
      );
      if (priced.ok) {
        conversation.stage = "quoted";
        delete conversation.splitQuote;
        dropPriceOffer(conversation);
        conversation.lastQuoteUrl = priced.bookingUrl;
        conversation.lastQuoteAmountLabel = priced.record.quotedAmountLabel;
        if (priced.offerPricing) {
          quotationOffer = await offerWithQuotation({ ...env, TRACKING_STORE: store } as OfferEnv, phone, conversation, priced.record, priced.offerPricing);
        }
        /** What the customer is quoted: the offer's own quotation, or the full-price one. */
        const quoted = quotationOffer?.quote ?? priced.record;
        const quotedUrl = quotationOffer?.url ?? priced.bookingUrl;
        const pricedJourney = priced.record.journey;
        const express = resolveExpressDropOff({
          airportCode: pricedJourney.airportCode,
          fromAirport: pricedJourney.fromAirport,
          returnJourney: pricedJourney.returnJourney,
          selected: pricedJourney.terminalAccessIncluded === true,
          feesGbp: pricedJourney.terminalAccessFeesGbp,
        });
        const optionalExpressFeeGbp = express.legs
          .filter((leg) => !leg.selected)
          .reduce((sum, leg) => sum + leg.feeIfSelectedGbp, 0);
        text = buildWhatsAppQuoteReply({
          amountLabel: priced.record.quotedAmountLabel,
          bookingUrl: priced.bookingUrl,
          // The journey as priced: both addresses, the direction, the pickup time and what the fare contains.
          journey: pickQuotedJourneyFacts(pricedJourney),
          linkHours: whatsAppQuoteLinkHours(conversation.draft),
          scheduleChosen: Boolean(conversation.draft.outboundDate && conversation.draft.outboundTime),
          sevenSeater: whatsAppNeedsSevenSeater(quoteDraft.passengers, quoteDraft.suitcases),
          optionalExpressFeeLabel:
            optionalExpressFeeGbp > 0 ? formatExpressDropOffGbp(optionalExpressFeeGbp) : null,
          requestOnly: availability.requestOnly,
        });
        buttons = WHATSAPP_QUOTED_BUTTONS;
        quoteBanner = true;
        if (!availability.requestOnly && whatsAppQuoteCardEnabledFor(env, phone)) {
          const cardLinkHours = whatsAppQuoteLinkHours(conversation.draft);
          quoteCard = {
            amountLabel: quoted.quotedAmountLabel,
            journey: pricedJourney,
            linkHours: cardLinkHours,
            // An offer says its own deadline.
            notes: quotationOffer ? [] : [shortNoticeNote(cardLinkHours)],
            bookingUrl: quotedUrl,
            ...(quotationOffer ? { offer: quotationOffer.words } : {}),
            // The personal picture is drawn only inside the reply runner; elsewhere the brand banner is used.
            picture: options.insideReplyRunner === true,
          };
        }
        logEvent("whatsapp_quote_sent", phone, {
          idSuffix: priced.record.id.slice(-6),
          quotedAmount: priced.record.quotedAmount,
          returnJourney: priced.record.journey.returnJourney,
          airportCode: priced.record.journey.airportCode ?? null,
          requestOnly: availability.requestOnly,
        });
        // A journey the owner confirms first keeps today's request wording, with nothing added.
        const explaining = !availability.requestOnly && isFestiveQuotation(pricedJourney) ? await fareExplanationFor(env, store, phone) : null;
        if (explaining) {
          const eligible = await fareExplanationEligibility(env, store, quoted);
          const clarity = eligible.ok ? explainQuickQuote(quoted, "festive_quotation", { ...explaining, basis: eligible.basis }) : null;
          if (clarity) {
            // Only if the quotation cannot carry it. No link of its own: Book now is in the quotation above it.
            festiveNote = { body: buildFestiveFollowOnNote(clarity, quoteCardValidUntil(quoted.expiresAt)) };
            // #1416: the picture quotation carries the comparison itself, so there is no second message.
            if (quoteCard) quoteCard.fareComparison = buildQuoteCardFareComparison(clarity, quoted.expiresAt);
            conversation.fareExplainedFor = quoted.id;
          }
        }
        // The one quote reminder, for whichever price the customer was sent.
        if (followUpDelay && !availability.requestOnly) remindOf = async (record, bookingUrl) => {
          const draft = conversation.draft;
          const place = (label?: string) => (label ?? "").split(",")[0]!.trim();
          await scheduleWhatsAppFollowUp(
            store,
            {
              phone,
              ...quickReminder,
              name: message.profileName,
              quoteId: record.id,
              amountLabel: record.quotedAmountLabel,
              bookingUrl,
              journeyLabel:
                `${place(draft.pickupAddress)} → ${place(draft.dropoffAddress)}` +
                (draft.outboundDate ? ` on ${formatUkDate(draft.outboundDate)}` : ""),
            },
            followUpDelay,
          );
        };
        await remindOf?.(quoted, quotedUrl);
      } else if (whatsAppNeedsSevenSeater(quoteDraft.passengers, quoteDraft.suitcases)) {
        // The 8-Seater Minibus couldn't be priced online (it's on request): the starting price,
        // and the team confirms the fare.
        text = buildWhatsAppLargeGroupRequestReply(await largeGroupFromGbp(env, quoteDraft));
        buttons = undefined;
        logEvent("whatsapp_quote_failed", phone, { status: priced.status, reason: priced.reason, handoff: true });
        if (!isTeamPhone) await notifyOwnerOfHandoff(env, phone, message.profileName, conversation, false);
      } else {
        conversation.stage = "collecting";
        text = buildWhatsAppQuoteFailedReply(priced.status === 422 ? undefined : priced.error);
        buttons = undefined;
        logEvent("whatsapp_quote_failed", phone, { status: priced.status, reason: priced.reason });
      }
    }
  }

  await store.put(conversationKey(phone), JSON.stringify(conversation), {
    expirationTtl: CONVERSATION_TTL_SECONDS,
  });
  // The "once per quotation" mark is stored above, before anything is sent, so it also holds when
  // WhatsApp gives no clear answer. It is taken off only when the explanation certainly did not go.
  const notExplained = async () => {
    delete conversation.fareExplainedFor;
    await store.put(conversationKey(phone), JSON.stringify(conversation), { expirationTtl: CONVERSATION_TTL_SECONDS });
  };
  /** The festive note goes only under a quotation WhatsApp accepted. */
  const sendFestiveNote = async (quotationAccepted: boolean) => {
    if (!festiveNote) return;
    if (!quotationAccepted || (await sendBookNowMessage(env, store, phone, festiveNote)) === "refused") await notExplained();
  };
  if (explainedReply) {
    const outcome = await sendBookNowMessage(env, store, phone, explainedReply);
    logEvent("whatsapp_fare_explained", phone, { offer: decision.action === "discount", outcome });
    if (outcome !== "refused") return;
    // Refused in both forms, so the customer has nothing: the usual reply goes, as without the switch.
    await notExplained();
  }
  const offer = quotationOffer;
  const settleOffer = async (outcome: "accepted" | "uncertain" | "not_sent") => {
    if (!offer) return;
    await settleWhatsAppPriceOffer({ ...env, TRACKING_STORE: store } as OfferEnv, offer.quote, outcome, offer.follows);
    logEvent("whatsapp_quotation_offer", phone, { idSuffix: offer.quote.id.slice(-6), outcome, savingPence: offer.quote.promotionalOffer?.amounts.savingPence });
  };
  if (text && quoteCard) {
    // One quotation, one message: the picture message, or (only when WhatsApp refused it) the ordinary one.
    const card = await sendWhatsAppQuoteCard(env, phone, { ...quoteCard, staticBannerUrl: WHATSAPP_BRAND_HEADER_URL });
    logEvent("whatsapp_quote_card", phone, {
      sent: card.sent,
      header: card.header,
      renderMs: card.renderMs,
      uploadMs: card.uploadMs,
      pictureBytes: card.pictureBytes,
      pictureError: card.pictureError,
      error: card.error,
      ...(card.unconfirmed ? { unconfirmed: true } : {}),
    });
    if (card.sent) {
      await settleOffer("accepted");
      await recordDiag(store, { lastReplyOkAt: nowIso() });
      await appendWhatsAppChat(store, phone, {
        from: "assistant",
        text: `${card.body}\n[${card.header === "picture" ? "Quotation picture" : "Banner"} | Button: Book now]`,
      });
      if (!card.fareComparison) await sendFestiveNote(true);
      return;
    }
    if (!card.safeToFallBack) {
      // No clear answer from WhatsApp: it may have arrived, so nothing else is sent, and an offer in it stands.
      await settleOffer("uncertain");
      await appendWhatsAppChat(
        store,
        phone,
        card.unconfirmed
          ? { from: "assistant", text: `${card.body}\n[Button: Book now]\n${DELIVERY_UNCONFIRMED}` }
          : { from: "assistant", text: card.body, failed: true },
      );
      // The comparison was in that message, so it may have arrived with it: never sent again on its own.
      if (!card.fareComparison) await sendFestiveNote(false);
      return;
    }
  }
  if (text && offer) {
    // No picture message, or WhatsApp refused it: the same words with the offer's own link.
    const words = buildQuoteCardMessageText(quoteCard ?? offer.message);
    const outcome = await sendBookNowMessage(env, store, phone, { body: words.body, bookingUrl: offer.url, expiresAt: offer.quote.expiresAt, footer: words.footer });
    if (outcome !== "refused") {
      await settleOffer(outcome === "accepted" ? "accepted" : "uncertain");
      if (!words.fareComparison) await sendFestiveNote(outcome === "accepted");
      return;
    }
    // Certainly not delivered: the offer is closed, and the ordinary quotation goes at the full price.
    await settleOffer("not_sent");
    dropPriceOffer(conversation);
    conversation.lastQuoteUrl = offer.full.url;
    conversation.lastQuoteAmountLabel = offer.full.record.quotedAmountLabel;
    festiveNote = undefined;
    await notExplained();
    await remindOf?.(offer.full.record, offer.full.url);
  }
  let accepted = false;
  if (text) await reply(env, phone, text, buttons, list, quoteBanner ? WHATSAPP_BRAND_HEADER_URL : undefined).then((sent) => { accepted = sent; });
  await sendFestiveNote(accepted);
}

/** For the owner's chat record only: neither "sent" nor "not delivered" would be true. */
const DELIVERY_UNCONFIRMED = "[Delivery unconfirmed. It may have arrived, so nothing else was sent.]";

/** A message whose action is booking the quotation. Without a link it is plain text. */
type BookNowMessage = { /** Said under the button instead of the usual line, when the message already gives its deadline. */ footer?: string; body: string; bookingUrl?: string; linkHours?: number; /** When the stored quotation ends. */ expiresAt?: string | null };

/** How to explain the fare to this customer, or null while the owner's WhatsApp switch does not cover them. */
async function fareExplanationFor(env: WhatsAppEnv, store: KVNamespace, phone: string): Promise<FareExplanationFigures | null> {
  const settings = await readFareExplanationSettings(store);
  return fareExplanationAllowedOnWhatsApp(settings, phone, env.OWNER_APPROVAL_WHATSAPP) ? fareExplanationFigures(settings) : null;
}

/** The Quick Quote id in one of our own booking links ("/book-quote/?id=…"). */
function quickQuoteIdFromUrl(url: string | undefined): string | null {
  try {
    return url ? new URL(url).searchParams.get("id") : null;
  } catch {
    return null;
  }
}

/** The stored quotation is exactly the one this chat last priced: same link, same amount, same journey. */
function chatOwnsQuotation(env: WhatsAppEnv, conversation: WhatsAppConversation, record: QuickQuoteRecord): boolean {
  if (conversation.stage !== "quoted" || conversation.splitQuote) return false;
  if (conversation.lastQuoteUrl !== buildQuickQuoteCustomerUrl(record.id, env.SITE_ORIGIN?.trim() || undefined)) return false;
  if (!conversation.lastQuoteAmountLabel || conversation.lastQuoteAmountLabel !== record.quotedAmountLabel) return false;
  // Changed on the booking page since (a new time), or changed in this chat and not priced yet.
  const asked = whatsAppDraftToQuoteBody(whatsAppQuoteLegs(conversation.draft)[0]!.draft);
  const j = record.journey;
  const same = (a: unknown, b: unknown) => String(a ?? "").trim() === String(b ?? "").trim();
  return (
    same(asked.pickupAddress, j.pickupAddress) &&
    same(asked.dropoffAddress, j.dropoffAddress) &&
    same(asked.outboundDate, j.outboundDate) &&
    same(asked.outboundTime, j.outboundTime) &&
    (asked.journeyMode === "return") === Boolean(j.returnJourney) &&
    same(asked.returnDate, j.returnDate) &&
    same(asked.returnTime, j.returnTime) &&
    same(asked.passengers, j.passengers) &&
    same(asked.suitcases, j.suitcases)
  );
}

/**
 * The explanation for the quotation the customer already has, at its own price and with its own
 * link. Undefined when there is nothing to explain: two one-way prices, a quotation that has
 * expired, changed, been paid or needs the owner first, one that could not be checked, or one
 * already explained in this chat. The usual reply then goes instead.
 */
async function explainQuotedFare(
  env: WhatsAppEnv,
  store: KVNamespace,
  conversation: WhatsAppConversation,
  explaining: FareExplanationFigures | null,
): Promise<BookNowMessage | undefined> {
  const id = quickQuoteIdFromUrl(conversation.lastQuoteUrl);
  if (!explaining || !id || conversation.fareExplainedFor === id) return undefined;
  const record = await getQuickQuote(store, id).catch(() => null);
  if (!record || !chatOwnsQuotation(env, conversation, record)) return undefined;
  const eligible = await fareExplanationEligibility(env, store, record);
  const clarity = eligible.ok ? explainQuickQuote(record, "price_objection", { ...explaining, basis: eligible.basis }) : null;
  if (!clarity) return undefined;
  conversation.fareExplainedFor = id;
  const hoursLeft = record.expiresAt ? Math.floor((Date.parse(record.expiresAt) - Date.now()) / 3_600_000) : undefined;
  return { body: buildPriceObjectionText(clarity), bookingUrl: conversation.lastQuoteUrl, linkHours: hoursLeft, expiresAt: record.expiresAt };
}

/**
 * Sends an explanation with its Book now button (the brand banner is left out so the words and the
 * button stay together), or the text with the link when picture quotations are off or WhatsApp
 * rejected the button. Each form is tried once: a server error, a timeout, no answer or an acceptance
 * without a message id may mean it arrived, so nothing else is then sent.
 *
 * "accepted": WhatsApp took it. "unclear": it may have arrived. "refused": it certainly did not.
 */
async function sendBookNowMessage(
  env: WhatsAppEnv,
  store: KVNamespace,
  phone: string,
  message: BookNowMessage,
): Promise<"accepted" | "unclear" | "refused"> {
  const hours = message.linkHours;
  const until = quoteCardValidUntil(message.expiresAt);
  const valid = message.footer ? null : until ? `valid until ${until}` : hours != null && hours >= 1 ? `link valid for ${hours} hour${hours === 1 ? "" : "s"}` : null;
  const link = message.bookingUrl ? `\n\nBook here${valid ? ` (${valid})` : ""}:\n${message.bookingUrl}` : "";
  const forms: Array<{ payload: Record<string, unknown>; record: string }> = [];
  if (message.bookingUrl && whatsAppQuoteCardEnabledFor(env, phone)) {
    forms.push({
      payload: buildQuoteCardInteractive({
        body: message.body,
        footer: message.footer ?? quoteCardFooter(message.expiresAt, hours),
        button: QUOTE_CARD_BUTTON_LABEL,
        url: message.bookingUrl,
      }),
      record: `${message.body}\n[Button: Book now]`,
    });
  }
  forms.push({ payload: { type: "text", text: { preview_url: true, body: `${message.body}${link}` } }, record: `${message.body}${link}` });
  for (const { payload, record } of forms) {
    const sent = await postWhatsAppMessage(env, phone, payload, fetch, 1);
    if (sent.sent && sent.messageId) {
      await recordDiag(store, { lastReplyOkAt: nowIso() });
      await appendWhatsAppChat(store, phone, { from: "assistant", text: record });
      return "accepted";
    }
    if (sent.sent || !whatsAppRejected(sent.error)) {
      logEvent("whatsapp_delivery_unconfirmed", phone, { error: sent.sent ? "accepted without a message id" : sent.error });
      await appendWhatsAppChat(store, phone, { from: "assistant", text: `${record}\n${DELIVERY_UNCONFIRMED}` });
      return "unclear";
    }
    logEvent("whatsapp_book_now_failed", phone, { error: sent.error });
  }
  return "refused";
}

// ---------------------------------------------------------------------------
// The 10% price offer (#1398)
// ---------------------------------------------------------------------------

type OfferEnv = WhatsAppEnv & { TRACKING_STORE: KVNamespace };

/** The quotation this chat last priced, as stored, and only if it is still exactly that journey and price. */
async function quotationForOffer(env: WhatsAppEnv, store: KVNamespace, conversation: WhatsAppConversation, quoteId: string): Promise<QuickQuoteRecord | null> {
  if (!quoteId || quickQuoteIdFromUrl(conversation.lastQuoteUrl) !== quoteId) return null;
  const record = await getQuickQuote(store, quoteId).catch(() => null);
  return record && chatOwnsQuotation(env, conversation, record) ? record : null;
}

const offerQuoteBody = (conversation: WhatsAppConversation) => whatsAppDraftToQuoteBody(whatsAppQuoteLegs(conversation.draft)[0]!.draft);

/**
 * Is the journey they were quoted Belfast ⇄ Dublin, for the owner's offer switch? By its addresses when they say.
 * Otherwise by where this server places the two ends. If neither can tell, it counts as that route.
 */
async function onBelfastDublinOfferRoute(env: WhatsAppEnv, store: KVNamespace, conversation: WhatsAppConversation): Promise<boolean> {
  const draft = whatsAppQuoteLegs(conversation.draft)[0]!.draft;
  const code = draft.airportCode ?? null;
  const pickup = { label: draft.pickupAddress ?? "", airportCode: draft.fromAirport ? code : null };
  const dropoff = { label: draft.dropoffAddress ?? "", airportCode: draft.fromAirport ? null : code };
  if (offerEndKnown(pickup) && offerEndKnown(dropoff)) return isBelfastDublinOfferRoute(pickup, dropoff);
  const priced = await priceQuickQuoteForOffer(offerQuoteBody(conversation), { ...env, TRACKING_STORE: store } as never).catch(() => null);
  // Far too short a road journey to be it, wherever the ends are.
  if (typeof priced?.routeKm === "number" && priced.routeKm < 100) return false;
  if (!priced?.ends.pickup || !priced.ends.dropoff) return true;
  return isBelfastDublinOfferRoute({ ...pickup, ...priced.ends.pickup }, { ...dropoff, ...priced.ends.dropoff });
}

type QuotationOffer = {
  quote: QuickQuoteRecord;
  url: string;
  words: QuoteCardOffer;
  message: QuoteCardMessageInput;
  full: { record: QuickQuoteRecord; url: string };
  follows?: Extract<PriceOfferCheck, { ok: true }>["follows"];
};

/**
 * The owner's offer, with the quotation just priced (#1458): claimed now, so its price, deadline and link are real before
 * they are said. The chat then stands at the offer, and goes back to the full price by itself when it ends. Null: the
 * ordinary quotation goes, and "too expensive" can still be looked at later, as before.
 */
async function offerWithQuotation(env: OfferEnv, phone: string, conversation: WhatsAppConversation, record: QuickQuoteRecord, pricing: OfferPricing): Promise<QuotationOffer | null> {
  const now = new Date();
  const check = await checkPriceOffer(env, record, {}, phone, now, { pricing, withQuotation: true });
  const quote = check.ok ? await issueWhatsAppPriceOffer(env, record, check, now) : null;
  if (!check.ok || !quote) {
    logEvent("whatsapp_quotation_offer_none", phone, { idSuffix: record.id.slice(-6), reason: check.ok ? "not_claimed" : check.reason });
    return null;
  }
  const url = buildQuickQuoteCustomerUrl(quote.id, env.SITE_ORIGIN?.trim() || undefined);
  const full = { record, url: conversation.lastQuoteUrl! };
  conversation.priceOffer = { state: "issued", quoteId: record.id, url, expiresAt: quote.expiresAt!, originalUrl: full.url, originalAmountLabel: record.quotedAmountLabel };
  conversation.discountOffered = true;
  conversation.lastQuoteUrl = url;
  conversation.lastQuoteAmountLabel = quote.quotedAmountLabel;
  const words = buildQuotationOffer(check.amounts, quote.expiresAt!);
  return { quote, url, words, message: { amountLabel: quote.quotedAmountLabel, journey: record.journey, linkHours: 0, offer: words }, full, follows: check.follows };
}

/**
 * The customer finds the fare too high. The time of the promise when a check was really made, the journey can have the
 * offer, and the three-minute timer is set: only then is a check promised. Nothing is claimed yet.
 */
async function startPriceOffer(env: WhatsAppEnv, store: KVNamespace, phone: string, conversation: WhatsAppConversation, quoteId: string): Promise<string | null> {
  const record = await quotationForOffer(env, store, conversation, quoteId);
  if (!record) return null;
  const now = new Date();
  const check = await checkPriceOffer({ ...env, TRACKING_STORE: store } as OfferEnv, record, offerQuoteBody(conversation), phone, now);
  if (!check.ok) {
    logEvent("whatsapp_price_offer_none", phone, { idSuffix: quoteId.slice(-6), reason: check.reason });
    return null;
  }
  const job: PriceOfferJob = {
    kind: "whatsapp-price-offer",
    phone,
    quoteId,
    objectionAt: now.toISOString(),
    dueAt: new Date(now.getTime() + PRICE_OFFER_DELAY_MS).toISOString(),
  };
  const waiting = await schedulePriceOffer(env, job);
  logEvent(waiting ? "whatsapp_price_offer_pending" : "whatsapp_price_offer_none", phone, { idSuffix: quoteId.slice(-6), ...(waiting ? {} : { reason: "no_timer" }) });
  return waiting ? job.objectionAt : null;
}

/** A new price has been worked out: an offer still being checked for the old one is let go. One already sent is not affected. */
function dropPriceOffer(conversation: WhatsAppConversation): void {
  if (!conversation.priceOffer && !conversation.priceCheckOwed) return;
  delete conversation.priceCheckOwed;
  delete conversation.priceOffer;
  delete conversation.discountOffered;
}

/**
 * Three minutes after the objection, inside the customer's own reply runner. Everything is checked again.
 * - Still eligible: one message with the offer.
 * - No longer eligible, or too late: told plainly, once.
 * - They asked something else meanwhile: it waits for a quiet moment, and stays owed to them (#1455).
 * - They declined, changed the journey or are paying, or the owner has stepped in: nothing is sent.
 * asked: they are chasing it at this moment, so it is neither too late nor an interruption.
 * answered: the customer has the answer, or may have it.
 */
export async function sendPriceOfferNow(env: WhatsAppEnv, job: PriceOfferJob, now: Date = new Date(), options: { asked?: boolean } = {}): Promise<{ sent: boolean; answered?: boolean; reason?: string }> {
  const store = env.TRACKING_STORE;
  if (!store) return { sent: false, reason: "no_store" };
  const phone = job.phone;
  const idSuffix = job.quoteId.slice(-6);
  const conversation = await store.get<WhatsAppConversation>(conversationKey(phone), "json").catch(() => null);
  const save = () => store.put(conversationKey(phone), JSON.stringify(conversation), { expirationTtl: CONVERSATION_TTL_SECONDS });
  const promised = pendingPriceCheck(conversation);
  // Not this check any more: another quotation, already answered, or promised again since.
  const promisedAt = conversation?.priceOffer?.state === "checking" ? conversation.priceOffer.objectionAt : undefined;
  const mine = promised?.quoteId === job.quoteId && !(promisedAt && Date.parse(promisedAt) > Date.parse(job.objectionAt));
  /** Nothing was offered: the customer keeps their one offer, for a later objection. owed: the answer is still to come. */
  const stop = async (reason: string, owed = false) => {
    if (conversation && mine) {
      dropPriceOffer(conversation);
      if (owed) conversation.priceCheckOwed = { quoteId: job.quoteId, objectionAt: job.objectionAt };
      await save();
    }
    logEvent("whatsapp_price_offer_stopped", phone, { idSuffix, reason, ...(owed ? { owed } : {}) });
    return { sent: false, reason };
  };

  /** Certainly not delivered, so nothing can be doubled: still owed, and tried again a couple of times. After that, their next message gets it. */
  const refused = async () => {
    const refusals = (job.refusals ?? 0) + 1;
    if (refusals <= PRICE_OFFER_RESENDS) {
      await schedulePriceOffer(env, { ...job, refusals, attempts: 0, firstDueAt: job.firstDueAt ?? job.dueAt, dueAt: new Date(now.getTime() + PRICE_OFFER_RESEND_MS).toISOString() });
    }
    return stop("refused_by_whatsapp", true);
  };

  if (!conversation || !mine) return stop("chat_moved_on");
  if (env.WHATSAPP_BOT_ENABLED?.trim().toLowerCase() === "false") return stop("bot_off", true);
  if (await whatsAppAutomaticMessagesHeld(env as never)) return stop("emergency_stop_or_unknown", true);
  if (await store.get(pausedKey(phone))) return stop("owner_paused");
  if (await whatsAppCustomerOptedOut(store, phone)) return stop("opted_out");
  // Every offer switched off: nothing is sent unasked (#1398). If they ask, they are told there is no reduction.
  if (!options.asked && !anyOffer(await whatsAppOfferPermission(env, phone))) return stop("switched_off", true);
  const chat = await getWhatsAppChat(store, phone).catch(() => null);
  // Without the chat it can't be known whether they have said anything since.
  if (!chat) return stop("chat_unknown", true);
  const since = chat.messages.filter((m) => Date.parse(m.at) > Date.parse(job.objectionAt));
  if (since.some((m) => m.from === "team")) return stop("owner_replied");
  const said = since.filter((m) => m.from === "customer").map((m) => ({ at: Date.parse(m.at), kind: priceCheckMessage(m.text, conversation.draft, now) }));
  if (said.some((m) => m.kind === "declined")) return stop("declined");
  // Another date, time or party was raised, even if the chat could not make it out: never an offer for the old journey, unless
  // they have since confirmed that one.
  const confirmed = said.reduce((last, m, i) => (m.kind === "unchanged" ? i : last), -1);
  if (said.slice(confirmed + 1).some((m) => m.kind === "change")) return stop("journey_change_raised");
  if (!options.asked) {
    // Anything asked before their last chase has had its reply, and they were waiting for this again.
    const chased = said.reduce((last, m, i) => (m.kind === "chase" || m.kind === "unchanged" ? i : last), -1);
    const talked = said.slice(chased + 1).filter((m) => m.kind === "other").at(-1);
    if (talked && now.getTime() < talked.at + PRICE_OFFER_QUIET_MS) {
      const later: PriceOfferJob = { ...job, dueAt: new Date(talked.at + PRICE_OFFER_QUIET_MS).toISOString(), firstDueAt: job.firstDueAt ?? job.dueAt, attempts: 0 };
      await schedulePriceOffer(env, later);
      return stop("chat_active", true);
    }
  }

  // A changed journey is being talked through, or has a price of its own.
  if (conversation.stage !== "quoted" || quickQuoteIdFromUrl(conversation.lastQuoteUrl) !== job.quoteId) return stop("quote_changed");
  const stored = await getQuickQuote(store, job.quoteId).catch(() => undefined);
  if (stored === undefined) return stop("quote_unknown", true);
  if (stored?.status === "paid" || stored?.status === "checkout_created") return stop(stored.status);
  if (stored && !chatOwnsQuotation(env, conversation, stored)) return stop("quote_changed");
  const record = stored && quickQuoteStandsAt(stored, now) ? stored : null;
  const check = record
    ? await checkPriceOffer({ ...env, TRACKING_STORE: store } as OfferEnv, record, offerQuoteBody(conversation), phone, now)
    : { ok: false as const, reason: "not_open" as const };
  if (!check.ok && (check.reason === "already_booked" || check.reason === "checkout_started")) return stop(check.reason);
  // Never put off indefinitely: this long after it was due there is no offer, and they are told so.
  const late = !options.asked && now.getTime() - Date.parse(job.firstDueAt ?? job.dueAt) > PRICE_OFFER_LATEST_MS;

  const footer = "Tap Book now to pay securely.";
  // Atomic, in the table the website offer uses: one offer, however often this runs and whichever channel asks.
  const offered = record && check.ok && !late ? await issueWhatsAppPriceOffer({ ...env, TRACKING_STORE: store } as OfferEnv, record, check, now) : null;
  if (check.ok && offered) {
    const url = buildQuickQuoteCustomerUrl(offered.id, env.SITE_ORIGIN?.trim() || undefined);
    const original = { url: conversation.lastQuoteUrl!, amountLabel: conversation.lastQuoteAmountLabel! };
    conversation.priceOffer = { state: "issued", quoteId: job.quoteId, url, expiresAt: offered.expiresAt!, originalUrl: original.url, originalAmountLabel: original.amountLabel };
    conversation.discountOffered = true;
    delete conversation.priceCheckOwed;
    conversation.lastQuoteUrl = url;
    conversation.lastQuoteAmountLabel = offered.quotedAmountLabel;
    await save();
    // The offer is the one prompt now: the full-price reminder never follows it.
    await cancelWhatsAppFollowUp(store, phone);
    const outcome = await sendBookNowMessage(env, store, phone, { body: buildPriceOfferText(check.amounts, offered.expiresAt!), bookingUrl: url, expiresAt: offered.expiresAt, footer });
    if (outcome === "refused") {
      // Certainly not delivered: the offer is withdrawn and the full price stands.
      await settleWhatsAppPriceOffer({ ...env, TRACKING_STORE: store } as OfferEnv, offered, "not_sent");
      conversation.lastQuoteUrl = original.url;
      conversation.lastQuoteAmountLabel = original.amountLabel;
      conversation.priceOffer = { state: "checking", quoteId: job.quoteId };
      return refused();
    }
    await settleWhatsAppPriceOffer({ ...env, TRACKING_STORE: store } as OfferEnv, offered, outcome === "accepted" ? "accepted" : "uncertain");
    logEvent("whatsapp_price_offer_sent", phone, { idSuffix: offered.id.slice(-6), outcome, savingPence: check.amounts.savingPence });
    return { sent: true, answered: true };
  }

  const reason = late ? "too_late" : check.ok ? "already_had_one" : check.reason;
  conversation.priceOffer = { state: "none", quoteId: job.quoteId };
  conversation.discountOffered = true;
  delete conversation.priceCheckOwed;
  await save();
  logEvent("whatsapp_price_offer_none", phone, { idSuffix, reason });
  // "Still available" is said only when the payment step would take it now.
  const standing = record && (await fareExplanationEligibility(env, store, record, now)).ok ? record : null;
  const outcome = await sendBookNowMessage(env, store, phone, {
    body: buildNoPriceOfferText(standing && { amountLabel: standing.quotedAmountLabel, expiresAt: standing.expiresAt }, late),
    ...(standing ? { bookingUrl: conversation.lastQuoteUrl, expiresAt: standing.expiresAt, footer } : {}),
  });
  if (outcome === "refused") return refused();
  // They have the full price and its button, or may have: the reminder would only repeat it.
  await cancelWhatsAppFollowUp(store, phone);
  return { sent: false, answered: true, reason };
}

/**
 * Re-price the quoted journey with the website engine and a 5% discount, as a new
 * booking link. Null (no offer made) when the quote can't be created.
 */
async function createWhatsAppDiscountOffer(
  env: WhatsAppEnv,
  store: KVNamespace,
  phone: string,
  conversation: WhatsAppConversation,
): Promise<{
  bookingUrl: string;
  amountLabel: string;
  quoteId: string;
  /** The offered quotation as stored (for the fare explanation). */
  record: QuickQuoteRecord;
  /** The discounted journey as priced (for the benefits listed with the offer). */
  journey: WhatsAppBenefitsJourney;
  optionalExpressFeeLabel: string | null;
  linkHours: number;
} | null> {
  // Two one-way prices: no single link to discount, so the value reply is sent instead.
  if (conversation.splitQuote) return null;
  try {
    const quota = await consumeQuickQuoteCreateQuota(store, `whatsapp:${phone}`, QUOTES_PER_CUSTOMER_PER_HOUR);
    if (quota === "limited") return null;
    const priced = await createPricedQuickQuote(
      {
        ...whatsAppDraftToQuoteBody(whatsAppQuoteLegs(conversation.draft)[0]!.draft),
        discountType: "percent",
        discountValue: WHATSAPP_BOOK_NOW_DISCOUNT_PERCENT,
      },
      { ...env, TRACKING_STORE: store },
      { createdByOwner: false },
    );
    if (!priced.ok || priced.record.discountType !== "percent") {
      logEvent("whatsapp_discount_failed", phone, priced.ok ? { reason: "not_applied" } : { status: priced.status, reason: priced.reason });
      return null;
    }
    const pricedJourney = priced.record.journey;
    const express = resolveExpressDropOff({
      airportCode: pricedJourney.airportCode,
      fromAirport: pricedJourney.fromAirport,
      returnJourney: pricedJourney.returnJourney,
      selected: pricedJourney.terminalAccessIncluded === true,
      feesGbp: pricedJourney.terminalAccessFeesGbp,
    });
    const expressFee = express.legs.filter((leg) => !leg.selected).reduce((sum, leg) => sum + leg.feeIfSelectedGbp, 0);
    const optionalExpressFeeLabel = expressFee > 0 ? formatExpressDropOffGbp(expressFee) : null;
    logEvent("whatsapp_discount_offered", phone, {
      idSuffix: priced.record.id.slice(-6),
      quotedAmount: priced.record.quotedAmount,
    });
    return {
      journey: pickQuotedJourneyFacts(pricedJourney),
      optionalExpressFeeLabel,
      linkHours: whatsAppQuoteLinkHours(conversation.draft),
      bookingUrl: priced.bookingUrl,
      amountLabel: priced.record.quotedAmountLabel,
      quoteId: priced.record.id,
      record: priced.record,
    };
  } catch (err) {
    logEvent("whatsapp_discount_failed", phone, { error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

type AvailabilityResult =
  /** requestOnly: bookable as a request the owner approves (short notice / request-only period). */
  | { ok: true; requestOnly: boolean }
  | {
      ok: false;
      leg: WhatsAppJourneyLeg;
      reason: "booked" | "closed" | "notice" | "overnight";
      text: string;
      buttons?: WhatsAppReplyButton[];
    };

/**
 * Same rules as the website before payment: minimum notice, owner "no availability"
 * periods, then Smart Availability against existing bookings (when switched on in the
 * owner dashboard). Each leg is checked on its own so alternative times are for that leg.
 * Fails open on errors so a storage hiccup never blocks quoting.
 */
export async function checkWhatsAppAvailability(
  draft: WhatsAppQuoteDraft,
  store: KVNamespace,
  now = new Date(),
): Promise<AvailabilityResult> {
  try {
    const settings = await getBookingSettings(store);
    const legs: Array<{ leg: WhatsAppJourneyLeg; date?: string; time?: string }> = [
      { leg: "outbound", date: draft.outboundDate, time: draft.outboundTime },
      ...(draft.returnJourney
        ? [{ leg: "return" as const, date: draft.returnDate, time: draft.returnTime }]
        : []),
    ];
    for (const { leg, date, time } of legs) {
      if (!date || !time) continue;
      // Too soon: under the short-notice lead time, or overnight (22:00–07:00) when the owner
      // can't confirm an early short-notice pickup in time. Tell them the real earliest time
      // at once, with a button for it (a customer once tried three times a few minutes apart first).
      const belowLead = isBelowMinimumShortNoticeLead(date, time, now, settings.minimumShortNoticeLeadHours);
      const overnight =
        leg === "outbound" &&
        isWithinMinimumBookingNotice(date, time, now, settings.minimumBookingNoticeHours) &&
        isPickupTooSoonForOwnerOvernight(date, time, now);
      if (belowLead || overnight) {
        const reason = belowLead ? "notice" : "overnight";
        // Airport time safety (Phase 0): on an airport collection the time is the flight
        // arrival time, so no one-tap time is offered that would replace it.
        const airportCollection =
          timeSuggestionRuleForLeg({
            pickupLabel: draft.pickupAddress,
            dropoffLabel: draft.dropoffAddress,
            airportCode: draft.airportCode ?? null,
            isFromAirport: draft.fromAirport ?? null,
          }) === "none";
        const earliest =
          leg === "outbound"
            ? earliestWhatsAppPickup(now, settings.minimumShortNoticeLeadHours, settings.minimumBookingNoticeHours)
            : null;
        return {
          ok: false,
          leg,
          reason,
          text: buildWhatsAppUnavailableReply({
            leg,
            draft,
            reason,
            noticeHours: settings.minimumShortNoticeLeadHours,
            hasAlternatives: false,
            now,
            ...(earliest ? { earliestLabel: describeEarliestPickup(earliest, now), oneTap: !airportCollection } : {}),
          }),
          ...(earliest && !airportCollection
            ? { buttons: buildWhatsAppAlternativeTimeButtons("outbound", [earliest]) }
            : {}),
        };
      }
      const closed = await evaluateOwnerNoAvailabilityFromStore(
        store,
        { tripDate: date, tripTime: time, returnJourney: false, vehicle: "Saloon" },
        now,
      );
      if (closed.blocked) {
        return {
          ok: false,
          leg,
          reason: "closed",
          text: buildWhatsAppUnavailableReply({
            leg,
            draft,
            reason: "closed",
            message: closed.customerMessage,
            hasAlternatives: false,
          }),
        };
      }
      const outbound = leg === "outbound";
      const gate = await enforceCustomerSmartAvailabilityGate({
        store,
        origin: null,
        now,
        booking: {
          pickupLabel: outbound ? draft.pickupAddress : draft.dropoffAddress,
          dropoffLabel: outbound ? draft.dropoffAddress : draft.pickupAddress,
          tripDate: date,
          tripTime: time,
          returnJourney: false,
          vehicle: "Saloon",
          airportCode: draft.airportCode ?? null,
          isFromAirport: draft.fromAirport == null ? null : outbound ? draft.fromAirport : !draft.fromAirport,
        },
      });
      if (gate.blocked) {
        const buttons = buildWhatsAppAlternativeTimeButtons(leg, gate.alternativeTimes);
        return {
          ok: false,
          leg,
          reason: "booked",
          text: buildWhatsAppUnavailableReply({ leg, draft, reason: "booked", hasAlternatives: buttons.length > 0 }),
          buttons,
        };
      }
    }
    // Same rule as checkout: short notice or a request-only period on the outbound pickup.
    const forced =
      draft.outboundDate && draft.outboundTime
        ? await shouldForceShortNotice(
            store,
            {
              tripDate: draft.outboundDate,
              tripTime: draft.outboundTime,
              returnJourney: Boolean(draft.returnJourney),
              returnDate: draft.returnDate ?? "",
              returnTime: draft.returnTime ?? "",
              passengers: draft.passengers,
              suitcases: draft.suitcases,
              vehicle: "Saloon",
            } as unknown as PaidBookingDetails,
            now,
          )
        : null;
    return { ok: true, requestOnly: Boolean(forced?.shortNotice) };
  } catch (err) {
    console.warn(
      JSON.stringify({
        event: "whatsapp_availability_check_failed",
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return { ok: true, requestOnly: false };
  }
}

async function notifyOwnerOfHandoff(
  env: WhatsAppEnv,
  phone: string,
  profileName: string | undefined,
  conversation: WhatsAppConversation,
  assistantPaused: boolean,
  reason: "asked" | "out_of_area" = "asked",
): Promise<void> {
  const d = conversation.draft;
  const outOfArea = reason === "out_of_area";
  const lines = [
    outOfArea
      ? `Out-of-area WhatsApp enquiry: neither end is in Greater Belfast or at an airport, so no price was given. The customer was told the team will check it and reply.`
      : `A WhatsApp customer asked to speak to the team.`,
    ``,
    `Name: ${profileName || "—"}`,
    `WhatsApp: +${phone}`,
    `Reply from the business number: Owner dashboard → More → WhatsApp chats.`,
    ``,
    d.pickupAddress ? `From: ${d.pickupAddress}` : "",
    d.dropoffAddress ? `To: ${d.dropoffAddress}` : "",
    d.outboundDate ? `Date: ${d.outboundDate}${d.outboundTime ? ` at ${d.outboundTime}` : ""}` : "",
    d.returnJourney ? `Return: ${d.returnDate ?? "?"}${d.returnTime ? ` at ${d.returnTime}` : ""}` : "",
    d.passengers != null ? `Passengers: ${d.passengers}` : "",
    d.suitcases != null ? `Suitcases: ${d.suitcases}` : "",
    d.flightNumber ? `Flight: ${d.flightNumber}` : "",
    conversation.lastQuoteAmountLabel ? `Last quote: ${conversation.lastQuoteAmountLabel}` : "",
  ].filter((line, i, all) => line !== "" || (i > 0 && all[i - 1] !== ""));
  // The whole conversation so far, so the owner can pick it up without asking again.
  const store = env.TRACKING_STORE;
  const chat = store ? await getWhatsAppChat(store, phone).catch(() => null) : null;
  const transcript = chat ? formatWhatsAppChatTranscript(chat) : "";
  if (transcript) {
    lines.push("", "Conversation so far:", "", transcript);
  }
  lines.push(
    "",
    outOfArea
      ? "The assistant is paused for this customer until you hand it back on the dashboard (Owner dashboard → More → WhatsApp chats). It won't restart on its own."
      : assistantPaused
      ? "The assistant is paused for this customer until you hand it back on the dashboard (or 30 minutes after the last reply)."
      : "The assistant couldn't answer this and told the customer the team will reply. It is still answering them.",
  );
  try {
    const sent = await trySendOwnerOperationalEmail(env, {
      to: env.BOOKING_TO_EMAIL?.trim() || "bookings@myairporttaxini.co.uk",
      subject: outOfArea
        ? `WhatsApp: out-of-area journey to check — ${profileName || `+${phone}`}`
        : `WhatsApp: ${profileName || `+${phone}`} wants to speak to you`,
      body: lines.join("\n"),
    });
    if (!sent.sent) logEvent("whatsapp_handoff_email_failed", phone);
    // Already sent in full: the "chat finished" email then only adds what follows.
    if (sent.sent && store && chat && transcript) await markWhatsAppChatEmailed(store, chat, nowIso());
  } catch {
    logEvent("whatsapp_handoff_email_failed", phone);
  }
}

/** One booking line for the assistant (the customer's own booking: full journey details). */
function bookingLineForAi(b: PaidBookingRecord): string {
  const when = [b.tripDate, b.tripTime].filter(Boolean).join(" at ");
  const back = b.returnJourney ? `; return ${[b.returnDate, b.returnTime].filter(Boolean).join(" at ")}` : "";
  const flight = b.flightNumber ? `, flight ${b.flightNumber}` : "";
  const who = b.customerName ? `, booked by ${b.customerName}` : "";
  const people = b.passengers ? `, ${b.passengers} passenger${b.passengers === 1 ? "" : "s"}` : "";
  const status =
    b.status === "cancelled" || b.status === "refunded" ? " (CANCELLED)" : b.status === "partially_refunded" ? " (part refunded)" : "";
  return `- ${displayBookingReference(b)}${status}: ${b.pickupLabel} to ${b.dropoffLabel}, ${when}${flight}${back}${people}${who}`;
}

/** Customer booking references (MAT-1234) in these texts, newest text first, no repeats. */
export function bookingRefsIn(texts: Array<string | undefined>): string[] {
  const refs: string[] = [];
  for (const text of texts) {
    for (const m of String(text ?? "").matchAll(/\bMAT\s*-?\s*(\d{4})\b/gi)) {
      const ref = normalizeCustomerBookingReference(`MAT-${m[1]}`);
      if (ref && !refs.includes(ref)) refs.push(ref);
    }
  }
  return refs.slice(0, 3);
}

/** A message that is just a booking reference (maybe with hi / thanks), nothing to discuss. */
export function isBookingRefOnlyMessage(text: string): boolean {
  const rest = text
    .replace(/\bMAT\s*-?\s*\d{4}\b/gi, " ")
    .toLowerCase()
    .replace(/\b(hi|hello|hey|thanks|thank you|cheers|please|my|booking|ref|reference|is|it's|its|here|number|no)\b/g, " ")
    .replace(/[^a-z]+/g, "");
  return rest.length === 0 || isWhatsAppBookingCheckQuestion(text);
}

async function isOwnBookingRef(store: KVNamespace, phone: string, ref: string): Promise<boolean> {
  try {
    const paid = await getPaidBookingRecordByCustomerReference(store, ref);
    return Boolean(paid && sameCustomerPhone(paid.mobileNumber, phone));
  } catch {
    return false;
  }
}

/**
 * What the assistant knows about the customer's bookings: their upcoming bookings on this
 * WhatsApp number, plus any MAT- reference they have sent, looked up (11 Nov 2026 — the
 * bot used to say it couldn't find a booking even after being given the reference).
 * A reference booked under another mobile is confirmed without personal details: the
 * references are short, so details are only shared with the number that booked.
 */
export async function describeBookingsForAi(
  store: KVNamespace,
  phone: string,
  texts: Array<string | undefined>,
): Promise<string | undefined> {
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const b of (await findCustomerUpcomingBookings(store, phone)).slice(0, 3)) {
    seen.add(displayBookingReference(b));
    lines.push(bookingLineForAi(b));
  }
  for (const ref of bookingRefsIn(texts)) {
    if (seen.has(ref)) continue;
    seen.add(ref);
    let paid: PaidBookingRecord | null = null;
    try {
      paid = await getPaidBookingRecordByCustomerReference(store, ref);
    } catch (err) {
      logEvent("whatsapp_booking_lookup_failed", phone, { error: err instanceof Error ? err.message : String(err) });
    }
    if (paid && sameCustomerPhone(paid.mobileNumber, phone)) {
      lines.push(bookingLineForAi(paid));
    } else if (paid) {
      const when = paid.tripDate ? ` for ${paid.tripDate}` : "";
      lines.push(
        `- ${ref}: a real booking${when}, but made with a different mobile number. Tell them you've found it, but don't share its addresses, name or other details. Changes or questions about it go to the team (handoff), who will check it with them.`,
      );
    } else {
      lines.push(
        `- ${ref}: no booking found with this reference (it may be mistyped, or booked another way). Don't ask for the reference again: say you couldn't find it and the team will check it for them (handoff).`,
      );
    }
  }
  logEvent("whatsapp_booking_context", phone, { lines: lines.length });
  return lines.length ? lines.join("\n") : undefined;
}

/**
 * Claude-led reply (website FAQs/terms only): responds to whatever the customer said
 * and, mid-quote, asks for the next journey detail in its own words. Null keeps the
 * fixed fallback reply.
 */
/**
 * Whether quotes ask for the pickup date and time before the price: only while the evening,
 * night or weekend surcharge is on in the owner dashboard. Asks on any error (the safe side).
 */
export async function whatsAppAsksSchedule(store: KVNamespace): Promise<boolean> {
  try {
    return quoteNeedsScheduleUpFront(await getOwnerPricingSettings(store));
  } catch {
    return true;
  }
}

/**
 * The owner's "Always include Belfast airport access charges" switch, so the assistant never says
 * terminal access is extra while it is in every price (or the other way round). Off if unreadable.
 */
async function whatsAppBelfastTerminalAccessIncluded(store: KVNamespace): Promise<boolean> {
  try {
    return isTerminalAccessAlwaysIncluded((await getOwnerPricingSettings(store)).terminalAccess);
  } catch {
    return false;
  }
}

/** The earliest bookable pickup right now, for Claude (undefined if settings can't be read). */
async function whatsAppEarliestPickupLabel(store: KVNamespace, now = new Date()): Promise<string | undefined> {
  try {
    const settings = await getBookingSettings(store);
    const earliest = earliestWhatsAppPickup(now, settings.minimumShortNoticeLeadHours, settings.minimumBookingNoticeHours);
    return describeEarliestPickup(earliest, now);
  } catch {
    return undefined;
  }
}

/** One Claude-led turn; null when Claude is unavailable (the rules flow then answers). */
async function decideWithClaude(
  env: WhatsAppEnv,
  store: KVNamespace,
  phone: string,
  existing: WhatsAppConversation | null,
  said: string,
  profileName: string | undefined,
  scheduleUpFront = true,
): Promise<ClaudeLedDecision | null> {
  try {
    const chat = await getWhatsAppChat(store, phone);
    // The message itself was just logged; send the turns before it for context.
    const recentChat = (chat?.messages ?? [])
      .slice(-CHAT_HISTORY_FOR_AI - 1, -1)
      .map(chatLineForAi)
      .join("\n");
    const bookingInfo = await describeBookingsForAi(store, phone, [said, recentChat]);
    // A concert at the pickup / destination on its date: the assistant says so (12 Nov 2026).
    const d = existing?.draft;
    const eventMatch = matchWhatsAppEvent({
      addresses: [d?.pickupAddress, d?.dropoffAddress],
      dates: [d?.outboundDate, d?.returnDate],
      text: said,
    });
    const eventInfo = eventMatch ? describeWhatsAppEventForAi(eventMatch) : undefined;
    const context = buildClaudeLedContext({
      conversation: existing,
      message: said,
      recentChat,
      profileName,
      bookingInfo,
      eventInfo,
      quoteFormAvailable: whatsAppQuoteFormEnabled(env, phone),
      scheduleUpFront,
      earliestPickupLabel: await whatsAppEarliestPickupLabel(store),
      belfastTerminalAccessIncluded: await whatsAppBelfastTerminalAccessIncluded(store),
    });
    const turn = await claudeLedClient.turn(env, context);
    if (!turn) return null;
    return applyClaudeLedTurn(existing, turn, { quickChoices: whatsAppQuickChoicesEnabled(env, phone), scheduleUpFront });
  } catch (err) {
    logEvent("whatsapp_claude_led_failed", phone, { error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

async function answerCustomerQuestion(
  env: WhatsAppEnv,
  store: KVNamespace,
  phone: string,
  message: string,
  conversation: WhatsAppConversation,
  task: WhatsAppAiTask,
): Promise<{ text: string; handoff: boolean; startQuote: boolean; endChat: boolean } | null> {
  try {
    const chat = await getWhatsAppChat(store, phone);
    // The message itself was just logged; send the turns before it for context.
    const recentChat = (chat?.messages ?? [])
      .slice(-CHAT_HISTORY_FOR_AI - 1, -1)
      .map(chatLineForAi)
      .join("\n");
    const draft = conversation.draft;
    const collected = describeWhatsAppDraft(draft);
    // Their booking, so a flight update is passed on without asking for a reference (7 Nov 2026).
    const booking = await describeBookingsForAi(store, phone, [message, recentChat]);
    const answer = await answerWhatsAppQuestion(env, message, {
      recentChat,
      booking,
      belfastTerminalAccessIncluded: await whatsAppBelfastTerminalAccessIncluded(store),
      cancellationNote: freeCancellationClosedAssistantNote(draft),
      journey: collected
        ? {
            collected,
            stage: conversation.stage,
            quotedPrice: conversation.lastQuoteAmountLabel,
          }
        : undefined,
      declined: Boolean(task.declined),
      askFor:
        !task.declined && task.askFor && conversation.stage === "collecting"
          ? {
              detail: describeWhatsAppField(task.askFor),
              example: buildWhatsAppQuestion(task.askFor),
              justUpdated: Boolean(task.justUpdated),
            }
          : undefined,
      priceObjection: Boolean(task.priceObjection),
      discountOffered: Boolean(conversation.discountOffered),
      ...((note) => (note ? { priceOfferNote: note } : {}))(whatsAppPriceOfferNoteFor(conversation)),
    });
    if (!answer) return null;
    const endChat = Boolean(task.declined || answer.endChat) && !answer.handoff;
    logEvent("whatsapp_ai_answer", phone, { handoff: answer.handoff, askFor: task.askFor ?? null, endChat });

    let text = answer.text;
    if (endChat) {
      // The customer is done: never tack a journey question onto a goodbye.
    } else if (answer.handoff) {
      text += `\n\nI've passed this to our team and they'll reply to you here shortly.`;
    } else if (task.askFor && task.justUpdated && conversation.stage === "collecting" && !text.includes("?")) {
      // Safety net: the quote must keep moving when the customer is giving details.
      text += `\n\n${buildWhatsAppQuestion(task.askFor)}`;
    }
    return { text, handoff: answer.handoff, startQuote: answer.startQuote && !endChat, endChat };
  } catch (err) {
    logEvent("whatsapp_ai_answer_failed", phone, { error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

/**
 * Driver contact for the customer's own journey (matched on the WhatsApp number they
 * booked with). No journey, or no number on file: say so and email the owner.
 */
async function replyWithDriverContact(
  env: WhatsAppEnv,
  store: KVNamespace,
  phone: string,
  profileName: string | undefined,
  isTeamPhone: boolean,
): Promise<void> {
  let text: string | null = null;
  let foundJob = false;
  try {
    const today = todayLondonDate();
    const jobs = await listTrackingJobsForDateRange(store, addCalendarDays(today, -1), addCalendarDays(today, 1));
    const job = pickDriverContactJob(jobs, phone);
    if (job) {
      foundJob = true;
      const owner = await getDriverVehicleProfile(store, OWNER_VEHICLE_PROFILE_KEY);
      const driver = resolveWhatsAppDriverContact(job, owner);
      logEvent("whatsapp_driver_contact", phone, { found: true, hasMobile: Boolean(driver.mobile) });
      if (driver.mobile) text = buildWhatsAppDriverContactReply(job, driver);
    } else {
      logEvent("whatsapp_driver_contact", phone, { found: false });
    }
  } catch (err) {
    logEvent("whatsapp_driver_contact_failed", phone, { error: err instanceof Error ? err.message : String(err) });
  }
  if (text) {
    await reply(env, phone, text);
    return;
  }
  await reply(env, phone, foundJob ? WHATSAPP_DRIVER_NO_NUMBER_REPLY : WHATSAPP_DRIVER_NOT_FOUND_REPLY);
  if (!isTeamPhone) {
    const existing = await store.get<WhatsAppConversation>(conversationKey(phone), "json");
    await notifyOwnerOfHandoff(env, phone, profileName, existing ?? newWhatsAppConversation(), false);
  }
}

/**
 * Booking details for the customer's own bookings only: matched on the WhatsApp
 * number they booked with (a reference from another phone is not disclosed).
 */
async function replyWithBookingDetails(
  env: WhatsAppEnv,
  store: KVNamespace,
  phone: string,
  bookingRef: string | null,
): Promise<void> {
  let bookings: PaidBookingRecord[] = [];
  try {
    if (bookingRef) {
      const paid = await getPaidBookingRecordByCustomerReference(store, bookingRef);
      if (paid && sameCustomerPhone(paid.mobileNumber, phone)) bookings = [paid];
    } else {
      const upcoming = await listUpcomingPaidBookings(store, { pastDays: 1, futureDays: 180, limit: 250 });
      bookings = upcoming.filter((b) => sameCustomerPhone(b.mobileNumber, phone));
    }
  } catch (err) {
    logEvent("whatsapp_booking_lookup_failed", phone, { error: err instanceof Error ? err.message : String(err) });
  }

  const found = upcomingCustomerBookings(bookings).slice(0, 3);
  logEvent("whatsapp_booking_details", phone, { byRef: Boolean(bookingRef), found: found.length });
  if (!found.length) {
    await reply(env, phone, WHATSAPP_BOOKING_NOT_FOUND_REPLY);
    return;
  }
  const origin = (env.SITE_ORIGIN?.trim() || "https://www.myairporttaxini.co.uk").replace(/\/$/, "");
  for (const paid of found) {
    const manageUrl = paid.manageBookingToken ? buildManageBookingUrl(origin, paid.manageBookingToken) : null;
    await reply(env, phone, buildWhatsAppBookingDetails(paid, { manageUrl }));
  }
}

async function replyWithPickupInfo(
  env: WhatsAppEnv,
  store: KVNamespace,
  phone: string,
  bookingRef: string | null,
): Promise<void> {
  let bookings: PaidBookingRecord[] = [];
  try {
    if (bookingRef) {
      const paid = await getPaidBookingRecordByCustomerReference(store, bookingRef);
      // Only for the number the booking was made with: a reference alone must not reveal when and
      // where someone is being collected (a reference from another phone looks like no booking).
      if (paid && sameCustomerPhone(paid.mobileNumber, phone)) bookings = [paid];
    } else {
      const upcoming = await listUpcomingPaidBookings(store, { pastDays: 1, futureDays: 120, limit: 250 });
      bookings = upcoming.filter((b) => sameCustomerPhone(b.mobileNumber, phone));
    }
  } catch (err) {
    logEvent("whatsapp_pickup_lookup_failed", phone, { error: err instanceof Error ? err.message : String(err) });
  }

  const next = upcomingAirportCollections(bookings)[0];
  // Owner, 25 Dec 2026: a Belfast pickup booked with the free option is collected from the paid
  // pickup area while the switch is on, so the assistant says what the collection email says.
  const info = next
    ? buildWhatsAppPickupInfo({ ...next, terminalAccessAlwaysIncluded: await whatsAppBelfastTerminalAccessIncluded(store) })
    : null;
  logEvent("whatsapp_pickup_info", phone, { byRef: Boolean(bookingRef), found: Boolean(info) });
  if (!info) {
    await reply(
      env,
      phone,
      bookingRef
        ? `I couldn't find an upcoming airport pickup for ${bookingRef}. Please check the reference in your confirmation email, or reply *NEW* for a quote.`
        : WHATSAPP_PICKUP_NOT_FOUND_REPLY,
    );
    return;
  }
  await reply(env, phone, info.text);
  if (info.mapImageUrl) {
    const sent = await sendWhatsAppImage(env, phone, info.mapImageUrl);
    await appendWhatsAppChat(store, phone, { from: "assistant", text: `[Map image: ${info.mapImageUrl}]`, failed: !sent.sent });
    if (!sent.sent) logEvent("whatsapp_pickup_map_failed", phone, { error: sent.error });
  }
  if (info.pin) {
    const sent = await sendWhatsAppLocation(env, phone, info.pin);
    await appendWhatsAppChat(store, phone, { from: "assistant", text: `[Location pin: ${info.pin.name}]`, failed: !sent.sent });
    if (!sent.sent) logEvent("whatsapp_pickup_pin_failed", phone, { error: sent.error });
  }
}

/** True when WhatsApp accepted the message. */
async function reply(
  env: WhatsAppEnv,
  phone: string,
  text: string,
  buttons?: WhatsAppReplyButton[],
  list?: WhatsAppReplyList,
  headerImageUrl?: string,
): Promise<boolean> {
  const store = env.TRACKING_STORE;
  if (list?.rows.length) {
    const withList = await sendWhatsAppList(env, phone, text, list);
    if (withList.sent) {
      await recordDiag(store, { lastReplyOkAt: nowIso() });
      await appendWhatsAppChat(store, phone, {
        from: "assistant",
        text: `${text}\n[List: ${list.rows.map((r) => r.title).join(" | ")}]`,
      });
      return true;
    }
    logEvent("whatsapp_list_failed", phone, { error: withList.error });
  }
  if (buttons?.length) {
    let withButtons = await sendWhatsAppButtons(env, phone, text, buttons, fetch, headerImageUrl);
    if (!withButtons.sent && headerImageUrl) {
      // Banner refused (e.g. image unreachable): the quote still goes out, just without it.
      logEvent("whatsapp_banner_failed", phone, { error: withButtons.error });
      withButtons = await sendWhatsAppButtons(env, phone, text, buttons);
    }
    if (withButtons.sent) {
      await recordDiag(store, { lastReplyOkAt: nowIso() });
      await appendWhatsAppChat(store, phone, {
        from: "assistant",
        text: `${text}\n[Buttons: ${buttons.map((b) => b.title).join(" | ")}]`,
      });
      return true;
    }
    logEvent("whatsapp_buttons_failed", phone, { error: withButtons.error });
  }
  const result = await sendWhatsAppText(env, phone, text);
  await appendWhatsAppChat(store, phone, { from: "assistant", text, failed: !result.sent });
  if (result.sent) {
    await recordDiag(store, { lastReplyOkAt: nowIso() });
  } else {
    logEvent("whatsapp_send_failed", phone, { error: result.error });
    await recordDiag(store, { lastReplyError: { at: nowIso(), error: String(result.error ?? "unknown").slice(0, 300) } });
  }
  return result.sent;
}

/** WhatsApp only allows free-form replies within 24h of the customer's last message. */
const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

export type OwnerWhatsAppReplyResult =
  | { ok: true; assistantPaused: boolean }
  | { error: string; status: number };

/**
 * Owner dashboard: reply to a customer from the assistant's own number, in the same chat.
 * The assistant then stays quiet for that customer (handoff hours) so it never talks over you.
 */
export async function ownerReplyToWhatsAppChat(
  env: WhatsAppEnv,
  rawPhone: string,
  rawText: string,
  now: Date = new Date(),
  sendId = "",
): Promise<OwnerWhatsAppReplyResult> {
  const store = env.TRACKING_STORE;
  if (!store || !whatsAppCloudConfigured(env)) return { error: "WhatsApp is not configured", status: 503 };
  const phone = rawPhone.replace(/\D/g, "");
  const text = rawText.trim();
  if (!phone) return { error: "Missing phone", status: 400 };
  if (!text) return { error: "Type a message first", status: 400 };
  if (text.length > 4000) return { error: "Message is too long", status: 400 };
  const chat = await getWhatsAppChat(store, phone);
  if (!chat) return { error: "Chat not found", status: 404 };
  const lastCustomer = [...chat.messages].reverse().find((m) => m.from === "customer");
  const lastAt = lastCustomer ? Date.parse(lastCustomer.at) : NaN;
  if (!Number.isFinite(lastAt) || now.getTime() - lastAt >= SERVICE_WINDOW_MS) {
    return {
      error:
        "It's more than 24 hours since this customer last messaged, so WhatsApp won't deliver a normal reply from the business number. Message them from your own WhatsApp instead.",
      status: 409,
    };
  }
  // Duplicate-send guard (double tap / retry): one WhatsApp message per dashboard sendId.
  const guardKey = sendId.trim() ? `whatsapp:owner-send:${sendId.trim().slice(0, 80)}` : "";
  if (guardKey) {
    const previous = await store.get(guardKey);
    if (previous === "sending") return { error: "This message is already being sent.", status: 409 };
    if (previous) return { ok: true, assistantPaused: true };
    await store.put(guardKey, "sending", { expirationTtl: 60 * 60 * 24 });
  }
  const sent = await sendWhatsAppText(env, phone, text);
  await appendWhatsAppChat(store, phone, { from: "team", text, failed: !sent.sent });
  if (guardKey) {
    if (sent.sent) await store.put(guardKey, "sent", { expirationTtl: 60 * 60 * 24 });
    else await store.delete(guardKey);
  }
  if (!sent.sent) {
    logEvent("whatsapp_owner_reply_failed", phone, { error: sent.error });
    return { error: `WhatsApp didn't accept the message: ${String(sent.error ?? "unknown error")}`, status: 502 };
  }
  await pauseAfterOwnerReply(env, store, phone);
  await cancelWhatsAppFollowUp(store, phone);
  logEvent("whatsapp_owner_reply_sent", phone);
  return { ok: true, assistantPaused: true };
}

/** Owner dashboard: let the assistant answer this customer again. */
export async function resumeWhatsAppAssistant(env: WhatsAppEnv, rawPhone: string): Promise<void> {
  const phone = rawPhone.replace(/\D/g, "");
  if (env.TRACKING_STORE && phone) await env.TRACKING_STORE.delete(pausedKey(phone));
}

export async function isWhatsAppAssistantPaused(store: KVNamespace, rawPhone: string): Promise<boolean> {
  const phone = rawPhone.replace(/\D/g, "");
  return Boolean(phone) && Boolean(await store.get(pausedKey(phone)));
}

/** A follow-up handed to the customer's reply runner (stored there like a webhook, run by its alarm). */
export type WhatsAppFollowUpJob = { kind: "whatsapp-follow-up"; record: WhatsAppFollowUp };

export function isWhatsAppFollowUpJob(value: unknown): value is WhatsAppFollowUpJob {
  const job = value as Partial<WhatsAppFollowUpJob> | null;
  return job?.kind === "whatsapp-follow-up" && typeof job.record?.phone === "string" && typeof job.record?.quoteId === "string";
}

/** One reminder per quotation, ever: set just before sending (a second cron pass or runner retry finds it). */
const followUpSentKey = (quoteId: string) => `whatsapp:followup:sent:${quoteId}`;

/**
 * Why this reminder must not go now, or null when it may. Checked when the cron picks it up and
 * again just before it is sent (the reply runner may run it a little later).
 */
async function whatsAppFollowUpBlocked(
  env: WhatsAppEnv,
  store: KVNamespace,
  record: WhatsAppFollowUp,
  now: Date,
  options: { checkChat: boolean },
): Promise<{ reason: string } | { quote: QuickQuoteRecord }> {
  if (env.WHATSAPP_BOT_ENABLED?.trim().toLowerCase() === "false") return { reason: "bot_off" };
  if (!whatsAppFollowUpDelayMs(env.WHATSAPP_FOLLOW_UP_MINUTES)) return { reason: "follow_ups_off" };
  if (!isInsideWhatsAppServiceWindow(record, now)) return { reason: "outside_service_window" };
  if (await whatsAppAutomaticMessagesHeld(env as never)) return { reason: "emergency_stop_or_unknown" };
  if (await store.get(pausedKey(record.phone))) return { reason: "owner_paused" };
  if (await store.get(followUpSentKey(record.quoteId))) return { reason: "already_sent" };
  // A newer quotation has its own reminder: this one is superseded.
  const current = await getWhatsAppFollowUp(store, record.phone);
  if (current && current.quoteId !== record.quoteId) return { reason: "superseded" };
  const quote = await getQuickQuote(store, record.quoteId).catch(() => null);
  if (!quote) return { reason: "quote_missing" };
  if (quote.status === "paid" || quote.status === "cancelled" || quote.status === "expired") return { reason: `quote_${quote.status}` };
  // Five minutes on, a payment page means they are paying now.
  if (record.quick && quote.status !== "open") return { reason: "checkout_started" };
  const expires = Date.parse(quote.expiresAt ?? "");
  if (Number.isFinite(expires) && expires - now.getTime() < WHATSAPP_FOLLOW_UP_MIN_REMAINING_MS) return { reason: "quote_expiring" };
  if (options.checkChat) {
    // The customer has written since the reminder was scheduled (a question, "stop", a new quote):
    // they are talking to us, so the reminder is dropped rather than sent over the conversation.
    const chat = await getWhatsAppChat(store, record.phone).catch(() => null);
    const since = Date.parse(record.lastCustomerAt);
    const spoke = chat?.messages.some((m) => m.from === "customer" && Date.parse(m.at) > since);
    if (spoke) return { reason: "customer_active" };
  }
  return { quote };
}

/**
 * Sends one due reminder: the branded quotation message (personal picture, "Book now" button) with
 * reminder wording, else the text reminder. `picture` is true only inside the reply runner, which has
 * the processing time to draw it; elsewhere the brand banner is used.
 */
export async function sendWhatsAppFollowUpNow(
  env: WhatsAppEnv,
  record: WhatsAppFollowUp,
  options: { picture: boolean; now?: Date },
): Promise<{ sent: boolean; reason?: string; header?: string }> {
  const store = env.TRACKING_STORE;
  const now = options.now ?? new Date();
  if (!store) return { sent: false, reason: "no_store" };
  // They were promised a price check and it is unanswered (#1455): never "would you like to book?" at the full price. If its own
  // timer was lost, this is where it is answered.
  const promised = pendingPriceCheck(await store.get<WhatsAppConversation>(conversationKey(record.phone), "json").catch(() => null));
  if (promised?.quoteId === record.quoteId) {
    if (now.getTime() >= Date.parse(promised.dueAt) && isInsideWhatsAppServiceWindow(record, now)) {
      await sendPriceOfferNow(env, { kind: "whatsapp-price-offer", phone: record.phone, quoteId: promised.quoteId, objectionAt: promised.objectionAt, dueAt: promised.dueAt }, now);
    }
    logEvent("whatsapp_follow_up_skipped", record.phone, { idSuffix: record.quoteId.slice(-6), reason: "price_check_unanswered" });
    return { sent: false, reason: "price_check_unanswered" };
  }
  const checked = await whatsAppFollowUpBlocked(env, store, record, now, { checkChat: true });
  if ("reason" in checked) {
    logEvent("whatsapp_follow_up_skipped", record.phone, { idSuffix: record.quoteId.slice(-6), reason: checked.reason });
    return { sent: false, reason: checked.reason };
  }
  const quote = checked.quote;
  // Claimed before sending: never twice, even if the send below fails or the runner retries.
  await store.put(followUpSentKey(record.quoteId), now.toISOString(), { expirationTtl: 60 * 60 * 24 * 3 });
  const phone = record.phone;
  // The stored quotation, exactly as quoted: no re-pricing, the original link, the time it really has left.
  const words = { journey: quote.journey, expiresAt: quote.expiresAt, now };
  if (whatsAppQuoteCardEnabledFor(env, phone)) {
    const card = await sendWhatsAppQuoteCard(env, phone, {
      amountLabel: record.amountLabel,
      journey: quote.journey,
      now,
      linkHours: 0,
      bookingUrl: record.bookingUrl,
      staticBannerUrl: WHATSAPP_BRAND_HEADER_URL,
      picture: options.picture,
      messageText: (withPicture) => buildWhatsAppFollowUpCardText(record, words, withPicture),
    });
    logEvent("whatsapp_follow_up_card", phone, {
      sent: card.sent,
      header: card.header,
      renderMs: card.renderMs,
      uploadMs: card.uploadMs,
      pictureError: card.pictureError,
      error: card.error,
    });
    if (card.sent) {
      await recordDiag(store, { lastReplyOkAt: nowIso() });
      await appendWhatsAppChat(store, phone, {
        from: "assistant",
        text: `${card.body}\n[Reminder | ${card.header === "picture" ? "Quotation picture" : "Banner"} | Button: Book now]`,
      });
      logEvent("whatsapp_follow_up_sent", phone, { idSuffix: record.quoteId.slice(-6), discount: false, header: card.header });
      return { sent: true, header: card.header };
    }
    if (!card.safeToFallBack) {
      // No answer from WhatsApp: it may have arrived, so nothing else is sent.
      await appendWhatsAppChat(store, phone, { from: "assistant", text: card.body, failed: true });
      return { sent: false, reason: "card_unconfirmed" };
    }
  }
  // Picture quotations switched off, or WhatsApp refused the branded message: the text reminder.
  // No 5% "book now" offer here — the owner stopped discounting customers who simply haven't booked (11 Nov 2026).
  await reply(env, phone, buildWhatsAppFollowUpText(record, words));
  logEvent("whatsapp_follow_up_sent", phone, { idSuffix: record.quoteId.slice(-6), discount: false, header: "text" });
  return { sent: true, header: "text" };
}

/**
 * Cron: one reminder to customers who got a WhatsApp quote but haven't booked, an hour after their
 * last message and inside the 24h service window. The cron only picks reminders up: each one is
 * handed to that customer's reply runner, which has the processing time to draw the personal picture
 * (the cron has about 10 ms) and answers that customer one message at a time.
 */
export async function processWhatsAppFollowUps(
  env: WhatsAppEnv,
  now: Date = new Date(),
): Promise<{ sent: number; queued: number; skipped: number }> {
  const result = { sent: 0, queued: 0, skipped: 0 };
  const store = env.TRACKING_STORE;
  if (!store || !whatsAppCloudConfigured(env) || !whatsAppFollowUpDelayMs(env.WHATSAPP_FOLLOW_UP_MINUTES)) return result;
  if (env.WHATSAPP_BOT_ENABLED?.trim().toLowerCase() === "false") return result;
  for (const phone of await listDueWhatsAppFollowUps(store, now)) {
    const record = await getWhatsAppFollowUp(store, phone);
    // Claim first: a reminder is picked up at most once, even if what follows fails.
    await cancelWhatsAppFollowUp(store, phone);
    if (!record) {
      result.skipped += 1;
      continue;
    }
    const checked = await whatsAppFollowUpBlocked(env, store, record, now, { checkChat: false });
    if ("reason" in checked) {
      logEvent("whatsapp_follow_up_skipped", phone, { idSuffix: record.quoteId.slice(-6), reason: checked.reason });
      result.skipped += 1;
      continue;
    }
    if (env.WHATSAPP_REPLY_RUNNER && whatsAppQuoteCardEnabledFor(env, phone)) {
      try {
        const runner = env.WHATSAPP_REPLY_RUNNER.get(env.WHATSAPP_REPLY_RUNNER.idFromName(phone));
        const job: WhatsAppFollowUpJob = { kind: "whatsapp-follow-up", record };
        const queued = await runner.fetch("https://whatsapp-runner/enqueue", { method: "POST", body: JSON.stringify(job) });
        if (queued.ok) {
          logEvent("whatsapp_follow_up_queued", phone, { idSuffix: record.quoteId.slice(-6) });
          result.queued += 1;
          continue;
        }
      } catch (err) {
        console.error(
          JSON.stringify({ event: "whatsapp_follow_up_enqueue_failed", error: err instanceof Error ? err.message : String(err) }),
        );
      }
    }
    // No runner (or it could not take the job): sent here, with the brand banner instead of the picture.
    const sent = await sendWhatsAppFollowUpNow(env, record, { picture: false, now });
    if (sent.sent) result.sent += 1;
    else result.skipped += 1;
  }
  return result;
}

/**
 * Cron: email the owner each WhatsApp chat once it has gone quiet (5 minutes),
 * with the messages since the last email, so the assistant's answers can be checked.
 */
export async function processWhatsAppChatEmails(
  env: WhatsAppEnv,
  now: Date = new Date(),
): Promise<{ sent: number; errors: number }> {
  const result = { sent: 0, errors: 0 };
  // Off by default (owner, Oct 2026): only email when a customer needs to speak to the owner
  // (notifyOwnerOfHandoff). Set WHATSAPP_CHAT_EMAILS="true" to get every chat again.
  if (env.WHATSAPP_CHAT_EMAILS?.trim().toLowerCase() !== "true") return result;
  const store = env.TRACKING_STORE;
  if (!store || !whatsAppCloudConfigured(env)) return result;
  const due = (await listWhatsAppChats(store, 500)).filter((c) => isWhatsAppChatDueForEmail(c, now)).slice(0, 20);
  for (const summary of due) {
    try {
      const chat = await getWhatsAppChat(store, summary.phone);
      if (!chat) continue;
      const transcript = formatWhatsAppChatTranscript(chat, chat.emailedAt);
      if (!transcript) {
        await markWhatsAppChatEmailed(store, chat, now.toISOString());
        continue;
      }
      const who = chat.name ? `${chat.name} (+${chat.phone})` : `+${chat.phone}`;
      const sent = await trySendOwnerOperationalEmail(env, {
        to: env.BOOKING_TO_EMAIL?.trim() || "bookings@myairporttaxini.co.uk",
        subject: `WhatsApp chat: ${who}`,
        body:
          `WhatsApp assistant chat with ${who}.\n` +
          `Reply from the business number: Owner dashboard → More → WhatsApp chats.\n\n` +
          `${transcript}`,
      });
      if (sent.sent) {
        await markWhatsAppChatEmailed(store, chat, now.toISOString());
        result.sent += 1;
      } else {
        result.errors += 1;
      }
    } catch {
      result.errors += 1;
    }
  }
  return result;
}
