/**
 * Phone sending tools: who a message may go to (owner, 14 Dec 2026).
 *
 * The receptionist must never invent, assume or guess a number or email. The tools check this
 * themselves instead of trusting the AI:
 *  - "the mobile you're calling from": accepted only when fonio's own caller ID ({{personNumber}},
 *    sent as `callerNumber` — the AI cannot set it) is a real UK, Irish or international mobile
 *    and is exactly the number given. Withheld, landline, invalid or missing caller ID → ask for
 *    their WhatsApp number.
 *  - Any other mobile, and every email: nothing is sent on the first request. The tool returns its
 *    own read-back (mobile in pairs, email spelled out) and a one-time `confirmToken`. Only a
 *    second request with the same recipient and that token sends — so the read-back has
 *    happened and the caller has been asked before anything goes out.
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

/** "447843169093" → "07 84 31 69 09 3"; "353834648832" → "+353 83 46 48 83 2". */
export function mobileInPairs(digits: string): string {
  const local = digits.startsWith("44") ? `0${digits.slice(2)}` : null;
  const body = local ?? digits.replace(/^(353|\d{1,3})/, "");
  const prefix = local ? "" : `+${digits.slice(0, digits.length - body.length)} `;
  return prefix + (body.match(/.{1,2}/g) ?? []).join(" ");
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
    return confirmRecipient(store, `email:${email}`, input.confirmToken, { email }, `Just to check, that's ${emailSpelledOut(email)} — is that right?`);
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
  return confirmRecipient(store, `mobile:${mobile}`, input.confirmToken, { mobile }, `Just to check, that's ${mobileInPairs(mobile)} — is that right?`);
}

async function confirmRecipient(
  store: KVNamespace,
  recipient: string,
  token: string | undefined,
  value: { mobile?: string; email?: string },
  readBack: string,
): Promise<RecipientResult> {
  const key = await recipientKey(recipient);
  const given = cleanVoiceField(token).toLowerCase();
  if (given) {
    const expected = await store.get(key);
    if (expected && expected === given) {
      await store.delete(key);
      return { ok: true, ...value, via: "confirmed" };
    }
  }
  const fresh = newToken();
  await store.put(key, fresh, { expirationTtl: CONFIRM_TTL_SECONDS });
  return {
    ok: false,
    reply: {
      ok: false,
      sent: false,
      needsConfirmation: true,
      confirmToken: fresh,
      say: readBack,
      next: "Nothing has been sent. Read the say field back to the caller. Only if they say yes, call this tool again with exactly the same details and this confirmToken. If they say no, ask for the details again.",
    },
  };
}
