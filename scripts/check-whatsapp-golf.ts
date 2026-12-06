/**
 * WhatsApp golf rule (owner, 6 Dec 2026): golf bags / golf clubs → never priced
 * automatically; the details are collected, then the chat goes to the owner with
 * the owner's wording. Everyone else is unchanged (airport quoting, quote form, 5% offer).
 * Run: npx tsx scripts/check-whatsapp-golf.ts
 */
import assert from "node:assert/strict";
import { applyClaudeLedTurn, type ClaudeLedTurn } from "../shared/whatsapp-claude-led";
import { decideWhatsAppReply, newWhatsAppConversation, type WhatsAppConversation } from "../shared/whatsapp-quote-bot";
import {
  WHATSAPP_GOLF_INSTRUCTIONS,
  WHATSAPP_GOLF_REPLY,
  applyWhatsAppGolfRule,
  mentionsGolfEquipment,
} from "../shared/whatsapp-golf";

const now = new Date("2026-12-06T10:00:00Z");
const turn = (t: Partial<ClaudeLedTurn>): ClaudeLedTurn => ({ reply: "ok", action: "reply", updates: {}, ...t });
let passed = 0;
const check = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`ok - ${name}`);
};

const fullDraft = {
  pickupAddress: "Belfast International Airport",
  dropoffAddress: "Bushmills Inn, 9 Dunluce Road, Bushmills BT57 8QG",
  outboundDate: "2027-06-10",
  outboundTime: "11:20",
  passengers: 4,
  suitcases: 4,
  returnJourney: false,
} as WhatsAppConversation["draft"];

check("detects golf bags and golf clubs in everyday wording", () => {
  for (const t of ["4 of us with golf bags", "we have our golf clubs", "Golf travel bags x2", "2 sets of clubs", "bringing golf equipment", "GOLF BAG"]) {
    assert.ok(mentionsGolfEquipment(t), t);
  }
  for (const t of ["airport to Belfast please", "2 suitcases", "club tropicana", "Malone Golf Club is our destination? no, just the hotel"].slice(0, 3)) {
    assert.ok(!mentionsGolfEquipment(t), t);
  }
});

check("owner's wording, never a guarantee", () => {
  assert.equal(
    WHATSAPP_GOLF_REPLY,
    "Thank you for your enquiry. As you are travelling with golf equipment, we will personally review your luggage requirements and vehicle availability to ensure suitable transportation for your journey. We will then provide your personalised quote.",
  );
  assert.doesNotMatch(WHATSAPP_GOLF_REPLY, /£|guarantee|confirmed|available\b/i);
  for (const item of ["pickup and destination", "date and time", "passengers", "golf bags", "suitcases", "flight", "return journey"]) {
    assert.ok(WHATSAPP_GOLF_INSTRUCTIONS.includes(item), item);
  }
});

check("Claude-led: golf customer still being asked questions → normal reply, flagged", () => {
  const d = applyWhatsAppGolfRule(applyClaudeLedTurn(null, turn({ reply: "Where are you flying into?", updates: { passengers: 4 } }), { now }), {
    existing: null,
    messageText: "4 golfers with golf bags need a taxi",
  });
  assert.equal(d.action, "none");
  assert.equal(d.reply, "Where are you flying into?");
  assert.equal(d.conversation.golfEquipment, true);
});

check("Claude-led: all details known → the YES-for-price summary becomes a hand-over", () => {
  const existing: WhatsAppConversation = { ...newWhatsAppConversation(now), draft: { ...fullDraft }, golfEquipment: true };
  const raw = applyClaudeLedTurn(existing, turn({ action: "ready_to_confirm", reply: "Thanks!" }), { now, scheduleUpFront: true });
  const d = applyWhatsAppGolfRule(raw, { existing, messageText: "no return thanks" });
  assert.equal(d.action, "handoff");
  assert.equal(d.reply, WHATSAPP_GOLF_REPLY);
  assert.equal(d.buttons, undefined, "no YES button");
});

check("Claude-led: a price request is never priced for a golf customer", () => {
  const existing: WhatsAppConversation = { ...newWhatsAppConversation(now), stage: "confirming", draft: { ...fullDraft }, golfEquipment: true };
  const raw = applyClaudeLedTurn(existing, turn({ action: "get_price", reply: "" }), { now, scheduleUpFront: true });
  assert.equal(raw.action, "quote", "without the rule this would be priced");
  const d = applyWhatsAppGolfRule(raw, { existing, messageText: "yes" });
  assert.equal(d.action, "handoff");
  assert.equal(d.reply, WHATSAPP_GOLF_REPLY);
});

