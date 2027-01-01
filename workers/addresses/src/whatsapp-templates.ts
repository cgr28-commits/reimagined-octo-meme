/**
 * WhatsApp template messages (business-initiated) sent from the business number
 * alongside the existing customer emails:
 *
 *   mat_booking_confirmed  — after a paid booking is finalised
 *   mat_add_flight_number  — after booking an airport collection without a flight number:
 *                            asks the customer to add it with the Manage booking button
 *   mat_driver_on_the_way  — when the driver starts the journey (start_tracking)
 *   mat_driver_details     — when an assigned (non-owner) driver accepts
 *   mat_review_request     — with the delayed Google review request
 *   mat_airport_pickup     — with the journey-day airport collection email (~4h before):
 *                            where to meet the driver, plus a "View pickup map" button
 *   mat_journey_reminder   — with the journey reminder email (~4h before) for pickups that
 *                            aren't at an airport (airport collections get mat_airport_pickup)
 *   mat_tip_request        — journey completed and the customer didn't tip in person:
 *                            optional tip with a "Leave a tip" button (secure tip page)
 *   mat_driver_arrived     — driver taps Arrived at a home / hotel / station pickup
 *   mat_driver_arrived_airport — driver taps Arrived at an airport: where to go + map button
 *
 * Nothing is sent until Meta has APPROVED the template: the approved list is read
 * from the active provider (360dialog or Meta Graph) and cached. WHATSAPP_TEMPLATES_ENABLED="false"
 * switches all of them off. Every send is best-effort — it never blocks or fails the email
 * path — and is idempotent via a KV marker per template + job (written only after a successful
 * accept, so intra-send retries cannot double-notify).
 *
 * GET /whatsapp/templates            — status of each template (approved / pending / missing)
 * GET /whatsapp/templates?submit=1   — submit any missing templates via the active provider
 * (No key needed, like /whatsapp/connect: it can only ever submit these fixed templates.)
 */

import {
  D360_API_BASE,
  isRetriableWhatsAppHttpStatus,
  postWhatsAppMessage,
  resolveWhatsAppProvider,
  whatsAppGraphBase,
  type WhatsAppCloudEnv,
  type WhatsAppProvider,
} from "../shared/whatsapp-cloud";
import { formatPartialRegistration } from "../shared/partial-registration";
import { DEFAULT_GOOGLE_REVIEW_URL } from "../shared/google-business-profile";
import { appendWhatsAppChat } from "./whatsapp-chat-log";
import type { MessageContext } from "./whatsapp-message-check";
import { centreSendDecision, recordCentreSend } from "./whatsapp-centre-store";
import { centreMessage } from "../shared/whatsapp-message-centre";
import { isPictureCardKind, pictureCardAllowed } from "../shared/whatsapp-picture-cards";
import {
  TEMPLATE_CARD_JOB_KIND,
  queueTemplateCard,
  readPictureCardSettings,
  templateCardClaimValue,
} from "./whatsapp-template-card-queue";

export type WhatsAppTemplateEnv = WhatsAppCloudEnv & {
  TRACKING_STORE?: KVNamespace;
  /** "false" stops every template message (emails are unaffected). */
  WHATSAPP_TEMPLATES_ENABLED?: string;
  GOOGLE_REVIEW_URL?: string;
  /** Runs picture-card sends (see whatsapp-template-card-queue.ts). Missing: banner as before. */
  WHATSAPP_REPLY_RUNNER?: DurableObjectNamespace;
  /** Verified owner mobile: the only number that gets picture cards in "Owner only" mode. */
  OWNER_APPROVAL_WHATSAPP?: string;
};

export type WhatsAppTemplateName =
  | "mat_booking_confirmed"
  | "mat_driver_on_the_way"
  | "mat_driver_on_the_way_live"
  | "mat_driver_details"
  | "mat_review_request"
  | "mat_airport_pickup"
  | "mat_journey_reminder"
  | "mat_tip_request"
  | "mat_driver_arrived"
  | "mat_driver_arrived_airport"
  | "mat_quote_link"
  | "mat_web_quote_link"
  | "mat_add_flight_number"
  | "mat_call_followup"
  | "mat_owner_booking_approval";

export const WHATSAPP_TEMPLATE_LANGUAGE = "en_GB";
const SITE = "https://www.myairporttaxini.co.uk";

/**
 * Branded versions (owner, 13 Nov 2026): the same message with the logo-on-navy banner as an image
 * header. Each is a separate template ("<name>_v2"), so the plain one keeps sending until Meta
 * approves the branded one.
 */
export const WHATSAPP_BRAND_HEADER_URL = `${SITE}/whatsapp/header.jpg`;
export type WhatsAppTemplateId = WhatsAppTemplateName | `${WhatsAppTemplateName}_v2` | typeof REVIEW_REQUEST_NO_TITLE_TEMPLATE | typeof QUOTE_OFFER_TEMPLATE;

/**
 * Google review request without Meta's automatic changes (owner request, 21 Dec 2026).
 * Meta added a title above "Leave a review" taken from Google's page ("Update your browser to manage
 * your Business Profile"). This copy has the same banner, words and button as mat_review_request_v2;
 * it differs only in asking Meta not to add titles, headlines or other automatic changes. Kept out of
 * the bulk definitions: only the owner's own submit action sends it to Meta. Until Meta approves it,
 * mat_review_request_v2 goes exactly as before.
 */
export const REVIEW_REQUEST_NO_TITLE_TEMPLATE = "mat_review_request_v3" as const;
/** "owner" (default): only the owner's mobile gets v3. "on": every customer (owner switch, after his test). */
export const REVIEW_NO_TITLE_MODE_KEY = "whatsapp:review-template:mode";
export const REVIEW_NO_TITLE_TESTED_KEY = "whatsapp:review-template:tested";

function ownerMobileDigits(env: WhatsAppTemplateEnv): string {
  const digits = (env.OWNER_APPROVAL_WHATSAPP ?? "").replace(/\D/g, "").replace(/^00/, "").replace(/^0(?=7)/, "44");
  return /^[1-9]\d{9,14}$/.test(digits) ? digits : "";
}

async function reviewNoTitleAllowedFor(env: WhatsAppTemplateEnv, to: string): Promise<boolean> {
  const mode = await env.TRACKING_STORE?.get(REVIEW_NO_TITLE_MODE_KEY).catch(() => null);
  if (mode === "on") return true;
  const owner = ownerMobileDigits(env);
  return Boolean(owner) && to === owner;
}
const NO_AUTOMATIC_CHANGES = {
  creative_features_spec: Object.fromEntries(
    [
      "image_touchups",
      "add_text_overlay",
      "auto_promotion_tag",
      "text_extraction_for_headline",
      "text_extraction_for_tap_target",
      "product_extensions",
      "text_formatting_optimization",
    ].map((feature) => [feature, { enroll_status: "OPT_OUT" }]),
  ),
};
const UNBRANDED_TEMPLATES: ReadonlySet<WhatsAppTemplateName> = new Set(["mat_owner_booking_approval"]);

export function brandedTemplateName(name: WhatsAppTemplateName): `${WhatsAppTemplateName}_v2` {
  return `${name}_v2`;
}

/** The branded copy of a definition: image banner first; a text header moves to the top of the body. */
function brandedTemplateDefinition(def: TemplateDefinition): TemplateDefinition {
  const header = def.components.find((c) => c.type === "HEADER") as { text?: string } | undefined;
  const components = def.components
    .filter((c) => c.type !== "HEADER")
    .map((c) =>
      c.type === "BODY" && header?.text ? { ...c, text: `*${header.text}*\n\n${String(c.text ?? "")}` } : c,
    );
  return {
    ...def,
    name: brandedTemplateName(def.name as WhatsAppTemplateName),
    components: [
      { type: "HEADER", format: "IMAGE", example: { header_handle: [WHATSAPP_BRAND_HEADER_URL] } },
      ...components,
    ],
  };
}

/** Plain templates plus their branded copies — everything that can be submitted. */
export function allWhatsAppTemplateDefinitions(reviewUrl: string = DEFAULT_GOOGLE_REVIEW_URL): TemplateDefinition[] {
  const plainDefs = whatsAppTemplateDefinitions(reviewUrl);
  return [
    ...plainDefs,
    ...plainDefs
      .filter((def) => !UNBRANDED_TEMPLATES.has(def.name as WhatsAppTemplateName))
      .map(brandedTemplateDefinition),
  ];
}

type TemplateDefinition = {
  name: WhatsAppTemplateId;
  category: "UTILITY" | "MARKETING";
  components: Array<Record<string, unknown>>;
  /** Meta's automatic creative changes (Marketing templates): sent with the submission when set. */
  degrees_of_freedom_spec?: Record<string, unknown>;
};

