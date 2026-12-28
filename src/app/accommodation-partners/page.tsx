import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./accommodation-partners.css";
import Footer from "@/components/Footer";
import Header from "@/components/Header";
import PartnerApplicationForm from "@/components/accommodation-partners/PartnerApplicationForm";
import PartnerLaunchNote from "@/components/accommodation-partners/PartnerLaunchNote";
import PartnerListingCard from "@/components/accommodation-partners/PartnerListingCard";
import { withBasePath } from "@/lib/paths";
import { SITE } from "@/lib/data";
import { PARTNER_PAGE_PATH } from "../../../shared/accommodation-partners";

const TITLE = `Accommodation Partner Programme | ${SITE.name}`;
const DESCRIPTION = "For hotels, guest houses, B&Bs and holiday lets: a guest discount on airport transfers to or from your property, a free listing on our website and no fees to join.";

export const metadata: Metadata = {
  title: { absolute: TITLE },
  description: DESCRIPTION,
  alternates: { canonical: PARTNER_PAGE_PATH },
  // Kept out of search results while the owner's SEO stability freeze is in place (AGENTS.md). Partners are sent the link.
  robots: { index: false, follow: true },
  openGraph: { title: TITLE, description: DESCRIPTION, url: PARTNER_PAGE_PATH, images: [{ url: "/og-image-square.png?v=20261113b", alt: SITE.name }] },
};

const IMG = "/images/accommodation-partners/";
const WRAP = "mx-auto w-full max-w-[1200px] px-[clamp(16px,4vw,32px)]";
const SECTION = `${WRAP} pt-14 sm:pt-20`;
const H2 = "partner-display text-[clamp(30px,7vw,46px)] leading-[1.08] text-[#071c38] [text-wrap:balance]";
const LEAD = "mt-4 max-w-2xl text-lg leading-relaxed text-[#33445a]";
const BTN = "inline-flex min-h-[3.25rem] items-center justify-center rounded-full px-7 text-center font-extrabold focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[#2fbf4a]";

const BENEFITS = [
  { title: "10% off for your guests", text: "An exclusive discount on eligible standard online transfer fares, to or from your property." },
  { title: "Your own booking link", text: "Every approved partner gets a dedicated link. Your property is already filled in when guests open it." },
  { title: "A free listing on our website", text: "Your photograph, description and location, with a button that takes visitors to your own website." },
  { title: "Nothing to pay", text: "No joining fee and no membership fee." },
  { title: "Nothing to manage", text: "Guests book with, and pay, My Airport Taxi NI directly. We look after the journey and any questions about it." },
];

const STEPS = [
  { title: "Apply", text: "Fill in the form on this page. It takes a few minutes." },
  { title: "We review it", text: "Every application is looked at and approved by hand. We’ll reply by email." },
  { title: "Add our links", text: "We send you your booking link and the wording to place on your website." },
  { title: "We switch it on", text: "Once we’ve checked the links on your website, your guests’ discount is activated." },
];

const TERMS = [
  "The discount is 10% off the vehicle fare for Saloon and Estate transfers booked and paid for online.",
  "It covers transfers to or from your property, in either direction.",
  "Airport access charges, tolls and optional extras such as Meet & Greet are charged in full.",
  "It can’t be combined with any other offer. On a return booking it replaces our usual return discount.",
  "Business Class, the 7 Seater and event transfers aren’t included, and some busy dates are excluded.",
  "The discount only works through your own link. There is no code to share, and we can pause or withdraw a link at any time.",
];

