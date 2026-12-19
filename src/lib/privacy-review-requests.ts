/**
 * Privacy wording for review requests (draft, awaiting the owner's approval).
 *
 * It appears on the privacy page only in builds made with NEXT_PUBLIC_REVIEW_NOTICE=1: the same
 * switch that puts the review line on the booking forms, so the line can never be shown without
 * this paragraph. Kept apart from privacy.ts so the privacy page itself is untouched until then.
 * At go-live, set PRIVACY_LAST_UPDATED in privacy.ts in the same change.
 */
export const REVIEW_REQUESTS_PRIVACY_LIVE = process.env.NEXT_PUBLIC_REVIEW_NOTICE === "1";

export const REVIEW_REQUESTS_PRIVACY_SECTIONS = [
  {
    title: "Review requests after your journey",
    content: [
      "After a completed journey we may email or WhatsApp you to ask for an honest Google review: one request, then up to two reminders. The booking form says so and has a “No thanks” box. If you tick it, we do not ask.",
      "You can stop review requests at any time with the “Stop review reminders” link in any review email, by replying STOP to a review message on WhatsApp, or by emailing bookings@myairporttaxini.co.uk. This never affects messages about your bookings.",
      "The review button opens Google through a link on our website that carries only a random code, so we can tell that the link in a message was used and send no further reminders. Google does not tell us who leaves a review, so we cannot see whether you left one or what you wrote. Every customer is asked in the same way and nothing is ever offered in return.",
      "So that we do not ask you again too soon, and so that a request to stop is always honoured, we keep a one-way scrambled form of your email address and mobile number with the date. Records of the review messages themselves are deleted after about 13 months.",
    ],
  },
] as const;