/**
 * The website's 10% offer (#1407). Meta classes any message with a discount in it as marketing, so it has a message
 * of its own and never borrows mat_web_quote_link, which is approved as utility. Kept out of the bulk definitions:
 * nothing here submits it. Until Meta approves it the offer goes by email only.
 */
export const QUOTE_OFFER_TEMPLATE = "mat_quote_offer" as const;
const QUOTE_OFFER_TEXT =
  "Hi, here is the quote you asked us to send, with {{1}} off your vehicle fare.\n\n" +
  "{{2}} on {{3}}: {{4}} instead of {{5}}, saving {{6}}.\n\n" +
  "Offer valid until {{7}} (UK time). Tap the button below to check your details and book. Nothing is booked yet.";
export function quoteOfferTemplateDefinition(): TemplateDefinition {
  return {
    name: QUOTE_OFFER_TEMPLATE,
    category: "MARKETING",
    components: [
      { type: "BODY", text: QUOTE_OFFER_TEXT, example: { body_text: [["10%", "Newry to Dublin Airport", "Fri 15 Jan at 12:00", "£188.50", "£209", "£20.50", "Wednesday 30 December, 10:30am"]] } },
      { type: "BUTTONS", buttons: [{ type: "URL", text: "Book now", url: `${SITE}/quote/?t={{1}}`, example: [`${SITE}/quote/?t=abc123`] }] },
    ],
    degrees_of_freedom_spec: NO_AUTOMATIC_CHANGES,
  };
}

/** Exactly what would be submitted for mat_review_request_v3: the branded v2 copy, no automatic changes. */
export function reviewRequestNoTitleDefinition(reviewUrl: string = DEFAULT_GOOGLE_REVIEW_URL, provider: WhatsAppProvider = "meta"): TemplateDefinition {
  // The button opens our own review page, which goes straight on to Google: Meta then reads our page
  // ("Google review | My Airport Taxi NI"), not Google's sign-in page. 360dialog refuses Meta's
  // degrees_of_freedom_spec field (HTTP 400 "Unknown field", 21 Dec 2026), so it is sent to Meta only.
  const plain = whatsAppTemplateDefinitions(reviewUrl).find((d) => d.name === "mat_review_request")!;
  const branded = brandedTemplateDefinition(plain);
  const components = branded.components.map((c) =>
    c.type === "BUTTONS" ? { type: "BUTTONS", buttons: [{ type: "URL", text: "Leave a review", url: REVIEW_LANDING_URL }] } : c,
  );
  return {
    ...branded,
    name: REVIEW_REQUEST_NO_TITLE_TEMPLATE,
    components,
    ...(provider === "meta" ? { degrees_of_freedom_spec: NO_AUTOMATIC_CHANGES } : {}),
  };
}

/** Our own page for the review button: goes on to the Google review box at once. */
export const REVIEW_LANDING_URL = `${SITE}/review/?go=google`;

/** Exactly what is submitted to Meta. Keep wording in sync with the senders below. */
export function whatsAppTemplateDefinitions(reviewUrl: string = DEFAULT_GOOGLE_REVIEW_URL): TemplateDefinition[] {
  return [
    {
      name: "mat_booking_confirmed",
      category: "UTILITY",
      components: [
        {
          type: "BODY",
          text:
            "Hi {{1}}, your booking with My Airport Taxi NI is confirmed.\n\n" +
            "Reference: {{2}}\nPickup: {{3}}\nFrom: {{4}}\nTo: {{5}}\n\n" +
            "We will message you on the day when your driver is on the way. Reply here if anything changes.",
          example: {
            body_text: [["Sarah", "MAT-1042", "Sat 31 Oct at 05:30", "12 Main Street, Lisburn", "Belfast International Airport"]],
          },
        },
        {
          type: "BUTTONS",
          buttons: [
            {
              type: "URL",
              text: "Manage booking",
              url: `${SITE}/manage-booking/?token={{1}}`,
              example: [`${SITE}/manage-booking/?token=abc123`],
            },
          ],
        },
      ],
    },
    {
      name: "mat_driver_on_the_way",
      category: "UTILITY",
      components: [
        {
          type: "BODY",
          text:
            "Hi {{1}}, your My Airport Taxi NI driver is now on the way to {{2}} for your {{3}} pickup. " +
            "Reply here if you need to reach us.",
          example: { body_text: [["Sarah", "12 Main Street, Lisburn", "05:30"]] },
        },
      ],
    },
    {
      // Dec 2026 wording: same message as the "Driver on the way" email. Sent once Meta approves it;
      // until then the original mat_driver_on_the_way keeps sending (see sendDriverOnTheWayWhatsApp).
      name: "mat_driver_on_the_way_live",
      category: "UTILITY",
      components: [
        {
          type: "BODY",
          text:
            "Hi {{1}}, your driver is on the way! 🚘\n\n" +
            "Your driver is now making their way to your pickup location.\n\n" +
            "For your convenience and peace of mind, your driver may also share their live location with you via WhatsApp, allowing you to follow their progress.\n\n" +
            "Thank you for choosing My Airport Taxi NI.",
          example: { body_text: [["Sarah"]] },
        },
      ],
    },
    {
      name: "mat_driver_details",
      category: "UTILITY",
      components: [
        {
          type: "BODY",
          text:
            "Hi {{1}}, here are your driver details for your journey on {{2}}.\n\n" +
            "Driver: {{3}}\nMobile: {{4}}\nVehicle: {{5}}\n\n" +
            "Your driver will contact you on the day if needed.",
          example: { body_text: [["Sarah", "Sat 31 Oct at 05:30", "John", "07700 900123", "Silver Skoda Octavia, reg CR66 ***"]] },
        },
      ],
    },
    {
      name: "mat_review_request",
      category: "MARKETING",
      components: [
        {
          type: "BODY",
          text:
            "Hi {{1}}, thank you for travelling with My Airport Taxi NI on {{2}}. We hope your journey went well.\n\n" +
            "If you have a moment, a quick Google review would really help other travellers find us.",
          example: { body_text: [["Sarah", "Sat 31 Oct"]] },
        },
        {
          type: "BUTTONS",
          buttons: [{ type: "URL", text: "Leave a review", url: reviewUrl }],
        },
      ],
    },
    {
      name: "mat_tip_request",
      category: "UTILITY",
      components: [
        // Laid out like the owner's design: heading, the line, the softer line, the thank-you.
        { type: "HEADER", format: "TEXT", text: "Enjoyed your journey?" },
        {
          type: "BODY",
          text:
            "Hi {{1}} 💚\n\n" +
            "*Tips are never expected, but always greatly appreciated.*\n\n" +
            "_If you'd like to leave a little extra for your driver, it's a lovely way to say thank you._\n\n" +
            "*Thank you for supporting My Airport Taxi NI.*",
          example: { body_text: [["Sarah"]] },
        },
        {
          type: "BUTTONS",
          buttons: [
            {
              type: "URL",
              text: "Leave a tip",
              url: `${SITE}/tip/?t={{1}}`,
              example: [`${SITE}/tip/?t=0123456789abcdef0123456789abcdef`],
            },
          ],
        },
      ],
    },
    {
      name: "mat_journey_reminder",
      category: "UTILITY",
      components: [
        {
          type: "BODY",
          text:
            "Hi {{1}}, just a reminder of your journey with My Airport Taxi NI on {{2}}.\n\n" +
            "Pickup: {{3}}\nDrop-off: {{4}}\n\n" +
            "Your driver will be with you at the pickup time. Reply here if anything has changed.",
          example: {
            body_text: [["Sarah", "Sat 31 Oct at 05:30", "12 Main Street, Lisburn", "Belfast International Airport"]],
          },
        },
      ],
    },
    {
      name: "mat_airport_pickup",
      category: "UTILITY",
      components: [
        {
          type: "BODY",
          text:
            "Hi {{1}}, your airport collection with My Airport Taxi NI is on {{2}}.\n\n" +
            "Where to meet your driver at {{3}}:\n{{4}}\n\n" +
            "Tap the button below for the pickup map. Reply here if you need us.",
          example: {
            body_text: [[
              "Sarah",
              "Sat 31 Oct at 14:30",
              "Belfast International Airport",
              "After collecting your baggage, please make your way to the airport's Drop-Off Zone, which is signposted outside the terminal. Once you are there, contact your driver.",
            ]],
          },
        },
        {
          type: "BUTTONS",
          buttons: [
            {
              type: "URL",
              text: "View pickup map",
              url: `${SITE}/{{1}}`,
              example: [`${SITE}/maps/belfast-international-pick-up-drop-off.jpg`],
            },
          ],
        },
      ],
    },
    {
      name: "mat_driver_arrived",
      category: "UTILITY",
      components: [
        {
          type: "BODY",
          text: "Hi {{1}}, your My Airport Taxi NI driver has arrived at {{2}}. Reply here if you need us.",
          example: { body_text: [["Sarah", "12 Main Street, Lisburn"]] },
        },
      ],
    },
    {
      name: "mat_driver_arrived_airport",
      category: "UTILITY",
      components: [
        {
          type: "BODY",
          text:
            "Hi {{1}}, your My Airport Taxi NI driver has arrived at {{2}} and is ready to collect you.\n\n" +
            "{{3}}\n\nTap the button below for the map of where to go.",
          example: {
            body_text: [[
              "Sarah",
              "Belfast International Airport",
              "After collecting your baggage, please make your way to the airport's Drop-Off Zone, which is signposted outside the terminal. Once you are there, contact your driver.",
            ]],
          },
        },
        {
          type: "BUTTONS",
          buttons: [
            {
              type: "URL",
              text: "Where to go",
              url: `${SITE}/{{1}}`,
              example: [`${SITE}/maps/belfast-international-pick-up-drop-off.jpg`],
            },
          ],
        },
      ],
    },
    {
      // Flight numbers are optional at booking (owner, Nov 2026); ask for it afterwards.
      name: "mat_add_flight_number",
      category: "UTILITY",
      components: [
        {
          type: "BODY",
          text:
            "Hi {{1}}, thanks for booking with My Airport Taxi NI (reference {{2}}).\n\n" +
            "Please add your flight number for your airport collection on {{3}}. We track your flight " +
            "and adjust your pickup time if it lands early or late. Tap Manage booking below to add it.",
          example: { body_text: [["Sarah", "MAT-1042", "Sat 31 Oct at 05:30"]] },
        },
        {
          type: "BUTTONS",
          buttons: [
            {
              type: "URL",
              text: "Manage booking",
              url: `${SITE}/manage-booking/?token={{1}}`,
              example: [`${SITE}/manage-booking/?token=abc123`],
            },
          ],
        },
      ],
    },
    {
      // Sent when the phone assistant (fonio) quotes a caller who asks for the booking link.
      name: "mat_quote_link",
      category: "UTILITY",
      components: [
        {
          type: "BODY",
          text:
            "Hi {{1}}, thanks for calling My Airport Taxi NI. Your fixed price for {{2}} on {{3}} is {{4}}.\n\n" +
            "This price is held for {{5}}. Tap the button below to check your details and book.",
          example: {
            body_text: [["Sarah", "Belfast International Airport to Bangor", "Fri 20 Nov at 14:30", "£87", "24 hours"]],
          },
        },
        {
          type: "BUTTONS",
          buttons: [
            {
              type: "URL",
              text: "Book now",
              url: `${SITE}/book-quote/?id={{1}}`,
              example: [`${SITE}/book-quote/?id=abc123`],
            },
          ],
        },
      ],
    },
    {
      // Website: the customer typed their mobile into "Send me my quote" to finish booking later.
      name: "mat_web_quote_link",
      category: "UTILITY",
      components: [
        {
          type: "BODY",
          text:
            "Hi, here is your quote from My Airport Taxi NI. Your fixed price for {{1}} on {{2}} is {{3}}.\n\n" +
            "This price is held until {{4}}. Tap the button below to check your details and book.",
          example: {
            body_text: [["Belfast International Airport to Bangor", "Fri 20 Nov at 14:30", "£87", "Sat 14 Nov, 14:30"]],
          },
        },
        {
          type: "BUTTONS",
          buttons: [
            {
              type: "URL",
              text: "Book now",
              url: `${SITE}/quote/?t={{1}}`,
              example: [`${SITE}/quote/?t=abc123`],
            },
          ],
        },
      ],
    },
    {
      // Phone assistant: the caller agreed to a WhatsApp if the call dropped, and it ended
      // before they got a price or booking link.
      name: "mat_call_followup",
      category: "UTILITY",
      components: [
        {
          type: "BODY",
          text:
            "Hi {{1}}, thanks for calling My Airport Taxi NI about {{2}}. Sorry we didn't get to finish your quote.\n\n" +
            "Tap below to get your fixed price online in under a minute, or just reply here and we'll help.",
          example: {
            body_text: [["Sarah", "a taxi from Dublin Airport to West Belfast"]],
          },
        },
        {
          type: "BUTTONS",
          buttons: [
            {
              type: "URL",
              text: "Get my price",
              url: `${SITE}/?src=call#quote`,
            },
          ],
        },
      ],
    },
    {
      // Sent to the OWNER (not customers) when a booking needs approval.
      // Buttons open a signed, time-limited confirm screen — the message alone never approves.
      name: "mat_owner_booking_approval",
      category: "UTILITY",
      components: [
        {
          type: "BODY",
          text:
            "Booking request needs your approval.\n\n" +
            "Ref: {{1}}\nCustomer: {{2}}\nPickup: {{3}}\nFrom: {{4}}\nTo: {{5}}\n" +
            "Flight: {{6}}\nPassengers: {{7}}\nFare: {{8}}\n\n" +
            "Respond by {{9}}. If there is no answer by then, the request expires and the card hold is released.",
          example: {
            body_text: [[
              "MATNI-SN-1042",
              "Sarah Smith",
              "Fri 13 Nov at 09:30",
              "12 Main Street, Lisburn",
              "Belfast International Airport",
              "EZY123",
              "2",
              "£45.00",
              "07:30",
            ]],
          },
        },
        {
          type: "BUTTONS",
          buttons: [
            {
              type: "URL",
              text: "Approve booking",
              url: `${SITE}/owner/decision/?do=approve&t={{1}}`,
              example: [`${SITE}/owner/decision/?do=approve&t=abc123`],
            },
            {
              type: "URL",
              text: "Decline booking",
              url: `${SITE}/owner/decision/?do=decline&t={{1}}`,
              example: [`${SITE}/owner/decision/?do=decline&t=abc123`],
            },
          ],
        },
      ],
    },
  ];
}

