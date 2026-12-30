import { withBasePath } from "@/lib/paths";
import {
  ON_THE_WAY_HEADING,
  ON_THE_WAY_LIVE_LOCATION_LINE,
  ON_THE_WAY_LOCATION_LINE,
  ON_THE_WAY_THANKS_LINE,
} from "../../shared/company-voice-journey";
import { BRAND_WHATSAPP_HANDLE } from "../../shared/branded-email-template";

/**
 * "Book. Stay informed. Relax." — homepage showcase for the complimentary driver updates
 * (owner, 12 Dec 2026). Sits directly below the homepage quote calculator.
 *
 * - The email phone shows the real "Driver on the way" email: the same header image and the same
 *   wording, read from shared/company-voice-journey.ts, so the example can never drift from what
 *   customers receive, followed by the email's WhatsApp link (company details are footer-only). Only "To: Sam Example" is invented (dummy customer).
 * - The WhatsApp phone uses a fictional, drawn map (inline SVG, no real location) and the driver's
 *   own message wording. Live location is OPTIONAL: it is the driver's WhatsApp sharing, never
 *   website GPS tracking, and the copy must keep saying so.
 * - Seamus McMahon's Google review excerpt is genuine. No review count or star rating is hard-coded.
 *
 * Server component (no JavaScript). Images are tiny and lazy-loaded. A <div role="region">, not a
 * <section>: the light-design stylesheet restyles every `main > section` in alternating bands.
 * Headings are h2/h3 only — the homepage H1 is frozen (SEO stability freeze) — and the section adds
 * no links, so homepage titles, H1, internal linking and structured data are unchanged.
 * Text greens on white use #16803C (emerald #2FBF4A is not readable as small text on white);
 * emerald is used for the icons, ticks and accents.
 */

const GREEN_TEXT = "text-[#16803C]";

function PhoneFrame({ children, label }: { children: React.ReactNode; label: string }) {
  return (
    <div
      className="w-full max-w-[290px] overflow-hidden rounded-[28px] border-[6px] border-[#13263c] bg-white shadow-[0_10px_24px_-8px_rgba(7,28,56,0.28)]"
      role="img"
      aria-label={label}
    >
      <div className="flex h-[34px] items-center justify-between px-4 pb-1 pt-2.5 text-[10px] font-bold text-navy" aria-hidden>
        <span>10:30</span>
        <span className="h-3 w-14 rounded-full bg-[#13263c]" />
        <span className="tracking-tight">●●● ▮</span>
      </div>
      <div aria-hidden>{children}</div>
    </div>
  );
}

/**
 * The real "Your driver details" email sent when a driver is assigned (shared/booking-job.ts
 * buildCustomerDriverDetailsEmail, branded by buildDriverDetailsBrandedEmail), with dummy details.
 * The email itself shows only the driver's first name and masks the registration ("AB12 ***").
 * 07700 900xxx is an Ofcom drama number, never a real phone. Compact: the closing lines after the
 * WhatsApp link are left out, as on the on-the-way example.
 */
