/**
 * Phone sending tools: who a message may go to (owner, 14 Dec 2026).
 *
 * The receptionist must never invent, assume or guess a number or email. The tools check this
 * themselves instead of trusting the AI:
 *  - "the mobile you're calling from": accepted only when fonio's own caller ID ({{personNumber}},
 *    sent as `callerNumber` and read from nowhere else — the AI cannot set it) is a real UK, Irish or international mobile
 *    and is exactly the number given. Withheld, landline, invalid or missing caller ID → ask for
 *    their WhatsApp number.
 *  - Any other mobile, and every email: nothing is sent on the first request. The tool returns its
 *    own read-back (mobile in pairs, email spelled out) and a one-time `confirmToken`. Only a
 *    second request with the same recipient and that token sends — so the read-back has
 *    happened and the caller has been asked before anything goes out. The second request must also
 *    say the caller answered yes (`readBackAnswer`); "no" cancels that confirmation at once, and a
 *    new read-back in the same call (`conversationId`) cancels any earlier one.
 *  - Never our own numbers, never landlines, never placeholders like "{{mobile}}".
 */

/** Our own lines: never a customer's WhatsApp. Landline 028 9602 2952, WhatsApp 07549 815538, fonio line. */
const OUR_NUMBERS = new Set(["442896022952", "447549815538", "443330570487"]);
const CONFIRM_TTL_SECONDS = 15 * 60;

export type RecipientInput = {
  channel: "whatsapp" | "email";
  mobile?: string;
  email?: string;
  callerNumber?: string;
  numberSource?: string;
  confirmToken?: string;
  /** The caller's answer to the tool's read-back: "yes" or "no". */
  readBackAnswer?: string;
  /** fonio's {{conversationId}} — at most one pending confirmation per call. */
  conversationId?: string;
};

export type RecipientResult =
  | { ok: true; mobile?: string; email?: string; via: "caller_id" | "confirmed" }
  | { ok: false; reply: Record<string, unknown> };

/** Treat unfilled fonio placeholders and blanks as missing. */
export function cleanVoiceField(value: unknown): string {
  const v = String(value ?? "").trim();
  if (!v || /\{\{.*\}\}/.test(v) || /^(null|undefined|unknown|none|n\/a|anonymous|withheld|private)$/i.test(v)) return "";
  return v;
}

/**
 * A number WhatsApp can reach, as international digits, or "" for anything else:
 * UK mobiles (07… / +447…), Irish mobiles (083/085/086/087/089 / +3538…), and other countries'
 * numbers given with their international code. Landlines, short codes and our own numbers → "".
 */
export function voiceWhatsAppMobile(raw: unknown): string {
  const text = cleanVoiceField(raw);
  if (!text) return "";
  let digits = text.replace(/\D/g, "");
  const international = text.startsWith("+") || digits.startsWith("00");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (/^440\d{10}$/.test(digits)) digits = `44${digits.slice(3)}`;
  if (/^3530\d{9}$/.test(digits)) digits = `353${digits.slice(4)}`;
  if (/^07\d{9}$/.test(digits)) digits = `44${digits.slice(1)}`;
  else if (/^08[35-9]\d{7}$/.test(digits)) digits = `353${digits.slice(1)}`;
  else if (!international && !/^(44|353)/.test(digits)) return "";
  let out = "";
  if (digits.startsWith("44")) out = /^447\d{9}$/.test(digits) ? digits : "";
  else if (digits.startsWith("353")) out = /^3538[35-9]\d{7}$/.test(digits) ? digits : "";
  else if (international && /^[1-9]\d{7,14}$/.test(digits)) out = digits;
  return out && !OUR_NUMBERS.has(out) ? out : "";
}