/**
 * Owner approval alert. Never throws; WhatsApp failure never affects the
 * booking (it is already saved as pending before this is called).
 */
export async function sendOwnerApprovalWhatsApp(
  env: WhatsAppTemplateEnv,
  input: { to: string | null | undefined; bodyParams: string[]; linkToken: string },
  fetchImpl: typeof fetch = fetch,
): Promise<TemplateSendResult> {
  try {
    const to = whatsAppRecipient(input.to);
    if (!to) return { sent: false, reason: "no_mobile" };
    if (!resolveWhatsAppProvider(env)) return { sent: false, reason: "disabled_or_not_approved" };
    if (!(await templateApproved(env, "mat_owner_booking_approval", fetchImpl))) {
      return { sent: false, reason: "disabled_or_not_approved" };
    }
    const payload = {
      type: "template",
      template: {
        name: "mat_owner_booking_approval",
        language: { code: WHATSAPP_TEMPLATE_LANGUAGE },
        components: [
          { type: "body", parameters: input.bodyParams.map((text) => ({ type: "text", text: templateParam(text) })) },
          { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: input.linkToken }] },
          { type: "button", sub_type: "url", index: "1", parameters: [{ type: "text", text: input.linkToken }] },
        ],
      },
    };
    const result = await postWhatsAppMessage(env, to, payload, fetchImpl);
    if (!result.sent) {
      console.log(JSON.stringify({ event: "owner_approval_whatsapp_failed", error: result.error }));
      return { sent: false, reason: "send_failed", error: result.error };
    }
    return { sent: true, messageId: result.messageId };
  } catch (err) {
    return { sent: false, reason: "send_failed", error: err instanceof Error ? err.message : String(err) };
  }
}

// ---------------------------------------------------------------------------
// Formatting helpers (template parameters may not contain newlines or be empty)
// ---------------------------------------------------------------------------

export function templateParam(value: string | null | undefined, max = 700): string {
  const cleaned = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!cleaned) return "-";
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

export function firstNameOf(name: string | null | undefined): string {
  const first = String(name ?? "").trim().split(/\s+/)[0] ?? "";
  return first || "there";
}

/** "2026-10-31" → "Sat 31 Oct"; anything else is returned trimmed. */
export function shortTripDate(date: string | null | undefined): string {
  const raw = String(date ?? "").trim();
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return raw;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (Number.isNaN(d.getTime())) return raw;
  const weekday = d.toLocaleDateString("en-GB", { weekday: "short", timeZone: "UTC" });
  const month = d.toLocaleDateString("en-GB", { month: "short", timeZone: "UTC" });
  return `${weekday} ${d.getUTCDate()} ${month}`;
}

export function tripWhen(date: string | null | undefined, time: string | null | undefined): string {
  const day = shortTripDate(date);
  const at = String(time ?? "").trim();
  if (day && at) return `${day} at ${at}`;
  return day || at;
}

/**
 * Customer mobile → WhatsApp recipient digits. UK 07… → 447…, Irish 08x… → 3538x…,
 * 00-prefixed international kept. Returns "" when it can't be sure.
 */