function DriverAssignedPhone({ executiveExample = false }: { executiveExample?: boolean }) {
  const row = "flex justify-between gap-2 border-b border-[#e3e9ee] py-[3px] last:border-b-0";
  return (
    <PhoneFrame label="Example of the driver assigned email from My Airport Taxi NI">
      <div className="border-b border-[#e6ebef] px-3.5 py-2 text-[11px] text-[#1f6cb3]">‹ Inbox</div>
      <div className="px-3.5 pb-2.5 pt-3">
        <p className="text-[15px] font-extrabold leading-snug text-navy">Your driver details — My Airport Taxi NI</p>
        <div className="mt-2.5 flex items-center gap-2 text-[10px] leading-tight text-[#526474]">
          <img src={withBasePath("/showcase/avatar.webp")} alt="" width={28} height={28} loading="lazy" decoding="async" className="h-7 w-7 rounded-full" />
          <div>
            <strong className="block text-[11px] text-navy">My Airport Taxi NI</strong>
            To: Sam Example
          </div>
        </div>
      </div>
      <div className="bg-navy px-2 pb-2.5 pt-2">
        <div className="overflow-hidden rounded-[10px] bg-white">
          <img
            src={withBasePath("/email/header-navy.png")}
            alt=""
            width={600}
            height={89}
            loading="lazy"
            decoding="async"
            className="block h-auto w-full"
          />
          <div className="px-3.5 pb-3.5 pt-3">
            <p className={`text-[9px] font-bold uppercase tracking-[0.12em] ${GREEN_TEXT}`}>Your driver details</p>
            <p className="mt-1 font-display text-[19px] font-bold leading-tight text-navy">Hi Sam</p>
            <span className={`mt-1 inline-block rounded-full bg-[#e8f7eb] px-2 py-0.5 text-[9.5px] font-bold ${GREEN_TEXT}`}>Driver assigned</span>
            <p className="mt-1.5 text-[11px] leading-[1.45] text-[#334155]">Here are your driver details for 20-12-2026 at 10:30:</p>
            <div className="mt-1.5 rounded-lg bg-[#f1f5f8] px-2.5 py-1.5">
              <p className="text-[8.5px] font-bold uppercase tracking-[0.1em] text-[#5f7082]">Your journey</p>
              <p className={`mt-0.5 text-[8px] font-bold uppercase tracking-[0.06em] ${GREEN_TEXT}`}>Journey 1 · 20-12-2026 at 10:30</p>
              <p className="text-[10.5px] font-bold leading-snug text-navy">Belfast International Airport (BFS)</p>
              <p className={`text-[10px] font-bold leading-none ${GREEN_TEXT}`}>↓</p>
              <p className="text-[10.5px] font-bold leading-snug text-navy">Belfast city centre</p>
            </div>
            <div className="mt-1.5 rounded-lg bg-[#f1f5f8] px-2.5 py-1.5 text-[10px]">
              <p className="text-[8.5px] font-bold uppercase tracking-[0.1em] text-[#5f7082]">Your driver</p>
              <p className={row}><span className="text-[#5f7082]">Driver</span><strong className="text-navy">Alex</strong></p>
              <p className={row}><span className="text-[#5f7082]">Driver mobile</span><strong className="text-navy">07700 900123</strong></p>
              <p className={row}><span className="text-[#5f7082]">Vehicle</span><strong className="text-navy">{executiveExample ? "Executive vehicle" : "Blue Skoda Superb"}</strong></p>
              <p className={row}><span className="text-[#5f7082]">Registration</span><strong className="text-navy">AB12 ***</strong></p>
            </div>
            <p className={`mt-2 text-[11px] font-bold underline ${GREEN_TEXT}`}>WhatsApp {BRAND_WHATSAPP_HANDLE}</p>
          </div>
        </div>
      </div>
      <p className="border-t border-[#eef1f4] px-3 py-2 text-center text-[9px] text-[#5f6f80]">Example email · dummy details</p>
    </PhoneFrame>
  );
}

function EmailPhone() {
  return (
    <PhoneFrame label="Example of the Driver on the way email from My Airport Taxi NI">
      <div className="border-b border-[#e6ebef] px-3.5 py-2 text-[11px] text-[#1f6cb3]">‹ Inbox</div>
      <div className="px-3.5 pb-2.5 pt-3">
        <p className="text-[15px] font-extrabold leading-snug text-navy">Your driver is on the way — My Airport Taxi NI</p>
        <div className="mt-2.5 flex items-center gap-2 text-[10px] leading-tight text-[#526474]">
          <img src={withBasePath("/showcase/avatar.webp")} alt="" width={28} height={28} loading="lazy" decoding="async" className="h-7 w-7 rounded-full" />
          <div>
            <strong className="block text-[11px] text-navy">My Airport Taxi NI</strong>
            To: Sam Example
          </div>
        </div>
      </div>
      <div className="bg-navy px-2 pb-2.5 pt-2">
        <div className="overflow-hidden rounded-[10px] bg-white">
          <img
            src={withBasePath("/email/header-navy.png")}
            alt=""
            width={600}
            height={89}
            loading="lazy"
            decoding="async"
            className="block h-auto w-full"
          />
          <div className="px-3.5 pb-3.5 pt-3">
            <p className={`text-[9px] font-bold uppercase tracking-[0.12em] ${GREEN_TEXT}`}>On the way</p>
            <p className="mt-1 font-display text-[19px] font-bold leading-tight text-navy">{ON_THE_WAY_HEADING}</p>
            <p className="mt-2 text-[11.5px] leading-[1.5] text-[#334155]">{ON_THE_WAY_LOCATION_LINE}</p>
            <p className="mt-1.5 text-[11.5px] leading-[1.5] text-[#334155]">{ON_THE_WAY_LIVE_LOCATION_LINE}</p>
            <p className="mt-1.5 text-[11.5px] leading-[1.5] text-[#334155]">{ON_THE_WAY_THANKS_LINE}</p>
            {/* As in the corrected email (12 Dec 2026): the WhatsApp link follows the message; the
                company name and website appear only in the email's footer. Plain text, not a link. */}
            <p className={`mt-2 text-[11px] font-bold underline ${GREEN_TEXT}`}>WhatsApp {BRAND_WHATSAPP_HANDLE}</p>
          </div>
        </div>
      </div>
      <p className="border-t border-[#eef1f4] px-3 py-2 text-center text-[9px] text-[#5f6f80]">Example email · no real booking details</p>
    </PhoneFrame>
  );
}

