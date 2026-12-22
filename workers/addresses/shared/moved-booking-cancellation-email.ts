/**
 * Cancellation emails for a booking that was moved after it was made. The standard templates explain the
 * decision by the current pickup, which would be wrong here, so that one sentence is replaced. The templates
 * themselves (booking-notifications.ts) are untouched.
 */
const SENTENCES: Array<[string, string]> = [
  [
    "As we received your cancellation less than 24 hours before your scheduled pickup, no refund is due under the cancellation terms agreed when you booked, subject to your statutory rights.",
    "Your booking was changed after you made it, and changing a booking does not extend its cancellation deadline. As we received your cancellation after that deadline, no refund is due under the cancellation terms you agreed to, subject to your statutory rights.",
  ],
  ["Your cancellation was received at least 24 hours before pickup.", "Your cancellation was received before your cancellation deadline."],
];

export function withMovedBookingWording<T extends { customer?: { text: string; html?: string } | null }>(emails: T, moved: boolean): T {
  if (!moved || !emails.customer) return emails;
  const swap = (body: string) => SENTENCES.reduce((out, [from, to]) => out.replaceAll(from, to), body);
  const { customer } = emails;
  return { ...emails, customer: { ...customer, text: swap(customer.text), ...(customer.html ? { html: swap(customer.html) } : {}) } };
}