export function whatsAppRecipient(mobile: string | null | undefined): string {
  const raw = String(mobile ?? "").trim();
  let digits = raw.replace(/\D/g, "");
  const international = raw.startsWith("+") || digits.startsWith("00");
  if (digits.startsWith("00")) digits = digits.slice(2);
  // "+44 (0)7700 900123" → drop the trunk 0.
  if (/^440\d{10}$/.test(digits)) digits = `44${digits.slice(3)}`;
  if (/^3530\d{8,10}$/.test(digits)) digits = `353${digits.slice(4)}`;
  if (/^44\d{10}$/.test(digits) || /^353\d{8,10}$/.test(digits)) return digits;
  if (/^07\d{9}$/.test(digits)) return `44${digits.slice(1)}`;
  if (/^08[3-9]\d{7}$/.test(digits)) return `353${digits.slice(1)}`;
  // Any other country when written with its international code (+1…, +49…, 0033…).
  if (international && /^[1-9]\d{7,14}$/.test(digits)) return digits;
  return "";
}

// ---------------------------------------------------------------------------
// Approved-template lookup (cached)
// ---------------------------------------------------------------------------

const STATUS_CACHE_KEY = "whatsapp:templates:status";
const STATUS_CACHE_SECONDS = 30 * 60;
const SUBMIT_COOLDOWN_KEY = "whatsapp:templates:submit-cooldown";
const SUBMIT_COOLDOWN_SECONDS = 120;
const SENT_MARKER_TTL_SECONDS = 60 * 60 * 24 * 400;
const TEMPLATE_HTTP_MAX_ATTEMPTS = 3;
const TEMPLATE_HTTP_RETRY_BASE_MS = 200;

type TemplateStatusMap = Partial<Record<WhatsAppTemplateId, string>>;

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function recordMatTemplateStatus(
  out: TemplateStatusMap,
  tpl: { name?: string; status?: string; language?: string },
): void {
  if (!tpl.name || !tpl.name.startsWith("mat_")) return;
  if (tpl.language && tpl.language !== WHATSAPP_TEMPLATE_LANGUAGE) return;
  out[tpl.name as WhatsAppTemplateId] = String(tpl.status ?? "unknown").toLowerCase();
}

async function fetch360dialogTemplateStatuses(
  apiKey: string,
  fetchImpl: typeof fetch,
): Promise<TemplateStatusMap | null> {
  try {
    const res = await fetchImpl(`${D360_API_BASE}/v1/configs/templates?limit=1000`, {
      headers: { "D360-API-KEY": apiKey },
    });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as {
      waba_templates?: Array<{ name?: string; status?: string; language?: string }>;
    } | null;
    const out: TemplateStatusMap = {};
    for (const tpl of data?.waba_templates ?? []) recordMatTemplateStatus(out, tpl);
    return out;
  } catch {
    return null;
  }
}