/** Fictional streets — deliberately not any real place. */
function FictionalMap() {
  return (
    <svg viewBox="0 0 240 140" className="block h-[128px] w-full rounded-md" xmlns="http://www.w3.org/2000/svg" aria-hidden>
      <rect width="240" height="140" fill="#eae9e1" />
      <g fill="#cce3b9">
        <path d="M0 0H73L95 48 52 74 0 60Z" />
        <path d="M169 0H240V85L200 62 168 37Z" />
        <path d="M0 105L60 91 102 140H0Z" />
        <path d="M181 98L240 84V140H170Z" />
      </g>
      <g fill="none" stroke="#d2d0c6" strokeWidth="10">
        <path d="M-10 25L250 104M62 -10L129 155M-10 106L251 35M175 -10L157 155" />
      </g>
      <g fill="none" stroke="#fff" strokeWidth="7">
        <path d="M-10 25L250 104M62 -10L129 155M-10 106L251 35M175 -10L157 155" />
      </g>
      <g fill="none" stroke="#fff" strokeWidth="3">
        <path d="M20 0L38 140M0 62L240 127M115 0L138 140M0 134L240 60" />
      </g>
      <circle cx="122" cy="70" r="24" fill="#2FBF4A" opacity=".2" />
      <path d="M122 48C110 48 103 57 103 68C103 82 122 94 122 94S141 82 141 68C141 57 134 48 122 48Z" fill="#071C38" stroke="#fff" strokeWidth="2" />
      <circle cx="122" cy="68" r="6.5" fill="#2FBF4A" />
      <text x="6" y="134" fontFamily="Arial, sans-serif" fontSize="8" fill="#5e6f66">Illustrative map</text>
    </svg>
  );
}

function WhatsAppPhone() {
  return (
    <PhoneFrame label="Example of a driver sharing their live location on WhatsApp">
      <div className="flex items-center gap-2 border-t border-[#e4e9e5] bg-[#edf3ef] px-2.5 py-2">
        <span className="text-xl leading-none text-[#223d31]">‹</span>
        <img src={withBasePath("/showcase/avatar.webp")} alt="" width={28} height={28} loading="lazy" decoding="async" className="h-7 w-7 rounded-full" />
        <div className="leading-tight">
          <strong className="block text-[12px] text-navy">Your driver</strong>
          <span className="text-[9.5px] text-[#55675b]">My Airport Taxi NI</span>
        </div>
      </div>
      <div
        className="space-y-2.5 bg-[#f1eee8] px-2.5 pb-3.5 pt-3.5"
        style={{ backgroundImage: "radial-gradient(#c7c4b830 .8px, transparent .8px)", backgroundSize: "14px 14px" }}
      >
        <div className="mr-3 rounded-[4px_10px_10px_10px] bg-white px-2.5 py-2 text-[11.5px] leading-[1.45] text-[#1d2b24] shadow-[0_1px_3px_rgba(0,0,0,0.06)]">
          Hi, I’m your driver from My Airport Taxi NI. 🚘 I’m now on my way to collect you. If I share my live location below, you’ll be able to follow my progress directly through WhatsApp.
          <span className="mt-1 block text-right text-[9px] text-[#68766f]">10:30</span>
        </div>
        <div className="mr-3 rounded-lg bg-white p-1 shadow-[0_1px_3px_rgba(0,0,0,0.06)]">
          <FictionalMap />
          <div className="flex items-start gap-2 px-1.5 pb-1 pt-1.5">
            <span className="text-[15px] leading-none text-[#1f9a36]">◉</span>
            <div className="leading-tight">
              <strong className="block text-[12px] text-[#143a2a]">Live location</strong>
              <span className="text-[10px] text-[#5e7166]">Shared by your driver</span>
            </div>
          </div>
          <span className="block pr-1.5 text-right text-[9px] text-[#68766f]">10:30</span>
        </div>
      </div>
      <div className="flex items-center gap-1.5 bg-[#edf3ef] px-2.5 py-2 text-[13px] text-[#42634f]">
        ＋ <span className="flex-1 rounded-2xl bg-white px-2.5 py-1.5 text-[11px] text-[#738278]">Message</span>
      </div>
    </PhoneFrame>
  );
}

