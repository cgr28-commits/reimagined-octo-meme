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

export type InboundDecision = {
  acknowledge: boolean;
  reason: string;
  /**
   * No automatic reply, and the email is flagged for the owner to look at himself (16 Dec 2026):
   * it reads like a sales pitch, or mixes pitch and booking language so it is not clear-cut.
   * The email itself is always kept in the inbox; nothing is deleted.
   */
  review?: boolean;
};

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
  // Seen 8–15 Dec 2026: account e-mails from TAPiTAG, and the retired FormSubmit form service
  // (a reply to it hard-bounced).
  "tapitag.co", "formsubmit.co",
];

const MARKETING_FOOTER = /\b(unsubscribe|manage (your )?(email )?preferences|opt[ -]?out of (these|future) emails)\b/i;

const NO_REPLY_LOCAL =
  /^(no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounces?|notifications?|notify|alerts?|daemon|root|system|automated|auto-?(mail|mailer|confirm)?|robot|newsletters?|news|marketing|submissions?)([+._-].*)?$/i;

/** Out-of-office text in the body, for auto-replies that carry no automatic-mail headers. */
const OUT_OF_OFFICE_BODY =
  /\b(i am|i'm|i will be) (currently )?(out of (the )?office|away from (the )?office|on (annual )?leave|on holiday)\b|\b(limited|no) access to (my )?e-?mail\b|\bwill (respond|reply|get back to you) (to your (e-?mail|message) )?(up)?on my return\b/i;

/**
 * Cold sales e-mail wording (seen 10–15 Dec 2026: app ideas, "partnership opportunities", call
 * handling, SEO and website offers). Each match adds one point.
 */
const PITCH_SIGNALS: RegExp[] = [
  /\bpartnership (opportunit|proposal)|\bpartner with (you|your)\b|\bcollaborat(e|ion) with (you|your)\b/i,
  /\b(quick|an?) (idea|suggestion) for (you|your)\b|\bapp idea\b|\b(build|develop|create)(ing)? (a|an|your) (mobile )?app\b/i,
  /\bwebsite (design|redesign|development|audit)\b|\bseo\b|\b(first page|top) of google\b|\brank(ing)? (higher|better)\b/i,
  /\b(more|extra|new) (leads|clients|customers|bookings) (for|to) your\b|\blead generation\b|\bgrow your (business|bookings)\b/i,
  /\b(call|phone) handling\b|\bvirtual (assistant|receptionist)\b|\boutsourc(e|ing)\b|\bwhite[- ]label\b|\boverflow calls?\b/i,
  /\bi (came across|found|noticed) your (website|business|company|page|listing)\b|\bwhile (browsing|reviewing) your (website|site)\b/i,
  /\bwe (help|work with|specialise in|specialize in) (taxi|transport|small|local)? ?(businesses|companies|firms|operators)\b/i,
  /\bwould you be (interested|open)\b|\b(book|schedule|arrange) a (quick |short )?(call|chat|meeting|demo)\b|\b\d{1,2}[- ]min(ute)? (call|chat)\b/i,
  /\bfree (audit|consultation|trial|demo|quote for your (website|business))\b|\baffordable (rates|packages|prices) for (your|small)\b/i,
  /\bwe (offer|provide|deliver|build|design) (professional |affordable |expert |custom )?(website|web|seo|marketing|digital|apps?|software|call|virtual|lead|branding|social media)\b/i,
  /\bhow much (would|could|are) you (invest|spend|budget)\b|\byour (marketing )?budget\b/i,
];

/** Wording that marks a real customer enquiry: a booking, a journey or a question about one. */
const CUSTOMER_SIGNALS: RegExp[] = [
  /\bMAT(NI)?-[A-Z0-9-]{3,}\b/i,
  /\b(my|our) (booking|flight|pick ?up|pickup|journey|transfer|reservation)\b/i,
  /\b(pick (me|us) up|collect (me|us)|take (me|us) to|drop (me|us) (off|at))\b/i,
  /\b(need|want|looking for) a (taxi|cab|car|transfer|lift)\b|\b(i|we)('d| would) like to book\b|\bhow much (would|is|does) (it|a|the|that|this)\b|\bhow much for\b/i,
  /\b\d{1,2}\s*(passengers|people|adults|persons|of us)\b/i,
  /\b(arriv(e|ing)|land(s|ing)|depart(s|ing)|flying) (at|into|from|on)\b/i,
];

function countMatches(patterns: RegExp[], text: string): number {
  return patterns.reduce((n, p) => n + (p.test(text) ? 1 : 0), 0);
}

/** The subject names our own address or domain: a mail-merge cold email, not a customer. */
const SUBJECT_NAMES_US = /bookings@myairporttaxini|myairporttaxini\s*\.\s*co\s*\.\s*uk|\bfor my ?airport ?taxi ?ni\b/i;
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
  const text = `${f.subject}\n${f.bodyText ?? ""}`;
  const customer = countMatches(CUSTOMER_SIGNALS, text);
  // Out-of-office wording found only in the body (no automatic-mail header or subject) is an
  // inference, not proof (PR #1207 review: "I am on holiday and need a taxi…"). No automatic reply,
  // and the owner reviews it; with booking wording it is flagged as possibly a real enquiry.
  if (f.bodyText && OUT_OF_OFFICE_BODY.test(f.bodyText)) {
    return customer > 0
      ? { acknowledge: false, reason: "unclear — reads like an out-of-office reply but mentions a journey", review: true }
      : { acknowledge: false, reason: "looks like an out-of-office reply", review: true };
  }

  // Sales pitches (owner decision 16 Dec 2026): no automatic reply. Clear pitches and anything
  // mixing pitch and booking language are flagged for the owner to review; the email is kept.
  // Only a single pitch-like phrase outweighed by at least two clear booking signals is treated as
  // a customer (e.g. "I came across your website. I need a taxi… 3 passengers…").
  const pitch = countMatches(PITCH_SIGNALS, text) + (SUBJECT_NAMES_US.test(f.subject) ? 2 : 0);
  if (pitch >= 2 && customer === 0) return { acknowledge: false, reason: "looks like a sales pitch", review: true };
  if (pitch >= 1 && !(pitch === 1 && customer >= 2)) {
    return customer === 0
      ? { acknowledge: false, reason: "looks like a sales pitch", review: true }
      : { acknowledge: false, reason: "unclear — mixes sales and booking wording, kept for the owner to review", review: true };
  }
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