/** Meta Graph: GET /{WABA_ID}/message_templates (paginated). */
async function fetchMetaTemplateStatuses(
  env: WhatsAppTemplateEnv,
  fetchImpl: typeof fetch,
): Promise<TemplateStatusMap | null> {
  const token = env.WHATSAPP_ACCESS_TOKEN?.trim();
  const wabaId = env.WHATSAPP_BUSINESS_ACCOUNT_ID?.trim();
  if (!token || !wabaId) return null;
  const out: TemplateStatusMap = {};
  let url: string | null =
    `${whatsAppGraphBase(env)}/${encodeURIComponent(wabaId)}/message_templates` +
    `?limit=100&fields=name,status,language`;
  try {
    while (url) {
      let res: Response | null = null;
      for (let attempt = 1; attempt <= TEMPLATE_HTTP_MAX_ATTEMPTS; attempt++) {
        res = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` } });
        if (res.ok || !isRetriableWhatsAppHttpStatus(res.status) || attempt === TEMPLATE_HTTP_MAX_ATTEMPTS) break;
        await sleepMs(TEMPLATE_HTTP_RETRY_BASE_MS * attempt);
      }
      if (!res || !res.ok) return Object.keys(out).length ? out : null;
      const data = (await res.json().catch(() => null)) as {
        data?: Array<{ name?: string; status?: string; language?: string }>;
        paging?: { next?: string };
      } | null;
      for (const tpl of data?.data ?? []) recordMatTemplateStatus(out, tpl);
      url = data?.paging?.next?.trim() || null;
    }
    return out;
  } catch {
    return Object.keys(out).length ? out : null;
  }
}

export async function fetchTemplateStatusesForProvider(
  env: WhatsAppTemplateEnv,
  provider: WhatsAppProvider,
  fetchImpl: typeof fetch,
): Promise<TemplateStatusMap | null> {
  if (provider === "360dialog") {
    const apiKey = env.D360_API_KEY?.trim();
    if (!apiKey) return null;
    return fetch360dialogTemplateStatuses(apiKey, fetchImpl);
  }
  return fetchMetaTemplateStatuses(env, fetchImpl);
}

export async function getTemplateStatuses(
  env: WhatsAppTemplateEnv,
  options: { refresh?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<TemplateStatusMap | null> {
  const provider = resolveWhatsAppProvider(env);
  if (!provider) return null;
  const store = env.TRACKING_STORE;
  const cacheKey = `${STATUS_CACHE_KEY}:${provider}`;
  if (store && !options.refresh) {
    const cached = await store.get<TemplateStatusMap>(cacheKey, "json").catch(() => null);
    if (cached) return cached;
  }
  const fresh = await fetchTemplateStatusesForProvider(env, provider, options.fetchImpl ?? fetch);
  if (fresh && store) {
    await store.put(cacheKey, JSON.stringify(fresh), { expirationTtl: STATUS_CACHE_SECONDS }).catch(() => {});
  }
  return fresh;
}

async function templateApproved(
  env: WhatsAppTemplateEnv,
  name: WhatsAppTemplateId,
  fetchImpl: typeof fetch,
): Promise<boolean> {
  if (env.WHATSAPP_TEMPLATES_ENABLED?.trim().toLowerCase() === "false") return false;
  const statuses = await getTemplateStatuses(env, { fetchImpl });
  return statuses?.[name] === "approved";
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

export type TemplateSendResult =
  /** queued: handed to the picture-card runner, which checks the booking again and sends within seconds. */
  | { sent: true; messageId?: string; queued?: true }
  | { sent: false; reason: "disabled_or_not_approved" | "no_mobile" | "already_sent" | "no_store" | "send_failed"; error?: string };

/** Refused by WhatsApp, or never asked: certainly not sent. No answer at all: it may have gone. */
export const linkOutcome = (sent: TemplateSendResult): "accepted" | "uncertain" | "not_sent" =>
  sent.sent || sent.reason === "already_sent" ? "accepted" : sent.reason === "send_failed" && !/^HTTP \d{3}/.test(sent.error ?? "") ? "uncertain" : "not_sent";

export function buildTemplatePayload(
  name: WhatsAppTemplateId,
  bodyParams: string[],
  urlButtonParam?: string,
  headerImageUrl?: string,
): Record<string, unknown> {
  const components: Array<Record<string, unknown>> = [];
  if (headerImageUrl) components.push({ type: "header", parameters: [{ type: "image", image: { link: headerImageUrl } }] });
  components.push(
    { type: "body", parameters: bodyParams.map((text) => ({ type: "text", text: templateParam(text) })) },
  );
  if (urlButtonParam) {
    components.push({
      type: "button",
      sub_type: "url",
      index: "0",
      parameters: [{ type: "text", text: urlButtonParam }],
    });
  }
  return { type: "template", template: { name, language: { code: WHATSAPP_TEMPLATE_LANGUAGE }, components } };
}

/** The words of a sent template message, as the customer saw them (buttons in brackets). */
export function templateChatText(name: WhatsAppTemplateName, bodyParams: string[]): string {
  const def = whatsAppTemplateDefinitions().find((d) => d.name === name);
  const parts: string[] = [];
  for (const c of def?.components ?? []) {
    const comp = c as { type?: string; text?: string; buttons?: Array<{ text?: string }> };
    if ((comp.type === "HEADER" || comp.type === "BODY") && comp.text) {
      parts.push(comp.text.replace(/\{\{(\d+)\}\}/g, (_, n) => bodyParams[Number(n) - 1] ?? ""));
    }
    if (comp.type === "BUTTONS") {
      for (const b of comp.buttons ?? []) if (b.text) parts.push(`[Button: ${b.text}]`);
    }
  }
  return parts.join("\n\n") || `[Automatic message: ${name}]`;
}

async function sendTemplate(
  env: WhatsAppTemplateEnv,
  input: {
    name: WhatsAppTemplateName;
    jobKey: string;
    mobile: string | null | undefined;
    bodyParams: string[];
    urlButtonParam?: string;
    /**
     * What the message is about and the booking facts its words quote (20 Dec 2026), so a late send
     * (picture card queue) or an owner's manual resend can check them against the booking again.
     */
    context?: MessageContext;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<TemplateSendResult> {
  const store = env.TRACKING_STORE;
  if (!store) return { sent: false, reason: "no_store" };
  const to = whatsAppRecipient(input.mobile);
  if (!to) return { sent: false, reason: "no_mobile" };
  if (!resolveWhatsAppProvider(env)) return { sent: false, reason: "disabled_or_not_approved" };
  // The branded copy (logo banner) once Meta has approved it; until then the plain template.
  const branded = !UNBRANDED_TEMPLATES.has(input.name) && (await templateApproved(env, brandedTemplateName(input.name), fetchImpl));
  // Review request: the copy without Meta's automatic title, once approved (same banner, words, button).
  // Owner check first (21 Dec 2026): only the owner's own mobile gets it until he switches customers over.
  const noTitle =
    input.name === "mat_review_request" &&
    branded &&
    (await reviewNoTitleAllowedFor(env, to)) &&
    (await templateApproved(env, REVIEW_REQUEST_NO_TITLE_TEMPLATE, fetchImpl));
  const brandedName: WhatsAppTemplateId = noTitle ? REVIEW_REQUEST_NO_TITLE_TEMPLATE : brandedTemplateName(input.name);
  if (!branded && !(await templateApproved(env, input.name, fetchImpl))) return { sent: false, reason: "disabled_or_not_approved" };

  const markerKey = `whatsapp:tpl:${input.name}:${input.jobKey}`;
  if (await store.get(markerKey)) return { sent: false, reason: "already_sent" };
  // WhatsApp Message Centre: this message's switch and the emergency stop (20 Dec 2026). With no
  // saved settings every message is on, exactly as before. Owner alerts are not in the Centre.
  const centre = centreMessage(input.name);
  if (centre) {
    const decision = await centreSendDecision(env, input.name, centre.essential);
    if (!decision.allowed) {
      console.log(JSON.stringify({ event: "whatsapp_template_held", template: input.name, why: decision.why, phoneSuffix: to.slice(-4) }));
      return { sent: false, reason: "disabled_or_not_approved" };
    }
  }

  // Personalised picture card (owner switch, off by default): claimed, then sent by the runner.
  if (branded && input.context && isPictureCardKind(input.context.kind) && env.WHATSAPP_REPLY_RUNNER) {
    const settings = await readPictureCardSettings(store);
    if (pictureCardAllowed(settings, input.context.kind, to, env.OWNER_APPROVAL_WHATSAPP)) {
      const claim = crypto.randomUUID();
      await store.put(markerKey, templateCardClaimValue(claim), { expirationTtl: SENT_MARKER_TTL_SECONDS });
      const queued = await queueTemplateCard(env.WHATSAPP_REPLY_RUNNER, {
        kind: TEMPLATE_CARD_JOB_KIND,
        name: input.name,
        to,
        bodyParams: input.bodyParams,
        urlButtonParam: input.urlButtonParam,
        markerKey,
        claim,
        queuedAt: new Date().toISOString(),
        source: input.context,
      });
      if (queued) {
        console.log(JSON.stringify({ event: "whatsapp_template_card_queued", template: input.name, phoneSuffix: to.slice(-4) }));
        return { sent: true, queued: true };
      }
      // Not queued: sent here with the banner. The marker no longer holds the claim, so even a job
      // that did reach the runner sends nothing.
      await store.put(markerKey, `inline:${new Date().toISOString()}`, { expirationTtl: SENT_MARKER_TTL_SECONDS });
      const fallback = await postWhatsAppMessage(
        env,
        to,
        buildTemplatePayload(brandedTemplateName(input.name), input.bodyParams, input.urlButtonParam, WHATSAPP_BRAND_HEADER_URL),
        fetchImpl,
      );
      if (!fallback.sent) {
        if (/^HTTP \d{3}/.test(fallback.error ?? "")) await store.delete(markerKey);
        console.log(JSON.stringify({ event: "whatsapp_template_failed", template: input.name, phoneSuffix: to.slice(-4), error: fallback.error }));
        return { sent: false, reason: "send_failed", error: fallback.error };
      }
      await store.put(markerKey, new Date().toISOString(), { expirationTtl: SENT_MARKER_TTL_SECONDS });
      console.log(JSON.stringify({ event: "whatsapp_template_sent", template: input.name, branded, header: "banner", phoneSuffix: to.slice(-4) }));
      await recordCentreSend(store, {
        messageId: fallback.messageId,
        name: input.name,
        to,
        body: input.bodyParams,
        button: input.urlButtonParam,
        branded,
        context: input.context,
        header: "banner",
        headerNote: "picture runner unavailable",
      });
      await appendWhatsAppChat(store, to, { from: "assistant", text: templateChatText(input.name, input.bodyParams) });
      return { sent: true, messageId: fallback.messageId };
    }
  }

  // Send via the shared Cloud API helper (360dialog or Meta). Marker is written only after
  // a successful accept so intra-send HTTP retries cannot double-notify a customer.
  const result = await postWhatsAppMessage(
    env,
    to,
    branded
      ? buildTemplatePayload(brandedName, input.bodyParams, input.urlButtonParam, WHATSAPP_BRAND_HEADER_URL)
      : buildTemplatePayload(input.name, input.bodyParams, input.urlButtonParam),
    fetchImpl,
  );
  if (!result.sent) {
    console.log(
      JSON.stringify({
        event: "whatsapp_template_failed",
        template: input.name,
        phoneSuffix: to.slice(-4),
        error: result.error,
      }),
    );
    return { sent: false, reason: "send_failed", error: result.error };
  }
  await store.put(markerKey, new Date().toISOString(), { expirationTtl: SENT_MARKER_TTL_SECONDS });
  console.log(JSON.stringify({ event: "whatsapp_template_sent", template: input.name, branded, phoneSuffix: to.slice(-4) }));
  await recordCentreSend(store, {
    messageId: result.messageId,
    name: input.name,
    to,
    body: input.bodyParams,
    button: input.urlButtonParam,
    branded,
    context: input.context,
    ...(!branded && !UNBRANDED_TEMPLATES.has(input.name) ? { headerNote: "banner copy not approved by Meta" } : {}),
  });
  // In the chat too, so the assistant knows what the customer was sent (e.g. their booking confirmation).
  await appendWhatsAppChat(store, to, { from: "assistant", text: templateChatText(input.name, input.bodyParams) });
  return { sent: true, messageId: result.messageId };
}

/** Exported for the owner-only guest Wi-Fi template submit (one named template only). */
export async function submitTemplateDefinition(
  env: WhatsAppTemplateEnv,
  provider: WhatsAppProvider,
  def: TemplateDefinition,
  fetchImpl: typeof fetch,
): Promise<{ ok: boolean; detail: string }> {
  const body = JSON.stringify({
    name: def.name,
    category: def.category,
    language: WHATSAPP_TEMPLATE_LANGUAGE,
    components: def.components,
    ...(def.degrees_of_freedom_spec ? { degrees_of_freedom_spec: def.degrees_of_freedom_spec } : {}),
  });
  if (provider === "360dialog") {
    const apiKey = env.D360_API_KEY!.trim();
    try {
      const res = await fetchImpl(`${D360_API_BASE}/v1/configs/templates`, {
        method: "POST",
        headers: { "D360-API-KEY": apiKey, "Content-Type": "application/json" },
        body,
      });
      const text = await res.text();
      return res.ok
        ? { ok: true, detail: `${def.name}: submitted ✅` }
        : { ok: false, detail: `${def.name}: not accepted (HTTP ${res.status}) ${text.slice(0, 400)}` };
    } catch (err) {
      return { ok: false, detail: `${def.name}: error ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  const token = env.WHATSAPP_ACCESS_TOKEN?.trim();
  const wabaId = env.WHATSAPP_BUSINESS_ACCOUNT_ID?.trim();
  if (!token || !wabaId) {
    return { ok: false, detail: `${def.name}: WHATSAPP_BUSINESS_ACCOUNT_ID (and access token) required for Meta submit` };
  }
  const endpoint = `${whatsAppGraphBase(env)}/${encodeURIComponent(wabaId)}/message_templates`;
  try {
    let lastDetail = `${def.name}: submit failed`;
    for (let attempt = 1; attempt <= TEMPLATE_HTTP_MAX_ATTEMPTS; attempt++) {
      const res = await fetchImpl(endpoint, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body,
      });
      const text = await res.text();
      if (res.ok) return { ok: true, detail: `${def.name}: submitted ✅` };
      lastDetail = `${def.name}: not accepted (HTTP ${res.status}) ${text.slice(0, 400)}`;
      if (!isRetriableWhatsAppHttpStatus(res.status) || attempt === TEMPLATE_HTTP_MAX_ATTEMPTS) {
        return { ok: false, detail: lastDetail };
      }
      await sleepMs(TEMPLATE_HTTP_RETRY_BASE_MS * attempt);
    }
    return { ok: false, detail: lastDetail };
  } catch (err) {
    return { ok: false, detail: `${def.name}: error ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** Never throws — template messages must not affect booking or email flows. */
async function safely(run: () => Promise<TemplateSendResult>): Promise<TemplateSendResult> {
  try {
    return await run();
  } catch (err) {
    return { sent: false, reason: "send_failed", error: err instanceof Error ? err.message : String(err) };
  }
}

export function sendBookingConfirmedWhatsApp(
  env: WhatsAppTemplateEnv,
  input: {
    paymentReference: string;
    customerReference?: string | null;
    customerName?: string | null;
    mobile?: string | null;
    tripDate?: string | null;
    tripTime?: string | null;
    pickupLabel?: string | null;
    dropoffLabel?: string | null;
    manageToken?: string | null;
  },
  fetchImpl?: typeof fetch,
): Promise<TemplateSendResult> {
  return safely(() =>
    sendTemplate(
      env,
      {
        name: "mat_booking_confirmed",
        jobKey: input.paymentReference,
        mobile: input.mobile,
        context: {
          kind: "booking_confirmed",
          paymentReference: input.paymentReference,
          facts: { date: input.tripDate, time: input.tripTime, pickup: input.pickupLabel, dropoff: input.dropoffLabel },
        },
        bodyParams: [
          firstNameOf(input.customerName),
          input.customerReference || input.paymentReference,
          tripWhen(input.tripDate, input.tripTime),
          input.pickupLabel ?? "",
          input.dropoffLabel ?? "",
        ],
        // The button needs a value; without a token the page asks for the booking details instead.
        urlButtonParam: input.manageToken?.trim() || "lookup",
      },
      fetchImpl,
    ),
  );
}

/**
 * Airport collection booked without a flight number: ask for it (Manage booking
 * button). `collectionWhen` is the date/time of the airport pickup leg.
 */
export function sendAddFlightNumberWhatsApp(
  env: WhatsAppTemplateEnv,
  input: {
    paymentReference: string;
    customerReference?: string | null;
    customerName?: string | null;
    mobile?: string | null;
    collectionDate?: string | null;
    collectionTime?: string | null;
    manageToken?: string | null;
    /** Which leg is the airport collection (the way back on some returns). Optional. */
    collectionLeg?: "outbound" | "return" | null;
  },
  fetchImpl?: typeof fetch,
): Promise<TemplateSendResult> {
  return safely(() =>
    sendTemplate(
      env,
      {
        name: "mat_add_flight_number",
        jobKey: input.paymentReference,
        mobile: input.mobile,
        context: {
          kind: "add_flight_number",
          paymentReference: input.paymentReference,
          journeyLeg: input.collectionLeg ?? null,
          facts: { date: input.collectionDate, time: input.collectionTime },
        },
        bodyParams: [
          firstNameOf(input.customerName),
          input.customerReference || input.paymentReference,
          tripWhen(input.collectionDate, input.collectionTime),
        ],
        urlButtonParam: input.manageToken?.trim() || "lookup",
      },
      fetchImpl,
    ),
  );
}

export function sendDriverOnTheWayWhatsApp(
  env: WhatsAppTemplateEnv,
  input: { jobKey: string; customerName?: string | null; mobile?: string | null; pickupLabel?: string | null; tripTime?: string | null },
  fetchImpl?: typeof fetch,
): Promise<TemplateSendResult> {
  return safely(async () => {
    // Newest wording first (once Meta has approved it). Not approved yet: the original template.
    const live = await sendTemplate(
      env,
      {
        name: "mat_driver_on_the_way_live",
        jobKey: input.jobKey,
        mobile: input.mobile,
        bodyParams: [firstNameOf(input.customerName)],
        context: { kind: "driver_on_the_way", trackingToken: input.jobKey },
      },
      fetchImpl,
    );
    if (live.sent || live.reason !== "disabled_or_not_approved") return live;
    return sendTemplate(
      env,
      {
        name: "mat_driver_on_the_way",
        jobKey: input.jobKey,
        mobile: input.mobile,
        context: { kind: "driver_on_the_way", trackingToken: input.jobKey, facts: { pickup: input.pickupLabel, time: input.tripTime } },
        bodyParams: [firstNameOf(input.customerName), input.pickupLabel ?? "", input.tripTime ?? ""],
      },
      fetchImpl,
    );
  });
}

export function sendDriverDetailsWhatsApp(
  env: WhatsAppTemplateEnv,
  input: {
    jobKey: string;
    customerName?: string | null;
    mobile?: string | null;
    tripDate?: string | null;
    tripTime?: string | null;
    driverName?: string | null;
    driverMobile?: string | null;
    carColour?: string | null;
    carMake?: string | null;
    carModel?: string | null;
    registration?: string | null;
    /** The booking and leg these driver details are for (never shown as text). */
    paymentReference?: string | null;
    journeyLeg?: "outbound" | "return" | null;
  },
  fetchImpl?: typeof fetch,
): Promise<TemplateSendResult> {
  const car = [input.carColour, input.carMake, input.carModel].map((v) => String(v ?? "").trim()).filter(Boolean).join(" ");
  const reg = formatPartialRegistration(input.registration);
  const vehicle = [car, reg ? `reg ${reg}` : ""].filter(Boolean).join(", ");
  return safely(() =>
    sendTemplate(
      env,
      {
        name: "mat_driver_details",
        jobKey: input.jobKey,
        mobile: input.mobile,
        context: {
          kind: "driver_details",
          paymentReference: input.paymentReference ?? null,
          journeyLeg: input.journeyLeg ?? null,
          facts: { date: input.tripDate, time: input.tripTime },
          driver: {
            name: input.driverName,
            carColour: input.carColour,
            carMake: input.carMake,
            carModel: input.carModel,
            registration: input.registration,
          },
        },
        bodyParams: [
          firstNameOf(input.customerName),
          tripWhen(input.tripDate, input.tripTime),
          firstNameOf(input.driverName) === "there" ? "Your driver" : firstNameOf(input.driverName),
          input.driverMobile ?? "",
          vehicle,
        ],
      },
      fetchImpl,
    ),
  );
}

export function sendReviewRequestWhatsApp(
  env: WhatsAppTemplateEnv,
  input: { jobKey: string; customerName?: string | null; mobile?: string | null; tripDate?: string | null },
  fetchImpl?: typeof fetch,
): Promise<TemplateSendResult> {
  return safely(() =>
    sendTemplate(
      env,
      {
        name: "mat_review_request",
        jobKey: input.jobKey,
        mobile: input.mobile,
        context: { kind: "review_request" },
        bodyParams: [firstNameOf(input.customerName), shortTripDate(input.tripDate) || "your recent trip"],
      },
      fetchImpl,
    ),
  );
}

/** Journey completed without an in-person tip: optional tip link (tip page token). */
export function sendTipRequestWhatsApp(
  env: WhatsAppTemplateEnv,
  input: { jobKey: string; customerName?: string | null; mobile?: string | null; tipToken: string },
  fetchImpl?: typeof fetch,
): Promise<TemplateSendResult> {
  return safely(() =>
    sendTemplate(
      env,
      {
        name: "mat_tip_request",
        jobKey: input.jobKey,
        mobile: input.mobile,
        context: { kind: "tip_request" },
        bodyParams: [firstNameOf(input.customerName)],
        urlButtonParam: input.tipToken,
      },
      fetchImpl,
    ),
  );
}

/** Journey reminder (~4h before) for a pickup that isn't at an airport. */
export function sendJourneyReminderWhatsApp(
  env: WhatsAppTemplateEnv,
  input: {
    jobKey: string;
    customerName?: string | null;
    mobile?: string | null;
    tripDate?: string | null;
    tripTime?: string | null;
    pickupLabel?: string | null;
    dropoffLabel?: string | null;
  },
  fetchImpl?: typeof fetch,
): Promise<TemplateSendResult> {
  return safely(() =>
    sendTemplate(
      env,
      {
        name: "mat_journey_reminder",
        jobKey: input.jobKey,
        mobile: input.mobile,
        context: {
          kind: "journey_reminder",
          trackingToken: input.jobKey,
          facts: { date: input.tripDate, time: input.tripTime, pickup: input.pickupLabel, dropoff: input.dropoffLabel },
        },
        bodyParams: [
          firstNameOf(input.customerName),
          tripWhen(input.tripDate, input.tripTime),
          input.pickupLabel?.trim() || "your pickup address",
          input.dropoffLabel?.trim() || "your destination",
        ],
      },
      fetchImpl,
    ),
  );
}

/** Airport collection directions + map button (link from airportPickupLinkPath). */
export function sendAirportPickupWhatsApp(
  env: WhatsAppTemplateEnv,
  input: {
    jobKey: string;
    customerName?: string | null;
    mobile?: string | null;
    tripDate?: string | null;
    tripTime?: string | null;
    airportName?: string | null;
    directions: string;
    linkPath: string;
  },
  fetchImpl?: typeof fetch,
): Promise<TemplateSendResult> {
  return safely(() =>
    sendTemplate(
      env,
      {
        name: "mat_airport_pickup",
        jobKey: input.jobKey,
        mobile: input.mobile,
        context: { kind: "airport_pickup", trackingToken: input.jobKey, facts: { date: input.tripDate, time: input.tripTime } },
        bodyParams: [firstNameOf(input.customerName), tripWhen(input.tripDate, input.tripTime), input.airportName ?? "the airport", input.directions],
        urlButtonParam: input.linkPath,
      },
      fetchImpl,
    ),
  );
}

/**
 * Driver tapped Arrived. Airport pickups get the directions and the map of where to go
 * (Express map, else the airport guide); other pickups a short notice.
 */
export function sendDriverArrivedWhatsApp(
  env: WhatsAppTemplateEnv,
  input: {
    jobKey: string;
    customerName?: string | null;
    mobile?: string | null;
    pickupLabel?: string | null;
    airport?: { airportName: string; directions: string; linkPath: string } | null;
  },
  fetchImpl?: typeof fetch,
): Promise<TemplateSendResult> {
  if (input.airport) {
    const airport = input.airport;
    return safely(() =>
      sendTemplate(
        env,
        {
          name: "mat_driver_arrived_airport",
          jobKey: input.jobKey,
          mobile: input.mobile,
          context: { kind: "driver_arrived", trackingToken: input.jobKey },
          bodyParams: [firstNameOf(input.customerName), airport.airportName, airport.directions],
          urlButtonParam: airport.linkPath,
        },
        fetchImpl,
      ),
    );
  }
  return safely(() =>
    sendTemplate(
      env,
      {
        name: "mat_driver_arrived",
        jobKey: input.jobKey,
        mobile: input.mobile,
        context: { kind: "driver_arrived", trackingToken: input.jobKey, facts: { pickup: input.pickupLabel } },
        bodyParams: [firstNameOf(input.customerName), input.pickupLabel ?? "your pickup address"],
      },
      fetchImpl,
    ),
  );
}

const AIRPORT_GUIDE_PATHS: Record<string, string> = {
  BFS: "airports/belfast-international/",
  BHD: "airports/belfast-city/",
  DUB: "airports/dublin/",
  LDY: "airports/city-of-derry/",
};

/** Path after the site origin for the map button: the Express map image, else the airport guide. */
export function airportPickupLinkPath(input: {
  airportCode: string | null | undefined;
  access?: string | null;
  mapImageUrl?: string | null;
}): string {
  const code = String(input.airportCode ?? "").toUpperCase();
  const map = String(input.mapImageUrl ?? "").trim();
  if (map.startsWith(`${SITE}/`)) return map.slice(SITE.length + 1);
  return AIRPORT_GUIDE_PATHS[code] ?? "airports/";
}

// ---------------------------------------------------------------------------
// Setup / status endpoint
// ---------------------------------------------------------------------------

export function isWhatsAppTemplatesPath(pathname: string): boolean {
  return pathname === "/whatsapp/templates";
}

function plain(text: string, status: number): Response {
  return new Response(text, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}

export async function handleWhatsAppTemplates(
  request: Request,
  env: WhatsAppTemplateEnv,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const provider = resolveWhatsAppProvider(env);
  if (!provider) {
    return plain(
      "WhatsApp provider is not configured. Set WHATSAPP_PROVIDER=360dialog|meta with the matching credentials " +
        "(or D360_API_KEY for the legacy default).",
      503,
    );
  }
  if (provider === "meta" && !env.WHATSAPP_BUSINESS_ACCOUNT_ID?.trim()) {
    return plain(
      "WHATSAPP_BUSINESS_ACCOUNT_ID is required to list or submit templates on Meta Cloud API.",
      503,
    );
  }
  const url = new URL(request.url);
  const reviewUrl = env.GOOGLE_REVIEW_URL?.trim() || DEFAULT_GOOGLE_REVIEW_URL;
  const definitions = allWhatsAppTemplateDefinitions(reviewUrl);
  const lines: string[] = [];

  if (url.searchParams.get("submit") === "1") {
    if (env.TRACKING_STORE) {
      if (await env.TRACKING_STORE.get(SUBMIT_COOLDOWN_KEY)) return plain("Please wait two minutes and try again.", 429);
      await env.TRACKING_STORE.put(SUBMIT_COOLDOWN_KEY, "1", { expirationTtl: SUBMIT_COOLDOWN_SECONDS });
    }
    const existing = (await getTemplateStatuses(env, { refresh: true, fetchImpl })) ?? {};
    for (const def of definitions) {
      if (existing[def.name]) {
        lines.push(`${def.name}: already submitted (${existing[def.name]})`);
        continue;
      }
      const submitted = await submitTemplateDefinition(env, provider, def, fetchImpl);
      lines.push(submitted.detail);
    }
    lines.push("", "Meta usually reviews templates within 24 hours. Open this page again (without ?submit=1) to see the status.");
  }

  const statuses = (await getTemplateStatuses(env, { refresh: true, fetchImpl })) ?? {};
  const enabled = env.WHATSAPP_TEMPLATES_ENABLED?.trim().toLowerCase() !== "false";
  lines.unshift(
    `WhatsApp provider: ${provider}`,
    `WhatsApp template messages: ${enabled ? "ON (approved templates send automatically)" : "OFF (WHATSAPP_TEMPLATES_ENABLED=false)"}`,
    "",
    ...definitions.map((def) => `${def.name} (${def.category}): ${statuses[def.name] ?? "not submitted"}`),
    "",
  );
  return plain(lines.join("\n"), 200);
}

export function sendQuoteLinkWhatsApp(
  env: WhatsAppTemplateEnv,
  input: {
    quoteId: string;
    customerName?: string | null;
    mobile?: string | null;
    journeyLabel: string;
    whenLabel: string;
    amountLabel: string;
    heldFor: string;
  },
  fetchImpl?: typeof fetch,
): Promise<TemplateSendResult> {
  return safely(() =>
    sendTemplate(
      env,
      {
        name: "mat_quote_link",
        jobKey: input.quoteId,
        mobile: input.mobile,
        context: { kind: "quote_link" },
        bodyParams: [
          firstNameOf(input.customerName) || "there",
          input.journeyLabel,
          input.whenLabel,
          input.amountLabel,
          input.heldFor,
        ],
        urlButtonParam: input.quoteId,
      },
      fetchImpl,
    ),
  );
}

/**
 * Website "Send me my quote": the saved-quote link, sent to the mobile the customer typed in.
 * One message per saved quote (each request saves a new quote).
 */
export function sendWebQuoteLinkWhatsApp(
  env: WhatsAppTemplateEnv,
  input: {
    savedQuoteToken: string;
    mobile?: string | null;
    journeyLabel: string;
    whenLabel: string;
    amountLabel: string;
    heldUntilLabel: string;
  },
  fetchImpl?: typeof fetch,
): Promise<TemplateSendResult> {
  return safely(() =>
    sendTemplate(
      env,
      {
        name: "mat_web_quote_link",
        jobKey: input.savedQuoteToken,
        mobile: input.mobile,
        context: { kind: "web_quote_link", savedQuoteToken: input.savedQuoteToken },
        bodyParams: [
          templateParam(input.journeyLabel, 200),
          templateParam(input.whenLabel, 60),
          templateParam(input.amountLabel, 90),
          templateParam(input.heldUntilLabel, 60),
        ],
        urlButtonParam: input.savedQuoteToken,
      },
      fetchImpl,
    ),
  );
}

/** Can the 10% offer go by WhatsApp? Only once Meta has approved its own message, and never while that switch is off. */
export async function quoteOfferWhatsAppReady(env: WhatsAppTemplateEnv, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    return (
      Boolean(env.TRACKING_STORE && resolveWhatsAppProvider(env)) &&
      (await templateApproved(env, QUOTE_OFFER_TEMPLATE, fetchImpl)) &&
      (await centreSendDecision(env, "mat_web_quote_link", false)).allowed
    );
  } catch {
    return false;
  }
}

/** The 10% offer the customer has just asked for, sent once to the number they typed. */
export function sendQuoteOfferWhatsApp(
  env: WhatsAppTemplateEnv,
  input: { savedQuoteToken: string; mobile: string; journeyLabel: string; whenLabel: string; priceLabel: string; originalLabel: string; savingLabel: string; untilLabel: string; percentLabel: string },
  fetchImpl: typeof fetch = fetch,
): Promise<TemplateSendResult> {
  return safely(async () => {
    const store = env.TRACKING_STORE;
    if (!store) return { sent: false, reason: "no_store" };
    const to = whatsAppRecipient(input.mobile);
    if (!to) return { sent: false, reason: "no_mobile" };
    if (!(await quoteOfferWhatsAppReady(env, fetchImpl))) return { sent: false, reason: "disabled_or_not_approved" };
    const markerKey = `whatsapp:tpl:${QUOTE_OFFER_TEMPLATE}:${input.savedQuoteToken}`;
    if (await store.get(markerKey)) return { sent: false, reason: "already_sent" };
    const words = [templateParam(input.percentLabel, 10), templateParam(input.journeyLabel, 200), ...[input.whenLabel, input.priceLabel, input.originalLabel, input.savingLabel, input.untilLabel].map((text) => templateParam(text, 60))];
    const result = await postWhatsAppMessage(env, to, buildTemplatePayload(QUOTE_OFFER_TEMPLATE, words, input.savedQuoteToken), fetchImpl);
    console.log(JSON.stringify({ event: result.sent ? "whatsapp_template_sent" : "whatsapp_template_failed", template: QUOTE_OFFER_TEMPLATE, phoneSuffix: to.slice(-4), ...(result.sent ? {} : { error: result.error }) }));
    if (!result.sent) return { sent: false, reason: "send_failed", error: result.error };
    await store.put(markerKey, new Date().toISOString(), { expirationTtl: SENT_MARKER_TTL_SECONDS });
    // In the chat too, so the assistant knows what the customer was sent.
    await appendWhatsAppChat(store, to, { from: "assistant", text: `${QUOTE_OFFER_TEXT.replace(/\{\{(\d+)\}\}/g, (_, n) => words[Number(n) - 1] ?? "")}\n\n[Button: Book now]` });
    return { sent: true, messageId: result.messageId };
  });
}

/**
 * Re-send a customer's booking details with the Manage booking button (phone assistant:
 * "send me my booking"). Uses the approved confirmation template; at most once an hour
 * per booking so a repeated request can't flood the customer.
 */
export function resendBookingDetailsWhatsApp(
  env: WhatsAppTemplateEnv,
  input: Parameters<typeof sendBookingConfirmedWhatsApp>[1],
  now: Date = new Date(),
  fetchImpl?: typeof fetch,
): Promise<TemplateSendResult> {
  return safely(() =>
    sendTemplate(
      env,
      {
        name: "mat_booking_confirmed",
        jobKey: `${input.paymentReference}:resend:${now.toISOString().slice(0, 13)}`,
        mobile: input.mobile,
        bodyParams: [
          firstNameOf(input.customerName),
          input.customerReference || input.paymentReference,
          tripWhen(input.tripDate, input.tripTime),
          input.pickupLabel ?? "",
          input.dropoffLabel ?? "",
        ],
        urlButtonParam: input.manageToken?.trim() || "lookup",
      },
      fetchImpl,
    ),
  );
}

/** Phone assistant follow-up after a dropped call (caller agreed on the call). Once per number a day. */
export function sendCallFollowUpWhatsApp(
  env: WhatsAppTemplateEnv,
  input: { mobile: string; customerName?: string | null; enquiry: string; dayKey: string },
  fetchImpl?: typeof fetch,
): Promise<TemplateSendResult> {
  return safely(() =>
    sendTemplate(
      env,
      {
        name: "mat_call_followup",
        jobKey: `${whatsAppRecipient(input.mobile)}:${input.dayKey}`,
        mobile: input.mobile,
        context: { kind: "call_followup" },
        bodyParams: [firstNameOf(input.customerName) || "there", input.enquiry],
      },
      fetchImpl,
    ),
  );
}

/**
 * Owner-only: mat_review_request_v3 (the review request without Meta's automatic title).
 * GET: what is prepared and where it stands. Submit: only with the owner's confirmation, once;
 * if WhatsApp already has it, nothing is sent again. Submitting sends no message to anyone.
 */
export async function reviewRequestNoTitleState(env: WhatsAppTemplateEnv, fetchImpl: typeof fetch = fetch) {
  const statuses = resolveWhatsAppProvider(env) ? await getTemplateStatuses(env, { refresh: true, fetchImpl }) : null;
  const def = reviewRequestNoTitleDefinition(env.GOOGLE_REVIEW_URL?.trim() || DEFAULT_GOOGLE_REVIEW_URL, resolveWhatsAppProvider(env) ?? "meta");
  return {
    connected: Boolean(resolveWhatsAppProvider(env)),
    current: statuses?.mat_review_request_v2 ?? "unknown",
    prepared: statuses?.[REVIEW_REQUEST_NO_TITLE_TEMPLATE] ?? "not_submitted",
    customers: (await env.TRACKING_STORE?.get(REVIEW_NO_TITLE_MODE_KEY).catch(() => null)) === "on" ? "on" : "owner only",
    ownerTested: (await env.TRACKING_STORE?.get(REVIEW_NO_TITLE_TESTED_KEY).catch(() => null)) ?? null,
    definition: def,
  };
}

export async function submitReviewRequestNoTitle(env: WhatsAppTemplateEnv, fetchImpl: typeof fetch = fetch): Promise<{ ok: boolean; status: string; detail: string }> {
  const provider = resolveWhatsAppProvider(env);
  if (!provider) return { ok: false, status: "whatsapp_not_configured", detail: "The business WhatsApp is not connected. Nothing was sent to Meta." };
  const before = await getTemplateStatuses(env, { refresh: true, fetchImpl });
  if (before === null) return { ok: false, status: "unknown", detail: "Could not read the template list from WhatsApp. Nothing was sent to Meta." };
  const held = before[REVIEW_REQUEST_NO_TITLE_TEMPLATE];
  if (held) return { ok: true, status: held, detail: "Already with Meta. Nothing was sent again." };
  const result = await submitTemplateDefinition(env, provider, reviewRequestNoTitleDefinition(env.GOOGLE_REVIEW_URL?.trim() || DEFAULT_GOOGLE_REVIEW_URL, provider), fetchImpl);
  const after = await getTemplateStatuses(env, { refresh: true, fetchImpl });
  const detail = result.ok ? "Sent to Meta for approval." : `Meta did not accept it. ${result.detail.replace(/\+?\d[\d\s]{8,}/g, "[number]").slice(0, 300)}`;
  return { ok: result.ok, status: after?.[REVIEW_REQUEST_NO_TITLE_TEMPLATE] ?? (result.ok ? "pending" : "not_submitted"), detail };
}

/** Owner test: v3 to the owner's own mobile only, made-up name and date. Needs Meta's approval first. */
export async function testReviewRequestNoTitle(env: WhatsAppTemplateEnv, fetchImpl: typeof fetch = fetch): Promise<{ ok: boolean; detail: string }> {
  const owner = ownerMobileDigits(env);
  if (!owner) return { ok: false, detail: "Your verified owner mobile isn't set on the server." };
  if (!resolveWhatsAppProvider(env)) return { ok: false, detail: "WhatsApp isn't connected." };
  const fresh = await getTemplateStatuses(env, { refresh: true, fetchImpl });
  if (fresh?.[REVIEW_REQUEST_NO_TITLE_TEMPLATE] !== "approved") return { ok: false, detail: "Meta hasn't approved the new review message yet, so nothing was sent." };
  const result = await postWhatsAppMessage(env, owner, buildTemplatePayload(REVIEW_REQUEST_NO_TITLE_TEMPLATE, ["Sam", "Sat 31 Oct"], undefined, WHATSAPP_BRAND_HEADER_URL), fetchImpl);
  if (!result.sent) return { ok: false, detail: `WhatsApp didn't accept the test: ${result.error ?? "no answer"}` };
  await env.TRACKING_STORE?.put(REVIEW_NO_TITLE_TESTED_KEY, new Date().toISOString());
  return { ok: true, detail: "Test sent to your own phone (made-up name and date)." };
}

/** Owner switch: customers get v3 only after his own test has gone; switching back is always allowed. */
export async function setReviewRequestNoTitleForCustomers(env: WhatsAppTemplateEnv, on: boolean): Promise<{ ok: boolean; detail: string }> {
  const store = env.TRACKING_STORE;
  if (!store) return { ok: false, detail: "Storage not available." };
  if (!on) {
    await store.delete(REVIEW_NO_TITLE_MODE_KEY);
    return { ok: true, detail: "Customers get the current review message again; the new one goes to your phone only." };
  }
  if (!(await store.get(REVIEW_NO_TITLE_TESTED_KEY))) return { ok: false, detail: "Send yourself the test first." };
  await store.put(REVIEW_NO_TITLE_MODE_KEY, "on");
  return { ok: true, detail: "Customers now get the new review message." };
}