function Icon({ name }: { name: "mail" | "car" | "pin" | "bell" }) {
  const common = { fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  return (
    <span className="grid h-9 w-9 shrink-0 place-items-center rounded-[10px] bg-[#e8f7eb] text-[#1F9A36]" aria-hidden>
      <svg viewBox="0 0 24 24" className="h-[18px] w-[18px]" {...common}>
        {name === "mail" ? (
          <>
            <rect x="3" y="5" width="18" height="14" rx="2" />
            <path d="m3 7 9 6 9-6" />
          </>
        ) : null}
        {name === "car" ? <path d="M4 17h16M5 17v-5l2-5h10l2 5v5M5 12h14M7 17v2M17 17v2M8 14h.1M16 14h.1" /> : null}
        {name === "pin" ? (
          <>
            <path d="M12 22s8-7 8-13a8 8 0 0 0-16 0c0 6 8 13 8 13Z" />
            <circle cx="12" cy="9" r="2.5" />
          </>
        ) : null}
        {name === "bell" ? <path d="M18 8a6 6 0 0 0-12 0c0 7-3 8-3 8h18s-3-1-3-8M10 20h4" /> : null}
      </svg>
    </span>
  );
}

const FEATURES = [
  { icon: "mail", title: "Driver details in advance", text: "Know your driver and vehicle before pickup." },
  { icon: "car", title: "Complimentary driver updates", text: "Know when your driver is on the way." },
  { icon: "pin", title: "Optional WhatsApp live location", text: "See your driver’s location if they share it with you." },
  { icon: "bell", title: "Know when your driver is ready to collect you", text: "Less uncertainty at pickup." },
] as const;

function examples(executiveExample: boolean) {
  return [
    { phone: <DriverAssignedPhone executiveExample={executiveExample} />, caption: "Driver assigned email", note: "Example email · Dummy details" },
    { phone: <EmailPhone />, caption: "Driver on the way email", note: "Example email" },
    { phone: <WhatsAppPhone />, caption: "Optional live location via WhatsApp", note: "When your driver shares it · Illustrative example" },
  ];
}

export default function DriverUpdatesShowcase({ executiveExample = false }: { executiveExample?: boolean }) {
  return (
    <div
      id="driver-updates"
      data-driver-showcase
      role="region"
      aria-labelledby="driver-showcase-heading"
      className="bg-[#F4F7FA] px-3 py-8 sm:px-6 md:py-12"
    >
      <div className="mx-auto max-w-[1180px] rounded-[22px] border border-[#e1e8ed] bg-white px-4 pb-6 pt-7 text-navy shadow-[0_9px_32px_rgba(20,53,74,0.05)] sm:px-8 md:rounded-3xl md:px-9 md:pb-7 md:pt-9">
        <div className="mx-auto max-w-[760px] text-center">
          <p className={`text-[11px] font-extrabold uppercase tracking-[0.2em] ${GREEN_TEXT}`}>The My Airport Taxi NI experience</p>
          <h2
            id="driver-showcase-heading"
            className="mt-3 text-balance font-sans text-[2rem] font-extrabold leading-[1.08] tracking-[-0.03em] text-navy sm:text-[2.5rem] lg:text-[3rem]"
          >
            Book. <span className={`${GREEN_TEXT} whitespace-nowrap`}>Stay informed.</span> Relax.
          </h2>
          <p className="mx-auto mt-3 max-w-[640px] text-pretty text-[15px] leading-relaxed text-[#4e6074] md:text-base">
            From booking to pickup, enjoy complimentary driver status updates, plus optional live location sharing
            via WhatsApp when your driver shares it. No tracking app needed.
          </p>
        </div>

        <div className="mx-auto mt-7 grid max-w-[1110px] grid-cols-[minmax(0,1fr)] items-start gap-7 md:mt-8 md:grid-cols-2 md:gap-x-6 lg:grid-cols-[1fr_1fr_1fr_1.12fr] lg:gap-5">
          {/* The three examples, in the order customers receive them (owner, 12 Dec 2026), sit in a
              swipe row (CSS scroll-snap, no JavaScript) below 1200px; 1200px+ side by side with the
              review column on the right, as in the original design. */}
          <div className="min-w-0 md:col-span-2 lg:contents">
            <div
              data-showcase-phones
              className="-mx-4 flex snap-x snap-mandatory items-start gap-4 overflow-x-auto px-[9%] pb-2 [scrollbar-width:none] sm:-mx-8 lg:contents [&::-webkit-scrollbar]:hidden"
            >
              {examples(executiveExample).map((example, index) => (
                <figure
                  key={example.caption}
                  className="flex w-[82%] max-w-[290px] shrink-0 snap-center flex-col items-center lg:w-auto lg:max-w-none"
                >
                  {example.phone}
                  <figcaption className="mt-3.5 text-center">
                    <span className="block text-sm font-bold text-navy">{example.caption}</span>
                    <span className="mt-0.5 block text-xs text-[#5f7082]">{example.note}</span>
                    <span className="mt-1.5 block text-[11px] font-semibold text-[#5f7082] lg:hidden" aria-hidden>
                      <span className="tracking-[2px]">{[0, 1, 2].map((dot) => (dot === index ? "●" : "○")).join("")}</span>
                      {"  "}
                      {index + 1} of 3 · Swipe for more
                    </span>
                  </figcaption>
                </figure>
              ))}
            </div>
          </div>

          <div className="flex flex-col gap-4 md:col-span-2 md:grid md:grid-cols-2 md:gap-x-6 lg:col-span-1 lg:flex">
            <figure className="rounded-2xl border border-[#e3ebef] bg-[#f5f8fa] px-5 pb-4 pt-5 md:row-span-4 lg:row-span-1">
              <p className="text-[19px] leading-none tracking-[2px] text-[#E0A100]" role="img" aria-label="5 out of 5 stars">
                ★★★★★
              </p>
              <blockquote className="mt-3 text-[16.5px] font-semibold leading-[1.48] tracking-[-0.01em] text-navy">
                “The taxi driver shared his parked live position near the airport with my phone, which I found very helpful.”
              </blockquote>
              <figcaption className="mt-3">
                <span className="block text-[13px] font-bold text-navy">Seamus McMahon</span>
                <span className="mt-0.5 block text-xs text-[#5f7082]">Google review · December 2026</span>
              </figcaption>
            </figure>
            <ul className="contents">
              {FEATURES.map((feature) => (
                <li key={feature.title} className="flex items-start gap-3">
                  <Icon name={feature.icon} />
                  <div>
                    <h3 className="text-[14px] font-bold leading-snug text-navy">{feature.title}</h3>
                    <p className="mt-0.5 text-[13px] leading-snug text-[#4e6074]">{feature.text}</p>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </div>

        <p className="mx-auto mt-7 max-w-[1060px] border-t border-[#e5ebef] pt-4 text-center text-[13.5px] font-bold leading-relaxed text-navy">
          Professional service. Personal communication. Peace of mind.
          <span className={`block text-xs font-semibold ${GREEN_TEXT} sm:ml-2 sm:inline`}>Complimentary with every transfer.</span>
        </p>
      </div>
    </div>
  );
}
