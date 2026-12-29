"use client";

import { useLayoutEffect, useState } from "react";
import Logo from "@/components/Logo";
import { SITE } from "@/lib/data";
import { confirmReviewLinkChoice, recordReviewLinkClick } from "@/lib/review-link-api";
import { DEFAULT_GOOGLE_REVIEW_URL } from "../../../shared/google-business-profile";

type Choice = "reviewed" | "stop";
type View =
  /** Before the link has been read. The same for every link, so it says nothing about Google or stopping. */
  | { kind: "loading" }
  | { kind: "opening"; url: string | null }
  | { kind: "ask"; choice: Choice; working: boolean; failed: boolean }
  | { kind: "done"; choice: Choice }
  | { kind: "expired" }
  /** Opened with no link details at all: nothing is assumed and nothing opens by itself. */
  | { kind: "plain" };

const KEPT_LINK = "matni-review-link";

/**
 * Read ?t= and ?a=, then take them off the address bar so nothing else on the page keeps the token.
 * The link is kept for this tab only, so a refresh shows the same page again (the choice to stop
 * reminders is not lost, and nobody is sent to Google who did not ask to go).
 */
function takeLinkFromLocation(): { token: string; choice: Choice | null; google: boolean } {
  const params = new URLSearchParams(window.location.search);
  // "Leave a review" button in the WhatsApp review request (21 Dec 2026): straight on to Google.
  const google = params.get("go") === "google";
  let token = (params.get("t") ?? "").trim().slice(0, 80);
  let a = params.get("a");
  if (window.location.search) {
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${window.location.hash}`);
  }
  try {
    if (token) {
      window.sessionStorage.setItem(KEPT_LINK, JSON.stringify({ t: token, a }));
    } else {
      const kept = JSON.parse(window.sessionStorage.getItem(KEPT_LINK) ?? "null") as { t?: unknown; a?: unknown } | null;
      if (kept && typeof kept.t === "string") {
        token = kept.t.slice(0, 80);
        a = typeof kept.a === "string" ? kept.a : null;
      }
    }
  } catch {
    // Storage is not available (private browsing): the page still works for this visit.
  }
  return { token, choice: a === "reviewed" || a === "stop" ? a : null, google: google && !token };
}

const COPY: Record<Choice, { title: string; text: string; button: string; doneTitle: string; doneText: string }> = {
  reviewed: {
    title: "Thank you",
    text: "Tap below to let us know you have left your review. We won’t send any reminders.",
    button: "Yes, I’ve left my review",
    doneTitle: "Thank you",
    doneText: "We really appreciate it. You won’t receive any review reminders from us.",
  },
  stop: {
    title: "Stop review reminders?",
    text: "You won’t get any more review requests from My Airport Taxi NI. Your bookings and journey updates are not affected.",
    button: "Stop review reminders",
    doneTitle: "Review reminders stopped",
    doneText: "You won’t receive any more review requests from My Airport Taxi NI. Your bookings and journey updates are not affected.",
  },
};

export default function ReviewLinkClient() {
  const [token, setToken] = useState("");
  const [view, setView] = useState<View>({ kind: "loading" });

  useLayoutEffect(() => {
    const link = takeLinkFromLocation();
    setToken(link.token);
    if (link.choice) {
      setView({ kind: "ask", choice: link.choice, working: false, failed: false });
      return;
    }
    if (link.google) {
      setView({ kind: "opening", url: DEFAULT_GOOGLE_REVIEW_URL });
      window.location.replace(DEFAULT_GOOGLE_REVIEW_URL);
      return;
    }
    if (!link.token) {
      setView({ kind: "plain" });
      return;
    }
    setView({ kind: "opening", url: null });
    let cancelled = false;
    void recordReviewLinkClick(link.token).then((url) => {
      if (cancelled) return;
      setView({ kind: "opening", url });
      window.location.replace(url);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  async function confirm(choice: Choice) {
    setView({ kind: "ask", choice, working: true, failed: false });
    const result = await confirmReviewLinkChoice(token, choice);
    if (result === "done") setView({ kind: "done", choice });
    else if (result === "expired") setView({ kind: "expired" });
    else setView({ kind: "ask", choice, working: false, failed: true });
  }

  return (
    <main data-review-link-page={view.kind} className="flex min-h-screen items-start justify-center bg-[#E9EEF4] px-4 py-8 text-[#071C38] sm:py-14">
      <div className="w-full max-w-md overflow-hidden rounded-3xl bg-white shadow-[0_8px_30px_rgba(7,28,56,0.12)]">
        <div className="flex justify-center border-b-4 border-[#2FBF4A] bg-[#071C38] px-6 py-5">
          <Logo wide className="h-10 w-auto" priority />
        </div>
        <div className="px-6 py-8 text-center sm:px-8">
          {view.kind === "loading" ? (
            <>
              <span aria-hidden="true" className="mx-auto mb-5 block h-10 w-10 animate-spin rounded-full border-4 border-[#DCE3EC] border-t-[#2FBF4A] motion-reduce:animate-none" />
              <h1 className="text-2xl font-extrabold tracking-tight">One moment…</h1>
            </>
          ) : view.kind === "plain" ? (
            <>
              <h1 className="text-2xl font-extrabold tracking-tight">Leave us a Google review</h1>
              <p className="mt-2 text-base leading-relaxed text-[#445468]">If you have travelled with us, we’d really appreciate an honest review.</p>
              <a
                href={DEFAULT_GOOGLE_REVIEW_URL}
                rel="noopener noreferrer"
                data-review-continue
                className="mt-6 flex min-h-[52px] w-full items-center justify-center rounded-2xl bg-[#2FBF4A] px-4 text-base font-extrabold text-[#071C38]"
              >
                Continue to Google
              </a>
              <p className="mt-3 text-sm text-[#5B6B80]">To stop review reminders, use the link at the bottom of the email we sent you, or email {SITE.email}.</p>
            </>
          ) : view.kind === "opening" ? (
            <>
              <span aria-hidden="true" className="mx-auto mb-5 block h-10 w-10 animate-spin rounded-full border-4 border-[#DCE3EC] border-t-[#2FBF4A] motion-reduce:animate-none" />
              <h1 className="text-2xl font-extrabold tracking-tight">Taking you to Google…</h1>
              <p className="mt-2 text-base text-[#445468]">Your review page is opening.</p>
              <a
                href={view.url ?? DEFAULT_GOOGLE_REVIEW_URL}
                rel="noopener noreferrer"
                data-review-continue
                className="mt-6 flex min-h-[52px] w-full items-center justify-center rounded-2xl bg-[#2FBF4A] px-4 text-base font-extrabold text-[#071C38]"
              >
                Continue to Google
              </a>
              <p className="mt-3 text-sm text-[#5B6B80]">Tap the button if the page does not open by itself.</p>
            </>
          ) : view.kind === "ask" ? (
            <>
              <h1 className="text-2xl font-extrabold tracking-tight">{COPY[view.choice].title}</h1>
              <p className="mt-2 text-base leading-relaxed text-[#445468]">{COPY[view.choice].text}</p>
              <button
                type="button"
                disabled={view.working}
                onClick={() => void confirm(view.choice)}
                data-review-confirm={view.choice}
                className={
                  view.choice === "stop"
                    ? "mt-6 min-h-[52px] w-full rounded-2xl border-2 border-[#B42318] bg-white px-4 text-base font-extrabold text-[#B42318] disabled:opacity-60"
                    : "mt-6 min-h-[52px] w-full rounded-2xl bg-[#2FBF4A] px-4 text-base font-extrabold text-[#071C38] disabled:opacity-60"
                }
              >
                {view.working ? "One moment…" : COPY[view.choice].button}
              </button>
              {view.failed ? (
                <p role="alert" className="mt-3 text-sm font-semibold text-[#B42318]">
                  That did not go through. Please try again, or email {SITE.email}.
                </p>
              ) : null}
            </>
          ) : view.kind === "done" ? (
            <>
              <h1 className="text-2xl font-extrabold tracking-tight">{COPY[view.choice].doneTitle}</h1>
              <p className="mt-2 text-base leading-relaxed text-[#445468]">{COPY[view.choice].doneText}</p>
            </>
          ) : (
            <>
              <h1 className="text-2xl font-extrabold tracking-tight">This link has expired</h1>
              <p className="mt-2 text-base leading-relaxed text-[#445468]">
                There is nothing more you need to do. If you would like us to stop asking for reviews, email {SITE.email} and we will take care of it.
              </p>
            </>
          )}
        </div>
      </div>
      <noscript>
        <p style={{ position: "fixed", left: 0, right: 0, bottom: 0, margin: 0, padding: "12px 16px", background: "#fff", color: "#071C38", textAlign: "center", fontSize: 14 }}>
          This page needs JavaScript. To leave a review, search for My Airport Taxi NI on Google. To stop review reminders, email {SITE.email}.
        </p>
      </noscript>
    </main>
  );
}
