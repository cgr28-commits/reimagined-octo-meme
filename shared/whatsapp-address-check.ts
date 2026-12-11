/**
 * WhatsApp address check: an address typed without a postcode (e.g. "7 Glen Manor Road")
 * is looked up on Google and the customer confirms the full address with postcode before
 * it goes on the quote. Pure helpers — the Worker does the Google lookups.
 */
import type {
  WhatsAppAddressCheck,
  WhatsAppAddressField,
  WhatsAppAddressOption,
  WhatsAppBotButton,
  WhatsAppBotList,
  WhatsAppConversation,
} from "./whatsapp-quote-bot";

/** Max matches offered (each costs a Place Details lookup). */
export const WHATSAPP_ADDRESS_MAX_OPTIONS = 3;

const UK_POSTCODE = /\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/i;
const EIRCODE = /\b[AC-FHKNPRTV-Y]\d{2}\s?[AC-FHKNPRTV-Y\d]{4}\b/i;

/** Already a full UK postcode or Eircode in the address — nothing to look up. */
export function hasFullPostcode(address: string): boolean {
  return UK_POSTCODE.test(address) || EIRCODE.test(address);
}

const placeIdField = (field: WhatsAppAddressField) =>
  field === "pickupAddress" ? "pickupPlaceId" : "dropoffPlaceId";

/**
 * The address (if any) that still needs looking up: not the airport end, not already
 * confirmed, no full postcode, and not looked up before.
 */
export function whatsAppAddressFieldToCheck(
  conversation: WhatsAppConversation,
  options: { includePostcoded?: boolean } = {},
): WhatsAppAddressField | null {
  const draft = conversation.draft;
  for (const field of ["pickupAddress", "dropoffAddress"] as const) {
    const value = draft[field]?.trim();
    if (!value) continue;
    if (draft.airportCode && (field === "pickupAddress") === Boolean(draft.fromAirport)) continue;
    if (draft[placeIdField(field)]) continue;
    // Claude-led chat confirms every typed address (town + postcode shown), postcode or not.
    if (!options.includePostcoded && hasFullPostcode(value)) continue;
    if (conversation.addressChecked?.includes(value)) continue;
    return field;
  }
  return null;
}

/**
 * A confirmed place only belongs to the exact address it was confirmed for; if the
 * customer later changes that address, the stale place is dropped.
 */
export function clearStaleWhatsAppPlaces(conversation: WhatsAppConversation, before: WhatsAppConversation | null): void {
  for (const field of ["pickupAddress", "dropoffAddress"] as const) {
    const id = placeIdField(field);
    if (conversation.draft[id] && before && conversation.draft[field] !== before.draft[field] && before.draft[id] === conversation.draft[id]) {
      delete conversation.draft[id];
    }
  }
}

const ADDRESS_NONE = "address none";
const tagSuffix = (tag?: string) => (tag ? ` ~${tag}` : "");
const addressChoiceId = (index: number, tag?: string) => `txt:address ${index + 1}${tagSuffix(tag)}`;
const addressNoneId = (tag?: string) => `txt:${ADDRESS_NONE}${tagSuffix(tag)}`;

/** A new tag for an address check: "p"/"d" (which address) + 4 random letters/digits. */
export function newWhatsAppAddressCheckTag(field: WhatsAppAddressField, random: () => number = Math.random): string {
  const letters = "abcdefghijkmnpqrstuvwxyz23456789";
  let out = field === "pickupAddress" ? "p" : "d";
  for (let i = 0; i < 4; i++) out += letters[Math.floor(random() * letters.length)]!;
  return out;
}

export type WhatsAppAddressTap = {
  /** The command without its tag: "address 2" or "address none". */
  text: string;
  /** The tag of the list it came from (lists sent before 5 Dec 2026 have none). */
  tag?: string;
  /** Which address that list was for, when the tag says. */
  field?: WhatsAppAddressField;
};

/**
 * A tap on one of our address buttons/lists ("address 2 ~pab3d"), or null for anything
 * else — typed words, other buttons. Typed "2" is not a tap.
 */
export function parseWhatsAppAddressTap(text: string): WhatsAppAddressTap | null {
  const m = text.trim().match(/^(address (?:\d|none))(?: ~([pd][a-z0-9]{2,8}))?$/i);
  if (!m) return null;
  const tag = m[2]?.toLowerCase();
  return {
    text: m[1]!.toLowerCase(),
    ...(tag ? { tag, field: tag.startsWith("p") ? ("pickupAddress" as const) : ("dropoffAddress" as const) } : {}),
  };
}

/**
 * Whether a tap answers the check that is waiting now. A tap with no check waiting, or
 * from a different (older) list, is stale: it must not change the journey. Untagged taps
 * (lists sent before tags existed) still answer a waiting check.
 */
export function isStaleWhatsAppAddressTap(tap: WhatsAppAddressTap, pending: WhatsAppAddressCheck | undefined): boolean {
  if (!pending) return true;
  if (!tap.tag || !pending.tag) return false;
  return tap.tag !== pending.tag;
}

