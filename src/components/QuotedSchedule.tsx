"use client";

import { teamWhatsAppChatUrl } from "@/lib/contact-card";
import { QUOTE_LOCK_MESSAGE } from "../../shared/quote-lock";
import { formatUkDate, formatUkTime } from "../../shared/uk-time";

/** The agreed date and time of a quote: shown clearly, never as a field. */
export function QuotedDateTime({ label, date, time }: { label: string; date?: string; time?: string }) {
  return (
    <div className="rounded-xl border border-white/15 bg-white/[0.04] px-4 py-3" data-quoted-schedule>
      <p className="text-sm text-white/70">{label}</p>
      <p className="mt-0.5 text-base font-semibold text-white">
        {[date ? formatUkDate(date) || date : "", time ? formatUkTime(time) || time : ""].filter(Boolean).join(" at ")}
      </p>
    </div>
  );
}

/** Why the date and time can't be edited here, and how to ask for something different. */
export function QuoteLockNotice({ journey }: { journey: string }) {
  return (
    <div className="space-y-3 rounded-xl border border-emerald/35 bg-emerald/10 px-4 py-3" data-quote-lock-notice>
      <p className="text-sm leading-relaxed text-white">{QUOTE_LOCK_MESSAGE}</p>
      <a
        href={teamWhatsAppChatUrl(`Hi, I have a quote for ${journey} and I’d like to ask about a different date or time.`)}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex min-h-12 w-full items-center justify-center rounded-xl bg-[#25D366] px-4 py-3 text-sm font-bold text-navy"
      >
        Ask for a different time on WhatsApp
      </a>
    </div>
  );
}
