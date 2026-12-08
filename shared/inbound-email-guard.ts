/**
 * Incoming email acknowledgements: decide whether a received email may get ONE
 * branded automatic acknowledgement (email foundations, owner-approved 6 Dec 2026).
 * Pure rules. Used by workers/addresses/src/inbound-acknowledgement.ts (migration stage 7),
 * which only sends once "inbound_ack" is in EMAIL_CENTRE_LIVE_TYPES.
 *
 * Never acknowledge: automatic replies, out-of-office messages, mailing lists,
 * bulk mail, delivery failure notices, spam, our own mail, no-reply senders, a
 * conversation we already acknowledged, or a sender acknowledged in the last 24 hours.
 */

export type InboundHeaders = Record<string, string | undefined>;

export type InboundEmailFacts = {
  from: string;
  /** Envelope sender / Return-Path; empty means a bounce ("<>"). */
  returnPath?: string;
  subject: string;
  headers: InboundHeaders;
  contentType?: string;
  /** Plain-text body, for marketing-footer detection (optional). */
  bodyText?: string;
  /** Spam verdict from the receiving service, if any. */
  spamVerdict?: "spam" | "not_spam" | "unknown";
  /** Thread already has an acknowledgement from us. */
  threadAcknowledged: boolean;
  /** This sender got an acknowledgement in the last 24 hours. */
  senderAcknowledgedRecently: boolean;
};

export type InboundDecision = { acknowledge: boolean; reason: string };

export const OUR_DOMAINS = ["myairporttaxini.co.uk"];

/**
 * Services that email the business mailbox automatically (call notifications, lead platforms,
 * payment, hosting, mail and ad providers). Their mail is never a customer email, even when it
 * carries no automatic-mail headers (seen in the live inbox, 8 Dec 2026: fonio, Bark). Personal mail
 * domains (gmail.com, googlemail.com, outlook.com, icloud.com…) are never listed: customers use them.
 */
export const SERVICE_SENDER_DOMAINS = [
  "fonio.info", "fonio.ai", "bark.com", "resend.app", "resend.dev", "resend.com",
  "stripe.com", "paypal.com", "paypal.co.uk", "godaddy.com", "secureserver.net",
  "cloudflare.com", "github.com", "google.com", "facebookmail.com", "meta.com",
  "whatsapp.com", "apple.com", "microsoft.com", "linkedin.com", "trustpilot.com",
  "amazonses.com", "sendgrid.net", "mailchimp.com", "mailgun.org", "sparkpostmail.com",
];

const MARKETING_FOOTER = /\b(unsubscribe|manage (your )?(email )?preferences|opt[ -]?out of (these|future) emails)\b/i;

const NO_REPLY_LOCAL = /^(no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounces?|notifications?|alerts?|daemon|root)([+._-].*)?$/i;
const AUTO_SUBJECT =
  /^(auto(matic)?[ -]?(reply|response)|out of (the )?office|ooo\b|away from|on (annual )?leave|vacation|abwesenheit|absence|r[ée]ponse automatique|risposta automatica|respuesta autom[aá]tica|delivery status notification|undeliver(able|ed)|mail delivery (failed|subsystem)|returned mail|delivery (has )?failed|failure notice)/i;

function header(h: InboundHeaders, name: string): string {
  const key = Object.keys(h).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? (h[key] ?? "").trim() : "";
}

function address(value: string): string {
  const m = /<([^>]+)>/.exec(value);
  return (m ? m[1] : value).trim().toLowerCase();
}

export function decideInboundAcknowledgement(f: InboundEmailFacts): InboundDecision {
  const from = address(f.from);
  const [local = "", domain = ""] = from.split("@");
  if (!from || !domain) return { acknowledge: false, reason: "no sender address" };
  if (f.returnPath !== undefined && /^\s*<?\s*>?\s*$/.test(f.returnPath)) return { acknowledge: false, reason: "bounce (empty return path)" };
  if (OUR_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`))) return { acknowledge: false, reason: "our own domain" };
  if (NO_REPLY_LOCAL.test(local)) return { acknowledge: false, reason: "no-reply or system sender" };
  if (SERVICE_SENDER_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`))) {
    return { acknowledge: false, reason: "service or platform sender" };
  }

  const auto = header(f.headers, "Auto-Submitted").toLowerCase();
  if (auto && auto !== "no") return { acknowledge: false, reason: "Auto-Submitted header" };
  const precedence = header(f.headers, "Precedence").toLowerCase();
  if (["bulk", "list", "junk", "auto_reply"].includes(precedence)) return { acknowledge: false, reason: `Precedence: ${precedence}` };
  if (header(f.headers, "List-Id") || header(f.headers, "List-Unsubscribe") || header(f.headers, "List-Post")) {
    return { acknowledge: false, reason: "mailing list" };
  }
  for (const h of ["X-Autoreply", "X-Autorespond", "X-Auto-Response-Suppress", "X-AutoReply-From", "X-Mail-Autoreply"]) {
    if (header(f.headers, h)) return { acknowledge: false, reason: h };
  }
  if (/multipart\/report|message\/delivery-status/i.test(f.contentType ?? "") || /report-type=delivery-status/i.test(header(f.headers, "Content-Type"))) {
    return { acknowledge: false, reason: "delivery status report" };
  }
  if (AUTO_SUBJECT.test(f.subject.trim())) return { acknowledge: false, reason: "automatic reply or failure subject" };
  if (f.bodyText && MARKETING_FOOTER.test(f.bodyText)) return { acknowledge: false, reason: "marketing email (unsubscribe footer)" };
  if (f.spamVerdict === "spam" || /^yes/i.test(header(f.headers, "X-Spam-Flag")) || /^yes/i.test(header(f.headers, "X-Spam-Status"))) {
    return { acknowledge: false, reason: "spam" };
  }
  if (f.threadAcknowledged) return { acknowledge: false, reason: "conversation already acknowledged" };
  if (f.senderAcknowledgedRecently) return { acknowledge: false, reason: "sender acknowledged in the last 24 hours" };
  return { acknowledge: true, reason: "genuine customer email" };
}

/** Headers every automated email we send carries, so other systems never answer back. */
export const AUTOMATED_EMAIL_HEADERS: Record<string, string> = {
  "Auto-Submitted": "auto-generated",
  "X-Auto-Response-Suppress": "All",
};