function Tick() {
  return (
    <svg viewBox="0 0 24 24" className="mt-0.5 h-6 w-6 shrink-0" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="11" fill="#e3f6e7" />
      <path d="M7.5 12.4l3 3 6-6.4" stroke="#18700a" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** One step of the guest's journey: a small picture of the screen they see, then what happens. */
function GuestStep({ n, title, text, children }: { n: number; title: string; text: string; children: ReactNode }) {
  return (
    <li className="flex min-w-0 flex-col">
      <div aria-hidden="true" className="flex h-[21rem] flex-col overflow-hidden rounded-[20px] border border-[#dce3ec] bg-white text-[0.82rem] leading-snug text-[#33445a] shadow-[0_18px_40px_-30px_rgba(7,28,56,0.55)]">
        {children}
      </div>
      <h3 className="mt-5 text-xl font-extrabold leading-tight text-[#071c38]"><span className="text-[#18700a]">{n}.</span> {title}</h3>
      <p className="mt-2 leading-relaxed text-[#33445a]">{text}</p>
    </li>
  );
}
const Bar = ({ children }: { children: ReactNode }) => <div data-on-navy className="flex min-h-11 items-center bg-[#071c38] px-4 text-sm font-bold"><span>{children}</span></div>;
const Row = ({ a, b, strong = false }: { a: string; b: string; strong?: boolean }) => (
  <div className={`flex justify-between gap-3 py-2 ${strong ? "border-t border-[#dce3ec] pt-3 text-base font-extrabold text-[#071c38]" : ""}`}><span>{a}</span><span className="shrink-0 tabular-nums">{b}</span></div>
);

export default function AccommodationPartnersPage() {
  return (
    <>
      <Header />
      <main className="partner-page min-h-screen overflow-x-clip pb-20">
        <header data-on-navy className="relative isolate overflow-hidden bg-[#071c38]">
          <picture>
            <source media="(min-width: 768px)" srcSet={`${withBasePath(`${IMG}hotel-arrival-1200.webp`)} 1200w, ${withBasePath(`${IMG}hotel-arrival-1672.webp`)} 1672w`} sizes="100vw" />
            {/* eslint-disable-next-line @next/next/no-img-element -- static export with hand-made sizes */}
            <img src={withBasePath(`${IMG}hotel-arrival-portrait-800.webp`)} width={800} height={801} fetchPriority="high" alt="A car waiting at a hotel entrance in the evening (representative image)" className="relative mt-16 block h-60 w-full object-cover object-[60%_70%] sm:h-80 md:absolute md:inset-0 md:mt-0 md:h-full md:object-[70%_60%]" />
          </picture>
          <div aria-hidden="true" className="absolute inset-0 hidden bg-[linear-gradient(90deg,#071c38_0%,rgba(7,28,56,0.92)_34%,rgba(7,28,56,0.35)_64%,rgba(7,28,56,0.05)_100%)] md:block" />
          <div className={`${WRAP} relative pb-12 pt-8 md:pb-24 md:pt-44 xl:pb-28 xl:pt-52`}>
            <div className="max-w-[36rem]">
              <p data-green className="font-bold">Accommodation Partner Programme</p>
              <h1 className="partner-display mt-3 text-[clamp(38px,9.5vw,64px)] leading-[1.02] [text-wrap:balance]">Private transfers for your guests, to or from your door</h1>
              <p data-soft className="mt-5 text-lg leading-relaxed">Offer your guests 10% off airport transfers to or from your accommodation, and get a free listing on our website. For hotels, guest houses, B&amp;Bs and holiday lets.</p>
              <div className="mt-7 flex flex-col gap-3 sm:flex-row">
                <a href="#apply" className={`${BTN} bg-[#2fbf4a] hover:bg-[#28a83f]`}><span data-keep className="!text-[#071c38] [-webkit-text-fill-color:#071c38]">Apply to become a partner</span></a>
                <a href="#guest-experience" className={`${BTN} partner-outline`}><span>See what guests see</span></a>
              </div>
              <PartnerLaunchNote />
            </div>
          </div>
        </header>

        <section className={SECTION}>
          <h2 className={H2}>What your property gets</h2>
          <dl className="mt-8 grid gap-x-10 border-t border-[#cfd8e3] md:grid-cols-2">
            {BENEFITS.map((b, i) => (
              <div key={b.title} className={`flex gap-4 border-b border-[#cfd8e3] py-6 ${i === 0 ? "md:col-span-2" : ""}`}>
                <Tick />
                <div>
                  <dt className={`font-extrabold leading-tight text-[#071c38] ${i === 0 ? "text-2xl" : "text-xl"}`}>{b.title}</dt>
                  <dd className={`mt-1.5 max-w-2xl leading-relaxed text-[#33445a] ${i === 0 ? "text-lg" : ""}`}>{b.text}</dd>
                </div>
              </div>
            ))}
          </dl>
        </section>

        <section className={SECTION}>
          <div data-on-navy className="grid gap-8 rounded-[24px] bg-[#071c38] p-6 sm:p-10 lg:grid-cols-[1.1fr_1fr] lg:items-center lg:p-14">
            <div>
              <h2 className="partner-display text-[clamp(30px,7vw,46px)] leading-[1.08] [text-wrap:balance]">What we ask in return</h2>
              <p data-soft className="mt-4 text-lg leading-relaxed">Feature My Airport Taxi NI on your own website, somewhere guests will find it, such as your location or guest information page.</p>
            </div>
            <ul className="space-y-4 text-lg">
              <li className="flex gap-3"><Tick /><span>A link to our website, www.myairporttaxini.co.uk</span></li>
              <li className="flex gap-3"><Tick /><span>Your dedicated guest booking link</span></li>
            </ul>
          </div>
        </section>

        <section className={SECTION}>
          <h2 className={H2}>How to join</h2>
          <ol className="mt-8 grid gap-8 sm:grid-cols-2 lg:grid-cols-4">
            {STEPS.map((s, i) => (
              <li key={s.title} className="border-t-[3px] border-[#2fbf4a] pt-4">
                <h3 className="text-xl font-extrabold text-[#071c38]">{i + 1}. {s.title}</h3>
                <p className="mt-2 leading-relaxed text-[#33445a]">{s.text}</p>
              </li>
            ))}
          </ol>
        </section>

        <section className={SECTION}>
          <div className="grid gap-8 lg:grid-cols-[1fr_minmax(0,28rem)] lg:items-center lg:gap-16">
            <div>
              <h2 className={H2}>Your listing on our website</h2>
              <p className={LEAD}>Approved partners appear on our Places to stay page. The Visit Website button goes straight to your own website.</p>
              <p className="mt-4 max-w-2xl rounded-xl border border-[#cfd8e3] bg-white p-4 leading-relaxed text-[#33445a]"><strong className="text-[#071c38]">This is an illustrative example.</strong> The Sample Hotel isn’t a real property or an existing partner.</p>
            </div>
            <PartnerListingCard
              example
              name="The Sample Hotel"
              location="Belfast, Northern Ireland"
              type="Hotel"
              description="A welcoming city hotel with comfortable rooms, a freshly cooked breakfast and a front desk that’s always happy to help."
              image={withBasePath(`${IMG}example-hotel-760.webp`)}
            />
          </div>
        </section>

        <section id="guest-experience" className={`${SECTION} scroll-mt-16`}>
          <h2 className={H2}>What your guests see</h2>
          <p className={LEAD}>From your website to a confirmed transfer. The hotel and the fares below are examples.</p>
          <ol className="mt-8 grid gap-10 md:grid-cols-2 md:gap-8 xl:grid-cols-4 xl:gap-6">
            <GuestStep n={1} title="They follow your link" text="Guests tap the transfer button on your website or in your booking emails.">
              <div className="flex min-h-11 items-center border-b border-[#dce3ec] px-4 text-sm font-bold text-[#071c38]">The Sample Hotel</div>
              {/* eslint-disable-next-line @next/next/no-img-element -- static export */}
              <img src={withBasePath(`${IMG}example-hotel-760.webp`)} alt="" loading="lazy" className="h-28 w-full object-cover" />
              <div className="p-4">
                <p className="text-base font-extrabold text-[#071c38]">Getting here</p>
                <p className="mt-1.5">Save 10% on airport transfers to or from the hotel with our partner, My Airport Taxi NI.</p>
                <span data-on-navy className="mt-4 flex min-h-10 items-center justify-center rounded-lg bg-[#071c38] font-bold"><span>Book your transfer</span></span>
              </div>
            </GuestStep>
            <GuestStep n={2} title="Your property is filled in" text="Guests say whether they’re arriving or leaving, and your address is already in place. They add their airport, date and time.">
              <Bar>My Airport Taxi NI</Bar>
              <div className="flex flex-1 flex-col p-4">
                <p className="rounded-lg bg-[#e7f6ea] px-3 py-2 font-bold text-[#18700a]">Guest offer from The Sample Hotel</p>
                {[["Pickup", "Belfast International Airport"], ["Drop-off", "The Sample Hotel, Belfast"], ["Date and time", "Choose your date and time"]].map(([a, b]) => (
                  <div key={a} className="mt-2.5 rounded-lg border border-[#cfd8e3] px-3 py-2"><span className="block text-xs text-[#4a5a70]">{a}</span><span className="font-bold text-[#071c38]">{b}</span></div>
                ))}
              </div>
            </GuestStep>
            <GuestStep n={3} title="They see 10% off" text="We check the journey is to or from your property, then take the discount off the fare.">
              <Bar>Your fixed price</Bar>
              <div className="flex flex-1 flex-col p-4 text-[0.9rem]">
                <Row a="Saloon fare" b="£60" />
                <Row a="Guest discount (10%)" b="−£6" />
                <Row a="Total" b="£54" strong />
                <p className="mt-auto rounded-lg bg-[#f4f7fa] px-3 py-2 text-xs">Example figures only. Any airport access charge is shown before the guest pays.</p>
              </div>
            </GuestStep>
            <GuestStep n={4} title="They pay us directly" text="Guests pay securely online and get their confirmation by email. There’s nothing for you to do.">
              <Bar>Booking confirmed</Bar>
              <div className="flex flex-1 flex-col p-4">
                <p className="text-base font-extrabold text-[#071c38]">Your transfer is booked</p>
                <ul className="mt-3 space-y-2.5">
                  {["Fixed price, paid in full", "Flight monitoring on airport pickups", "Free cancellation up to 24 hours before pickup"].map((t) => <li key={t} className="flex gap-2"><Tick /><span className="pt-1">{t}</span></li>)}
                </ul>
              </div>
            </GuestStep>
          </ol>
        </section>

        <section className={SECTION}>
          <h2 className={H2}>How the guest discount works</h2>
          <ul className="mt-6 grid list-disc gap-x-14 gap-y-3 pl-5 marker:text-[#1f9a36] md:grid-cols-2">
            {TERMS.map((t) => <li key={t} className="pl-1 leading-relaxed text-[#33445a]">{t}</li>)}
          </ul>
        </section>

        <section id="apply" className={`${SECTION} scroll-mt-16`}>
          <div className="mx-auto max-w-[820px]">
            <h2 className={H2}>Apply to become a partner</h2>
            <p className={LEAD}>Tell us about your property. Applying doesn’t commit you to anything, and there’s no fee.</p>
            <div className="mt-8"><PartnerApplicationForm /></div>
          </div>
        </section>
      </main>
      <Footer />
    </>
  );
}
