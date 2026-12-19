/**
 * Made-up people for tests, previews, screenshots and examples.
 *
 * This repository is public. Never copy a name, address, phone number, email address, booking
 * reference or payment reference from a live booking, chat, call or email into code, tests,
 * fixtures, docs, screenshots, commit messages or GitHub text. When a real case needs a regression
 * test, rebuild its shape with these people and change every date and time as well.
 *
 * Conventions the customer data guard (scripts/customer-data-guard.mjs) accepts:
 *   - names end in Example, Sample or Demo
 *   - emails use example.com
 *   - UK mobiles use 07700 900000 to 07700 900999 (kept free for fiction by Ofcom)
 *   - streets are "Example" or "Sample" streets; the town and postcode district stay realistic so
 *     pricing and area logic still behave
 *   - booking references run from MAT-0000 to MAT-0999; payment references contain TEST
 */
export type FictionalCustomer = {
  name: string;
  firstName: string;
  email: string;
  mobile: string;
  /** The mobile as WhatsApp reports it: digits only, country code first. */
  whatsappId: string;
  address: string;
  bookingReference: string;
  paymentReference: string;
};

export const FICTIONAL_CUSTOMERS: readonly FictionalCustomer[] = [
  { name: "Alex Example", firstName: "Alex", email: "alex.example@example.com", mobile: "07700 900101", whatsappId: "447700900101", address: "12 Example Street, Lisburn BT28 1AA", bookingReference: "MAT-0101", paymentReference: "TAAATEST101" },
  { name: "Casey Example", firstName: "Casey", email: "casey.example@example.com", mobile: "07700 900102", whatsappId: "447700900102", address: "4 Sample Avenue, Bangor BT20 3AA", bookingReference: "MAT-0102", paymentReference: "TAAATEST102" },
  { name: "Robin Sample", firstName: "Robin", email: "robin.sample@example.com", mobile: "07700 900103", whatsappId: "447700900103", address: "27 Example Park, Belfast BT9 6AA", bookingReference: "MAT-0103", paymentReference: "TAAATEST103" },
  { name: "Morgan Example", firstName: "Morgan", email: "morgan.example@example.com", mobile: "07700 900104", whatsappId: "447700900104", address: "8 Sample Road, Antrim BT41 4AA", bookingReference: "MAT-0104", paymentReference: "TAAATEST104" },
  { name: "Taylor Example", firstName: "Taylor", email: "taylor.example@example.com", mobile: "07700 900105", whatsappId: "447700900105", address: "15 Example Close, Newry BT34 1AA", bookingReference: "MAT-0105", paymentReference: "TAAATEST105" },
  { name: "Jordan Sample", firstName: "Jordan", email: "jordan.sample@example.com", mobile: "07700 900106", whatsappId: "447700900106", address: "3 Sample Gardens, Larne BT40 1AA", bookingReference: "MAT-0106", paymentReference: "TAAATEST106" },
];

/** A made-up customer; the index wraps, so any number is safe. */
export function fictionalCustomer(index = 0): FictionalCustomer {
  return FICTIONAL_CUSTOMERS[((index % FICTIONAL_CUSTOMERS.length) + FICTIONAL_CUSTOMERS.length) % FICTIONAL_CUSTOMERS.length]!;
}
