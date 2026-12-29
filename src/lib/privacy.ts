import { TOURS_LIVE } from "./private-tours-mode";
import { BUSINESS_LEGAL } from "@/lib/business-legal";

export const PRIVACY_LAST_UPDATED = "29 December 2026";

const BASE_PRIVACY_SECTIONS = [
  {
    title: "Quote and booking attempts",
    content: [
      "When you receive a quote and continue towards booking, we record a random quote reference, journey, vehicle, displayed fare, timestamps and stages reached (booking started, contact stage, details submitted, payment opened and confirmed payment). This helps us operate the booking service and understand incomplete bookings. Before you submit contact details, the reference does not identify you by name, email or phone.",
      "Clicking Book My Transfer sends an immediate internal email to our team with the journey and displayed quote, even if you have not supplied contact details. Repeated clicks for the same quote are deduplicated. We do not capture what you type into contact fields for this stage tracking, subscribe you to marketing, or send customer follow-up messages from these events. Operational quote and stage records expire after 60 days. Operational emails are subject to our normal email retention practices.",
    ],
  },
  {
    title: "Who we are",
    content: [
      `${BUSINESS_LEGAL.tradingName} provides pre-booked private airport transfers in ${BUSINESS_LEGAL.serviceArea}.`,
      `Contact: ${BUSINESS_LEGAL.email} · ${BUSINESS_LEGAL.phoneDisplay}`,
      `${BUSINESS_LEGAL.operatorNote}.`,
      BUSINESS_LEGAL.addressOnRequestNote,
    ],
  },
  {
    title: "Information we collect",
    content: ["When you request a quote or make a booking, we may collect:"],
    list: [
      "Name, email address and mobile number",
      "Pickup and drop-off addresses (including addresses you select via Google Places on our quote form)",
      "Travel date, time and flight numbers (for airport journeys)",
      "Passenger and luggage details",
      "Saved journey details, original quoted fare and, for email saving, your email address when you choose Save My Quote",
      "Payment confirmation details from our card payment provider (amount, transaction reference)",
      "Optional live location if a customer chooses to share it via WhatsApp",
      "Driver GPS location history may be recorded during booked journeys for operational/dispute evidence",
      "Marketing preferences if you opt in to receive updates (optional)",
      "Limited technical signals for security, fraud prevention and advertising abuse monitoring (such as hashed network identifiers, coarse browser/device category, landing page, referrer host, and advertising campaign parameters when present)",
      "Whether your visit came from one of our Google ads, kept as a simple yes/no note on your booking so we can tell which advertising brings bookings. Unless you accept measurement cookies, this note holds no Google click identifier, sets no cookie and is not sent to Google",
    ],
  },
  {
    title: "How we use your information",
    content: ["We use your information to:"],
    list: [
      "Provide quotations and confirm bookings",
      "Save journey details you request and provide a secure link by email or customer-initiated WhatsApp sharing",
      "Process card payments through our card payment provider",
      "Send booking confirmations and invoices by email",
      "Contact you about your journey (including SMS/WhatsApp where agreed)",
      "Send Driver on the way and arrival updates by email when applicable",
      "Record journey status and GPS route points as operational evidence for service delivery, safety and payment disputes",
      "Log bookings in our business calendar",
      "Respond to enquiries and complaints",
      "Send occasional marketing emails if you have opted in (offers, travel tips and service news)",
      "Monitor for security, fraud prevention and advertising abuse (for example repetitive paid-advertising clicks with no genuine booking activity)",
    ],
  },
  {
    title: "Saved quotes",
    content: [
      "If you use Save My Quote, we retain your journey and original price snapshot until its stated expiry, up to seven days. Email saving also requires your email address. The secure link restores your journey. With a pickup date and time, we also create a fixed-price booking link held until the time stated in the quote; without one, or if you change the journey, the fare is recalculated before booking and may change. Saving does not create a booking.",
      "With your consent, Google Ads click identifiers may be stored with your saved quote until it expires.",
      "We send only the email you request. We do not send saved-quote follow-up messages or subscribe you to marketing. For WhatsApp, you choose the recipient and send the message yourself; their access to the secure link allows them to see the journey.",
      "Mobile numbers are not collected when saving. Limited hashed network and email identifiers are retained for up to one hour to restrict abuse. Keep your secure quote link private.",
    ],
  },
  {
    title: "Discount codes",
    content: [
      "If you ask for a discount code, we use your email address to create a unique code, email it to you and check it when you book. The code is linked to that email address so it can only be used once, by you. Our legal basis is to provide the code you asked for (contract), and our legitimate interest in preventing misuse of the offer.",
      "We record the code, when it was issued, when it expires, whether and on which booking it was used, and the saving given. To limit abuse we also keep a log of code requests with a one-way scrambled (hashed) form of your email address and network address — never your raw IP address.",
      "Asking for a code does not sign you up to marketing emails. You only receive marketing if you also tick the separate, optional marketing box, and you receive your code whether or not you tick it.",
      "Retention: the request log is deleted after 90 days; codes that are never used are deleted 12 months after they expire; for codes that are used, your email address is erased 24 months after use, keeping only the hashed form so the one-code-per-customer rule still works, and the code and amounts for our accounts.",
    ],
  },
  {
    title: "Marketing emails",
    content: [
      "We only send marketing emails if you tick the optional marketing checkbox when booking, enquiring or asking for a discount code. The box is never ticked for you. This is separate from the terms you must accept to complete a booking, and from receiving a discount code.",
      "When you opt in we record your email address, the date and time, where you opted in and the exact wording you agreed to, so we can show that you gave consent. We keep this consent record for up to 3 years.",
      "Marketing emails may include special offers, travel tips and news about our airport transfer and day trip services.",
      "You can withdraw consent at any time with the unsubscribe link in every marketing email, on our unsubscribe page, or by emailing bookings@myairporttaxini.co.uk with the address you wish to remove. Unsubscribing never affects a booking or a discount code you already have.",
      "We do not sell your email address to third parties for their marketing.",
    ],
  },
  {
    title: "Legal basis",
    content: [
      "We process personal data to perform our contract with you (your booking), for legitimate business interests (operating our service safely and efficiently), and where required to comply with law.",
      "Marketing emails are sent only with your consent. You may withdraw consent at any time without affecting your booking.",
    ],
  },
  {
    title: "Who we share data with",
    content: ["We may share limited data with trusted service providers, including:"],
    list: [
      "Our card payment provider (Stripe) — card payment processing",
      "Cloudflare — website hosting and booking API",
      "Email delivery providers — sending confirmations",
      "Google — address autocomplete (Google Places), maps, directions, and calendar logging where configured",
      "Flight data providers — verifying flight numbers you enter",
      "Meta Platforms, Inc. / WhatsApp — when you contact us or send booking messages via WhatsApp, message content and related contact details may be processed through Meta’s WhatsApp Business Platform and our WhatsApp Business provider",
    ],
    footer:
      "When our automated booking or messaging systems are connected to WhatsApp, booking and message information may be processed through Meta’s WhatsApp Business Platform and whichever WhatsApp Business provider we use. We do not sell your personal data.",
  },
  {
    title: "Google Places address search",
    content: [
      "When you type a pickup or drop-off address on our quote form, your search text is sent to Google Places so we can show address suggestions. If you select a suggestion, Google also returns place details (such as the formatted address and place identifier) that we use to quote and book your journey.",
      "Google processes those address searches under Google’s privacy policy. We only accept addresses you select from Google’s suggestions — free-typed text alone is not used as a confirmed booking address.",
      "When you book a cross-border or Republic of Ireland transfer, we process the selected place details to quote and fulfil your journey.",
    ],
  },
  {
    title: "Driver tracking & location records",
    content: [
      "When your driver starts tracking for a booked journey, we may record timestamped GPS points (latitude, longitude, accuracy, speed and heading where the device provides them).",
      "We use this data to show you a live tracking page, to operate the journey safely, and to keep an internal journey record that may support payment or service disputes. A journey record does not guarantee the outcome of any card chargeback.",
      "Journey and driver location information, together with booking-event information, may be recorded and retained where necessary for providing and managing the booked service, safety and security, resolving complaints, fraud prevention, payment and refund disputes, and establishing or defending legal claims.",
      "We email Driver on the way and arrival updates on travel day. Your driver may share live location via WhatsApp when appropriate. We do not use a public website live-tracking page.",
      "We do not intentionally collect unnecessary device identifiers beyond what is needed to operate location sharing, and we do not add invasive device fingerprinting solely for chargeback purposes.",
    ],
  },
  {
    title: "Retention",
    content: [
      "Booking and payment records are kept as long as needed for customer service, accounting, tax and dispute resolution — typically up to 6 years where required for tax or accounting, then deleted or anonymised where we no longer need them.",
      "Saved quotes are kept for the 7-day validity window and a short additional period for audit and conversion tracking, then removed automatically from active storage.",
      "Driver GPS journey evidence is retained as an operational/dispute record for a configurable period (default around 13 months / ~400 days unless a longer period is set for the business). It is not retained indefinitely. If a pickup is recorded as unsuccessful, the part of the location record from around that pickup is kept with the incident record for up to 6 years, in case of a payment dispute or legal claim.",
      "Journey records and any operational GPS evidence are retained only as needed for disputes, safety, and legal requirements. Optional WhatsApp live location is controlled by the sender inside WhatsApp.",
      "Refund and cancellation audit records are kept with the related booking for the same accounting/dispute retention period.",
      "Advertising abuse / security monitoring event records are retained for about 90 days, then removed or anonymised. Aggregated non-identifying statistics may be kept longer.",
      "Discount codes and requests for them are kept as set out under “Discount codes” above. Marketing consent records are kept for up to 3 years; once you unsubscribe we keep your address on a suppression record only so we never email you marketing again.",
    ],
  },
  {
    title: "Your rights",
    content: [
      "Under UK GDPR you may request access, correction or deletion of your personal data, or object to certain processing. Contact us at bookings@myairporttaxini.co.uk.",
      "You may also complain to the Information Commissioner's Office (ICO).",
    ],
  },
  {
    title: "Cookies",
    content: [
      "This website uses essential browser storage to remember payment return state during checkout and to store your cookie preference. If you close our discount offer or ask for a code, we store a small note in your browser so the offer is not shown again (for 30 days after closing it, or at all after you have asked for a code).",
      "We may also use a short-lived essential session identifier for security, fraud prevention and advertising abuse monitoring. This is separate from optional marketing measurement and is not used to identify individual competitors.",
      "Optional Google Ads cookies are used only if you choose “Accept measurement cookies” on our consent banner. When accepted, we load the Google tag sitewide with Google Consent Mode so Google may measure fixed-price quotes, saved booking requests and completed paid bookings, subject to that consent choice.",
      "The Google tag may set Google cookies used for conversion measurement. It is not used for general site analytics browsing tracking.",
      "With your consent, we may also send securely hashed booking contact details (such as email or phone) to Google as enhanced conversions to improve measurement accuracy. These details are hashed in the browser before they are sent.",
      "You can change your mind later by clearing site data for this website in your browser settings; the consent banner will appear again if no preference is stored.",
    ],
  },
  {
    title: "Changes",
    content: [
      "We may update this policy from time to time. The date at the top of this page shows when it was last revised.",
    ],
  },
] as const;

/** Private Tours wording appears only in the live build, together with the tours pages themselves. */
const PRIVATE_TOURS_PRIVACY_SECTIONS = [
  {
    title: "Private Tours enquiries",
    content: [
      "If you ask for a private tour quote, we keep the details you send (your name, email, phone number, the date, guests, your chosen attractions, where you start and finish, any flight or cruise details and any notes) so we can prepare and send your personal quote. They are visible only to us and are deleted automatically after 30 days.",
      "If you tell us about mobility preferences and tick the box to agree, we keep them with your enquiry only to plan the day around them. We do not use them for advertising or analytics.",
      "A saved Private Tours itinerary holds your chosen attractions, date, times, general start and finish areas and preferences only, with no contact details, address or flight number, and is deleted after 30 days. Your attraction selection and day settings while browsing are kept in your own browser. Sending an enquiry is not a booking and nothing is charged.",
    ],
  },
] as const;

export const PRIVACY_SECTIONS = TOURS_LIVE ? [...BASE_PRIVACY_SECTIONS, ...PRIVATE_TOURS_PRIVACY_SECTIONS] : [...BASE_PRIVACY_SECTIONS];
