/**
 * Golf Transfers site switches (master implementation plan, 6 Dec 2026).
 *
 * - The enquiry form sends online only when the build sets NEXT_PUBLIC_GOLF_ENQUIRY_FORM=1
 *   AND Turnstile is configured. Otherwise it shows the email fallback (rollback switch).
 * - The several-days request type can be switched off on its own (NEXT_PUBLIC_GOLF_SEVERAL_DAYS=0).
 * - The Worker has its own switches (GOLF_ENQUIRIES_ENABLED, GOLF_SEVERAL_DAYS_ENABLED).
 */
export const GOLF_ENQUIRY_FORM_ENABLED = process.env.NEXT_PUBLIC_GOLF_ENQUIRY_FORM === "1";
export const GOLF_SEVERAL_DAYS_ENABLED = process.env.NEXT_PUBLIC_GOLF_SEVERAL_DAYS !== "0";
export const GOLF_ENQUIRY_ANCHOR = "golf-enquiry";
export const GOLF_ENQUIRY_EMAIL = "bookings@myairporttaxini.co.uk";
