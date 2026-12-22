"use client";

export type OwnerDashboardToolTab =
  | "jobs"
  | "past"
  | "availability"
  | "more"
  | "pricing"
  | "postcode-pricing"
  | "a2a-quotes"
  | "personal-quotes"
  | "bespoke-requests"
  | "golf-enquiries"
  | "email-centre"
  | "belfast-events"
  | "event-tours"
  | "same-fare"
  | "admin"
  | "money"
  | "requests"
  | "enquiries"
  | "tracking"
  | "whatsapp"
  | "whatsapp-centre"
  | "inbox"
  | "marketing"
  | "google-ads"
  | "empty-legs"
  | "smart-journey"
  | "social-media"
  | "booking-changes"
  | "name-board"
  | "tap-scan";

type OwnerDashboardToolSwitcherProps = {
  value: OwnerDashboardToolTab;
  onChange: (next: OwnerDashboardToolTab) => void;
};

const PRIMARY: { id: "jobs" | "past" | "availability" | "more"; label: string }[] = [
  { id: "jobs", label: "Jobs" },
  { id: "past", label: "Past" },
  { id: "availability", label: "Availability" },
  { id: "more", label: "More" },
];

export const OWNER_MORE_DESTINATIONS: {
  id: OwnerDashboardToolTab;
  label: string;
  hint: string;
}[] = [
  {
    id: "name-board",
    label: "Name Board",
    hint: "Full-screen passenger name sign for airport arrivals — stays on this phone only",
  },
  {
    id: "booking-changes",
    label: "Booking Change Requests",
    hint: "Approve, reject or answer changes customers have asked for. Nothing changes until you decide",
  },
  { id: "inbox", label: "Inbox", hint: "Emails to bookings@ — read and reply with your logo signature" },
  { id: "admin", label: "Job admin", hint: "Awaiting payment, future jobs, refunds, and checkout recovery" },
  { id: "money", label: "Money", hint: "Earned revenue and payments received" },
  {
    id: "tap-scan",
    label: "Tap & Scan",
    hint: "NFC / QR landing visits, review clicks, and verified tip payments",
  },
  { id: "requests", label: "Requests", hint: "Approvals that need a decision, and deposit cash" },
  { id: "enquiries", label: "Enquiries", hint: "Quotes and enquiry jobs" },
  { id: "whatsapp", label: "WhatsApp chats", hint: "What customers asked the WhatsApp assistant and its replies" },
  {
    id: "whatsapp-centre",
    label: "WhatsApp Message Centre",
    hint: "Automatic WhatsApp messages: Save our details (switch, wording, preview, test, history)",
  },
  { id: "marketing", label: "Promo Codes & Email Marketing", hint: "10% email codes, redemptions and customers who opted in to marketing" },
  { id: "google-ads", label: "Google Ads", hint: "Ad spend on Money, and the daily booking file Google Ads collects" },
  { id: "tracking", label: "Tracking", hint: "Driver tracking jobs and acceptance" },
  { id: "pricing", label: "Pricing", hint: "Fares and vehicle pricing" },
  {
    id: "empty-legs",
    label: "Empty Legs",
    hint: "Empty journeys in your diary, the Empty Run discount switch and bookings paid at that price",
  },
  // Smart Journey (owner-only planning diary): listed only in builds with
  // NEXT_PUBLIC_SMART_JOURNEY_DASHBOARD=1, so it stays hidden until the owner approves activation.
  // The flag is read inline so production builds drop the entry (and the panel) entirely.
  ...(process.env.NEXT_PUBLIC_SMART_JOURNEY_DASHBOARD === "1"
    ? [{ id: "smart-journey" as const, label: "Smart Journey", hint: "Your car's diary, empty drives and which passengers could fit. Owner only, planning only" }]
    : []),
  // Social Media Centre (owner-only drafts): listed only in builds with NEXT_PUBLIC_SOCIAL_CENTRE_DASHBOARD=1.
  ...(process.env.NEXT_PUBLIC_SOCIAL_CENTRE_DASHBOARD === "1"
    ? [{ id: "social-media" as const, label: "Social Media Centre", hint: "Prepare, approve and plan Facebook posts. Nothing is sent to Facebook" }]
    : []),
  { id: "postcode-pricing", label: "Postcode Pricing", hint: "Fixed district-to-airport Saloon fares and the configured Estate supplement" },
  {
    id: "bespoke-requests",
    label: "Event & Business Class",
    hint: "Event transfer and bespoke Business Class requests — manual quotations",
  },
  {
    id: "golf-enquiries",
    label: "Golf enquiries",
    hint: "Golf transfer enquiries, personalised quotes, paid golf bookings and the partner report",
  },
  {
    id: "email-centre",
    label: "Email Centre",
    hint: "Customer emails sent through the Email Centre: delivery status, failures, safe retry and preview",
  },
  {
    id: "belfast-events",
    label: "Belfast events",
    hint: "Add, approve and publish Belfast event listings — nothing is public until you publish it",
  },
  {
    id: "event-tours",
    label: "Tour pages",
    hint: "Artist and tour SEO landing pages: group dates, edit content, upload a hero, preview, publish. Separate from event listing approval",
  },
  { id: "a2a-quotes", label: "A2A Quotes", hint: "Address-to-address quote queue" },
  { id: "personal-quotes", label: "Personal & Sent Quotes", hint: "Create personal quotes; amend, reissue or cancel quotes you have sent" },
  { id: "same-fare", label: "Same Fare Test", hint: "Same-fare amendment test" },
];