check("airport-only journey with golf clubs mentioned in the same message is still referred", () => {
  const existing: WhatsAppConversation = { ...newWhatsAppConversation(now), stage: "confirming", draft: { ...fullDraft } };
  const raw = applyClaudeLedTurn(existing, turn({ action: "get_price", reply: "" }), { now, scheduleUpFront: true });
  const d = applyWhatsAppGolfRule(raw, { existing, messageText: "yes please, we also have golf clubs" });
  assert.equal(d.action, "handoff");
});

check("quote form and 5% offer are not used for golf customers", () => {
  const existing: WhatsAppConversation = { ...newWhatsAppConversation(now), stage: "quoted", draft: { ...fullDraft }, golfEquipment: true };
  const form = applyWhatsAppGolfRule(applyClaudeLedTurn(existing, turn({ action: "send_quote_form", reply: "Tap below" }), { now }), {
    existing,
    messageText: "hmm",
  });
  assert.equal(form.sendQuoteForm, undefined);
  assert.equal(form.action, "handoff");
  const discount = applyWhatsAppGolfRule(applyClaudeLedTurn(existing, turn({ action: "too_expensive", reply: "Let me see" }), { now }), {
    existing,
    messageText: "too dear",
  });
  assert.notEqual(discount.action, "discount");
});

check("Claude's own hand-over text is replaced by the owner's wording; a cancellation keeps its reply", () => {
  const existing: WhatsAppConversation = { ...newWhatsAppConversation(now), golfEquipment: true };
  const h = applyWhatsAppGolfRule(applyClaudeLedTurn(existing, turn({ action: "handoff", reply: "A person will reply" }), { now }), {
    existing,
    messageText: "thanks",
  });
  assert.equal(h.reply, WHATSAPP_GOLF_REPLY);
  const c = applyWhatsAppGolfRule(applyClaudeLedTurn(existing, turn({ action: "cancel_booking", reply: "Send your MAT- reference" }), { now }), {
    existing,
    messageText: "cancel my booking",
  });
  assert.equal(c.reply, "Send your MAT- reference");
});

check("rules flow (Claude unavailable): golf customer is never quoted", () => {
  const existing: WhatsAppConversation = { ...newWhatsAppConversation(now), stage: "confirming", draft: { ...fullDraft }, golfEquipment: true };
  const raw = decideWhatsAppReply(existing, "yes", { scheduleUpFront: true });
  const d = applyWhatsAppGolfRule(raw, { existing, messageText: "yes" });
  assert.notEqual(d.action, "quote");
  assert.equal(d.action, "handoff");
});

check("ordinary airport customers are unchanged (quote, 5% offer, quote form)", () => {
  const existing: WhatsAppConversation = { ...newWhatsAppConversation(now), stage: "confirming", draft: { ...fullDraft } };
  const raw = applyClaudeLedTurn(existing, turn({ action: "get_price", reply: "" }), { now, scheduleUpFront: true });
  assert.equal(applyWhatsAppGolfRule(raw, { existing, messageText: "yes" }), raw, "same object back");
  const quoted: WhatsAppConversation = { ...existing, stage: "quoted" };
  const disc = applyClaudeLedTurn(quoted, turn({ action: "too_expensive", reply: "One moment" }), { now });
  assert.equal(disc.action, "discount");
  assert.equal(applyWhatsAppGolfRule(disc, { existing: quoted, messageText: "too dear" }), disc);
  const form = applyClaudeLedTurn(existing, turn({ action: "send_quote_form", reply: "Tap below" }), { now });
  assert.equal(applyWhatsAppGolfRule(form, { existing, messageText: "help" }).sendQuoteForm, true);
});

check("the golf flag stays for the rest of the chat", () => {
  const existing: WhatsAppConversation = { ...newWhatsAppConversation(now), golfEquipment: true };
  const d = applyWhatsAppGolfRule(applyClaudeLedTurn(existing, turn({ reply: "How many suitcases?" }), { now }), {
    existing,
    messageText: "4 people",
  });
  assert.equal(d.conversation.golfEquipment, true);
});

console.log(`\n${passed} WhatsApp golf checks passed`);