export function isPlausibleVoiceEmail(value: string): boolean {
  return /^[A-Za-z0-9._%+'-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/.test(value) && value.length <= 120 && !value.includes("..");
}

/**
 * Read a mobile back digit by digit, in natural groups:
 * "447700900321" → "0 7 7 0 0, 9 0 0, 3 2 1"; "353830000123" → "plus 3 5 3, 8 3, 0 0 0, 0 1 2 3".
 */
export function mobileDigitByDigit(digits: string): string {
  const say = (part: string) => part.split("").join(" ");
  if (/^447\d{9}$/.test(digits)) {
    const local = `0${digits.slice(2)}`;
    return [local.slice(0, 5), local.slice(5, 8), local.slice(8)].map(say).join(", ");
  }
  if (/^353\d{9}$/.test(digits)) {
    const rest = digits.slice(3);
    return ["plus " + say("353"), say(rest.slice(0, 2)), say(rest.slice(2, 5)), say(rest.slice(5))].join(", ");
  }
  const groups = digits.match(/.{1,3}/g) ?? [];
  return "plus " + groups.map(say).join(", ");
}

/** "jo.smith@example.com" → "j o dot s m i t h at example dot com". */
export function emailSpelledOut(email: string): string {
  const [local = "", domain = ""] = email.split("@");
  const spell = (s: string) =>
    s
      .split("")
      .map((c) => (c === "." ? "dot" : c === "-" ? "dash" : c === "_" ? "underscore" : c))
      .join(" ");
  return `${spell(local)} at ${domain.replace(/\./g, " dot ")}`;
}

async function recipientKey(recipient: string): Promise<string> {
  const data = new TextEncoder().encode(`voice-recipient:${recipient}`);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return `voice:confirm:${[...hash.slice(0, 12)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const ASK_MOBILE = "What's the best mobile number for your WhatsApp? If it's not a UK number, please include the country code.";

/** Decide whether this request may send, or what the receptionist must ask first. */
export async function checkVoiceRecipient(store: KVNamespace, input: RecipientInput): Promise<RecipientResult> {
  if (input.channel === "email") {
    const email = cleanVoiceField(input.email).toLowerCase();
    if (!email) return { ok: false, reply: { ok: false, sent: false, missing: ["email"], say: "What's the best email address for that?" } };
    if (!isPlausibleVoiceEmail(email)) {
      return {
        ok: false,
        reply: { ok: false, sent: false, invalidEmail: true, missing: ["email"], say: "Sorry, I don't think I caught that email address properly. Could you spell it for me?" },
      };
    }
    return confirmRecipient(store, input, `email:${email}`, { email }, `Just to check, that's ${emailSpelledOut(email)} — is that right?`);
  }

  const rawMobile = cleanVoiceField(input.mobile);
  const mobile = voiceWhatsAppMobile(rawMobile);
  const caller = voiceWhatsAppMobile(input.callerNumber);
  const fromCallerId = /caller|calling from/i.test(String(input.numberSource ?? ""));

  if (!mobile) {
    return {
      ok: false,
      reply: {
        ok: false,
        sent: false,
        missing: ["mobile"],
        ...(rawMobile ? { invalidMobile: true } : {}),
        say: rawMobile ? `Sorry, that doesn't look like a mobile number I can send WhatsApp to. ${ASK_MOBILE}` : ASK_MOBILE,
      },
    };
  }
  // Genuine caller ID, and the number given is exactly it: no read-back needed.
  if (caller && mobile === caller) return { ok: true, mobile, via: "caller_id" };
  // "The mobile you're calling from" but there is no usable caller ID (withheld, landline,
  // invalid, a web test call), or it isn't this number: never use a guessed number.
  if (fromCallerId) {
    return { ok: false, reply: { ok: false, sent: false, callerIdUnavailable: true, missing: ["mobile"], say: ASK_MOBILE } };
  }
  return confirmRecipient(store, input, `mobile:${mobile}`, { mobile }, `Just to check, that's ${mobileDigitByDigit(mobile)} — is that right?`);
}

async function confirmRecipient(
  store: KVNamespace,
  input: RecipientInput,
  recipient: string,
  value: { mobile?: string; email?: string },
  readBack: string,
): Promise<RecipientResult> {
  const key = await recipientKey(recipient);
  const given = cleanVoiceField(input.confirmToken).toLowerCase();
  const answer = cleanVoiceField(input.readBackAnswer).toLowerCase();
  const conversation = cleanVoiceField(input.conversationId);
  const conversationKey = conversation ? `voice:confirm:call:${conversation.slice(0, 80)}` : "";

  if (given && /^(no|n|false|wrong|incorrect)$/.test(answer)) {
    // The caller rejected the read-back: that confirmation is gone, nothing is sent.
    const expected = await store.get(key);
    if (expected === given) await store.delete(key);
    if (conversationKey && (await store.get(conversationKey)) === key) await store.delete(conversationKey);
    return {
      ok: false,
      reply: {
        ok: false,
        sent: false,
        confirmationCancelled: true,
        missing: [value.email ? "email" : "mobile"],
        say: value.email ? "No problem. What's the right email address?" : "No problem. What's the right mobile number for your WhatsApp?",
      },
    };
  }
  if (given && /^(yes|y|true|correct|right)$/.test(answer)) {
    const expected = await store.get(key);
    const current = conversationKey ? await store.get(conversationKey) : key;
    if (expected && expected === given && current === key) {
      await store.delete(key);
      if (conversationKey) await store.delete(conversationKey);
      return { ok: true, ...value, via: "confirmed" };
    }
  }
  // New read-back: any earlier pending confirmation in this call is cancelled first.
  if (conversationKey) {
    const previous = await store.get(conversationKey);
    if (previous && previous !== key) await store.delete(previous);
  }
  const fresh = newToken();
  await store.put(key, fresh, { expirationTtl: CONFIRM_TTL_SECONDS });
  if (conversationKey) await store.put(conversationKey, key, { expirationTtl: CONFIRM_TTL_SECONDS });
  return {
    ok: false,
    reply: {
      ok: false,
      sent: false,
      needsConfirmation: true,
      confirmToken: fresh,
      say: readBack,
      next: "Nothing has been sent. Read the say field back to the caller exactly. Then call this tool again with exactly the same details, this confirmToken, and readBackAnswer set to what the caller said: yes or no. If they said no, ask for the details again.",
    },
  };
}