export function ownerDashboardPrimaryTab(
  value: OwnerDashboardToolTab,
): "jobs" | "past" | "availability" | "more" {
  if (value === "jobs" || value === "past" || value === "availability") return value;
  return "more";
}

/**
 * Compact top switcher for Owner Dashboard tools.
 * Four large targets — no horizontal scrolling. Less-used tools live under More.
 */
export default function OwnerDashboardToolSwitcher({
  value,
  onChange,
}: OwnerDashboardToolSwitcherProps) {
  const selectedPrimary = ownerDashboardPrimaryTab(value);
  return (
    <div
      className="mb-4 rounded-2xl border border-white/10 bg-navy/50 p-2"
      role="tablist"
      aria-label="Owner dashboard tools"
    >
      <div className="grid grid-cols-2 gap-1">
        {PRIMARY.map((option) => {
          const selected = selectedPrimary === option.id;
          return (
            <button
              key={option.id}
              type="button"
              role="tab"
              id={`owner-tool-tab-${option.id}`}
              aria-selected={selected}
              aria-controls={`owner-tool-panel-${option.id}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => onChange(option.id)}
              className={`min-h-12 rounded-xl px-2 py-2 text-center text-sm font-semibold transition-colors ${
                selected
                  ? "bg-emerald text-navy"
                  : "bg-transparent text-white/70 hover:bg-white/5 hover:text-white"
              }`}
            >
              {option.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function OwnerDashboardMoreMenu({
  onChange,
}: {
  onChange: (next: OwnerDashboardToolTab) => void;
}) {
  return (
    <div id="owner-tool-panel-more" role="tabpanel" aria-labelledby="owner-tool-tab-more">
      <p className="text-xs font-semibold uppercase tracking-wider text-white/45">More</p>
      <h2 className="mt-1 text-xl font-bold text-white">Dashboard tools</h2>
      <div className="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-2">
        {OWNER_MORE_DESTINATIONS.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => onChange(item.id)}
            className="min-h-16 rounded-2xl border border-white/10 bg-white/[0.03] px-4 py-3 text-left hover:border-white/25"
          >
            <span className="block text-base font-bold text-white">{item.label}</span>
            <span className="mt-1 block text-sm text-white/55">{item.hint}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

export function OwnerToolBackBar({
  title,
  onBack,
  backLabel = "More",
}: {
  title: string;
  onBack: () => void;
  backLabel?: string;
}) {
  return (
    <div className="mb-4 flex items-center gap-3">
      <button
        type="button"
        onClick={onBack}
        className="min-h-11 shrink-0 rounded-xl border border-white/15 px-4 text-sm font-semibold text-white"
      >
        {backLabel}
      </button>
      <h2 className="text-lg font-bold text-white">{title}</h2>
    </div>
  );
}