/** Reply to a tap on an old address list: nothing changes, and the customer is told so. */
export function buildWhatsAppStaleAddressTapReply(
  conversation: WhatsAppConversation | null,
  tap: WhatsAppAddressTap,
): string {
  const field = tap.field;
  const kept = field ? conversation?.draft[field]?.trim() : undefined;
  const which = field === "pickupAddress" ? "pickup" : "destination";
  const lead = kept
    ? `That list was from earlier, so I've kept your ${which} address as:\n\n📍 ${kept}`
    : "That list was from earlier, so I haven't changed anything.";
  if (conversation?.stage === "confirming") {
    return `${lead}\n\nReply *YES* to get your fixed price, or tell me what to change.`;
  }
  return `${lead}\n\nIf you need a different address, just type it here.`;
}

export type WhatsAppAddressPrompt = { text: string; buttons?: WhatsAppBotButton[]; list?: WhatsAppBotList };

/** "Is this the right address?" (one match) or "Which is yours?" (several). */
export function buildWhatsAppAddressPrompt(check: WhatsAppAddressCheck): WhatsAppAddressPrompt {
  const which = check.field === "pickupAddress" ? "pickup" : "destination";
  if (check.options.length === 1) {
    return {
      text: `Is this the right ${which} address?\n\n📍 ${check.options[0]!.address}`,
      buttons: [
        { id: addressChoiceId(0, check.tag), title: "✅ Yes, that's right" },
        { id: addressNoneId(check.tag), title: "✏️ No, change it" },
      ],
    };
  }
  const lines = check.options.map((o, i) => `${i + 1}. ${o.address}`);
  return {
    text: `I found a few matches for "${check.typed}". Which is your ${which} address?\n\n${lines.join("\n")}`,
    list: {
      button: "Choose address",
      rows: [
        ...check.options.map((o, i) => {
          const [first, ...rest] = o.address.split(",");
          return {
            id: addressChoiceId(i, check.tag),
            title: `${i + 1}. ${first!.trim()}`.slice(0, 24),
            ...(rest.length ? { description: rest.join(",").trim().slice(0, 72) } : {}),
          };
        }),
        { id: addressNoneId(check.tag), title: "None of these" },
      ],
    },
  };
}

/** Asked when the customer says none of the matches is right. */
export function buildWhatsAppAddressRetry(field: WhatsAppAddressField): string {
  return field === "pickupAddress"
    ? "No problem. Please send the full pickup address, including the postcode."
    : "No problem. Please send the full destination address, including the postcode.";
}

/**
 * The customer's answer to a pending check: a chosen option, "none", or null when they
 * wrote something else (then the message is handled as normal journey text).
 */
export function parseWhatsAppAddressReply(
  text: string,
  check: WhatsAppAddressCheck,
): { kind: "pick"; option: WhatsAppAddressOption } | { kind: "none" } | null {
  const t = (parseWhatsAppAddressTap(text)?.text ?? text).replace(/[*_~]/g, "").trim().toLowerCase().replace(/[.!]+$/, "");
  // "address 2" (the list), or typed: "2", "Number 2", "option 2", "no. 2", "the second one".
  const ordinals: Record<string, number> = { first: 1, second: 2, third: 3, "1st": 1, "2nd": 2, "3rd": 3 };
  const m =
    t.match(/^(?:(?:address|number|no|option|choice|#)\s*\.?\s*)?(\d)(?:\s+(?:one|please|thanks|thank you))?$/) ??
    t.match(/^(?:it'?s\s+|the\s+)?(first|second|third|1st|2nd|3rd)(?:\s+(?:one|address|option))?(?:\s+(?:please|thanks))?$/);
  if (m) {
    const n = /^\d$/.test(m[1]!) ? Number(m[1]) : ordinals[m[1]!]!;
    const option = check.options[n - 1];
    return option ? { kind: "pick", option } : null;
  }
  if (t === ADDRESS_NONE || /^(no|nope|none|none of these|wrong|not right)$/.test(t)) return { kind: "none" };
  if (check.options.length === 1 && /^(yes|yeah|yep|y|correct|that'?s right|thats it|that's it)$/.test(t)) {
    return { kind: "pick", option: check.options[0]! };
  }
  return null;
}

/** Customer-facing full address with postcode from a Google place (no trailing country). */
export function whatsAppFullAddress(place: {
  displayAddress?: string | null;
  formattedAddress?: string | null;
  postalCode?: string | null;
}): string {
  let address = (place.displayAddress || place.formattedAddress || "")
    .replace(/,\s*(UK|United Kingdom|Ireland|Northern Ireland)\s*$/i, "")
    .trim();
  const postcode = place.postalCode?.trim();
  if (postcode && !address.toUpperCase().replace(/\s/g, "").includes(postcode.toUpperCase().replace(/\s/g, ""))) {
    address = `${address} ${postcode}`;
  }
  return address;
}

/**
 * Sent when Google can't find a typed place (e.g. a hotel name spelt wrong): the customer
 * is asked to check it rather than being quoted for it as typed (12 Nov 2026).
 */
export function whatsAppAddressNotFoundReply(field: WhatsAppAddressField, typed: string): string {
  const which = field === "pickupAddress" ? "pickup" : "destination";
  return (
    `I couldn't find "${typed}" on the map. Could you check the name, or send the ${which} ` +
    "street address or postcode instead?"
  );
}
