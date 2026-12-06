/**
 * WhatsApp golf rule (owner-approved, 6 Dec 2026).
 *
 * Any customer who mentions golf bags or golf clubs — even for an airport-only
 * journey — is never priced automatically. The assistant first collects the
 * journey details, then hands the chat to the owner with the owner's own wording.
 * Ordinary airport WhatsApp quoting, the WhatsApp quote form and the 5% return
 * discount are unchanged for everyone else.
 *
 * Pure logic: the Worker applies it after the assistant (Claude-led or the rules
 * flow) has decided, so the guard never depends on the model.
 */

import { WHATSAPP_CONFIRM_BUTTONS, type WhatsAppBotDecision, type WhatsAppConversation } from "./whatsapp-quote-bot";

/** Owner's wording. Never guarantees availability, luggage capacity, price or booking. */
export const WHATSAPP_GOLF_REPLY =
  "Thank you for your enquiry. As you are travelling with golf equipment, we will personally review your luggage requirements and vehicle availability to ensure suitable transportation for your journey. We will then provide your personalised quote.";

/** Details the assistant collects before handing over (owner's list). */
export const WHATSAPP_GOLF_DETAILS = [
  "pickup and destination addresses",
  "travel date and time",
  "number of passengers",
  "number of golf bags",
  "number of suitcases",
  "flight information, where applicable",
  "return journey requirements",
] as const;

/** Assistant instructions (appended to the Claude-led prompt). */
export const WHATSAPP_GOLF_INSTRUCTIONS = `
Golf equipment (owner rule):
- If the customer mentions golf bags or golf clubs at any point, even for an airport-only journey, this chat is never priced automatically.
- Collect, one question at a time and without repeating answered questions: ${WHATSAPP_GOLF_DETAILS.join("; ")}.
- Never state or guess a price, and never say a vehicle, luggage space, a date or a booking is available or confirmed.
- Do not use get_price, ready_to_confirm or send_quote_form for these customers. When the details are collected (or the customer will not give more), use handoff. The system sends the owner's wording.`;

const GOLF_EQUIPMENT =
  /\bgolf[\s-]*(?:travel[\s-]*)?(?:bags?|clubs?|sets?|equipment|kit|cases?|trolleys?|carts?)\b|\b(?:set|bag|bags)\s+of\s+(?:golf\s+)?clubs\b|\bclubs?\s+and\s+golf\b|\bgolf\s+club\s+bags?\b/i;

export function mentionsGolfEquipment(text: string | undefined | null): boolean {
  return Boolean(text && GOLF_EQUIPMENT.test(text));
}

/**
 * Apply the golf rule to a decided reply.
 * - Flags the conversation once golf equipment is mentioned (kept for the chat).
 * - A price, a 5% offer, the quote form or the "YES for your price" summary
 *   becomes a hand-over to the owner with the owner's wording.
 * - Any hand-over for a golf customer uses the owner's wording (except a
 *   cancellation of an existing booking, which keeps its own reply).
 * Customers who never mention golf equipment are returned unchanged.
 */
export function applyWhatsAppGolfRule<D extends WhatsAppBotDecision & { sendQuoteForm?: boolean; cancelBooking?: boolean; endChat?: boolean }>(
  decision: D,
  input: { existing: WhatsAppConversation | null; messageText: string },
): D {
  const golf = Boolean(input.existing?.golfEquipment) || mentionsGolfEquipment(input.messageText);
  if (!golf || decision.endChat) return decision;
  const conversation: WhatsAppConversation = { ...decision.conversation, golfEquipment: true };
  if (decision.cancelBooking) return { ...decision, conversation };

  const priced = decision.action === "quote" || decision.action === "discount";
  const summary = decision.buttons === WHATSAPP_CONFIRM_BUTTONS || conversation.stage === "confirming";
  if (priced || summary || decision.sendQuoteForm || decision.action === "handoff") {
    const { buttons: _b, list: _l, sendQuoteForm: _f, ...rest } = decision;
    void _b;
    void _l;
    void _f;
    return {
      ...(rest as D),
      conversation: { ...conversation, stage: "collecting" },
      reply: WHATSAPP_GOLF_REPLY,
      action: "handoff",
    };
  }
  return { ...decision, conversation };
}
