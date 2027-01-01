import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import "./golf.css";
import Footer from "@/components/Footer";
import Header from "@/components/Header";
import LandingBreadcrumbs from "@/components/LandingBreadcrumbs";
import GoogleReviewsBadge from "@/components/GoogleReviewsBadge";
import GolfEnquiryForm from "@/components/golf/GolfEnquiryForm";
import { SITE } from "@/lib/data";
import { whatsAppChatUrl } from "@/lib/contact-card";
import { withBasePath } from "@/lib/paths";
import { LANDING_PAGE_MAIN_WITH_QUOTE_HERO_CLASS } from "@/lib/landing-page-layout";
import { GOLF_ENQUIRY_ANCHOR } from "@/lib/golf-config";
import {
  GOLF_AIRPORT_CARDS,
  GOLF_AIRPORT_POINTS,
  GOLF_COUNT_ON,
  GOLF_FAQS,
  GOLF_FEATURED_COURSES,
  GOLF_HERO_ALT,
  GOLF_HERO_CREDIT,
  GOLF_HERO_INTRO,
  GOLF_MORE_COURSES,
  GOLF_POSITIONING_LINE,
  GOLF_QUOTE_EXPLAINER,
  GOLF_QUOTE_STEPS,
  GOLF_TRANSFERS_H1,
  GOLF_TRANSFERS_PATH,
  GOLF_TRANSFERS_SEO_DESCRIPTION,
  GOLF_TRANSFERS_SEO_TITLE,
  GOLF_TRANSPORT_ONLY,
  GOLF_TRAVEL_CHECKED,
  GOLF_TRAVEL_INFO,
  GOLF_USEFUL_PAGES,
} from "@/lib/golf-transfers-content";
import { getBreadcrumbJsonLd, getFaqPageJsonLd, getServiceAreaJsonLd } from "@/lib/structured-data";

export const metadata: Metadata = {
  title: { absolute: GOLF_TRANSFERS_SEO_TITLE },
  description: GOLF_TRANSFERS_SEO_DESCRIPTION,
  alternates: { canonical: GOLF_TRANSFERS_PATH },
  openGraph: {
    title: GOLF_TRANSFERS_SEO_TITLE,
    description: GOLF_TRANSFERS_SEO_DESCRIPTION,
    url: GOLF_TRANSFERS_PATH,
    images: [{ url: "/og-image-square.png?v=20261113b", alt: SITE.name }],
  },
};

const H2 = "golf-display text-[clamp(30px,7vw,44px)] font-semibold leading-[1.1] text-[#071c38] [overflow-wrap:break-word] [text-wrap:balance]";
const SECTION = "mx-auto w-full max-w-[1200px] px-[clamp(16px,4vw,32px)] pt-14 sm:pt-[72px]";
const CARD = "min-w-0 rounded-[20px] border border-[#dce3ec] bg-white p-6 sm:p-[30px]";
const EYEBROW_DARK = "text-xs font-extrabold uppercase tracking-[0.12em] text-[#18700a]";
const BTN_GREEN =
  "inline-flex min-h-12 items-center justify-center rounded-full bg-[#2fbf4a] px-6 text-center font-extrabold text-[#071c38] [-webkit-text-fill-color:#071c38] hover:bg-[#28a83f] focus-visible:outline focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-[#2fbf4a]";
const LINK = "inline-flex min-h-11 items-center font-bold text-[#071c38] underline decoration-[#2fbf4a] decoration-2 underline-offset-4 hover:text-[#18700a]";

function Tick({ children }: { children: ReactNode }) {
  return (
    <li className="flex items-start gap-3 text-base leading-snug text-[#1a2a3d]">
      <svg viewBox="0 0 20 20" className="mt-0.5 h-5 w-5 shrink-0" fill="none" aria-hidden>
        <circle cx="10" cy="10" r="9" fill="#2fbf4a" />
        <path d="M5.8 10.2 8.6 13l5.6-5.8" stroke="#071c38" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <span>{children}</span>
    </li>
  );
}

export default function GolfTransfersPage() {
  const breadcrumb = getBreadcrumbJsonLd([
    { name: "Home", path: "/" },
    { name: GOLF_TRANSFERS_H1, path: GOLF_TRANSFERS_PATH },
  ]);
  const serviceLd = getServiceAreaJsonLd({
    name: `${SITE.name} — ${GOLF_TRANSFERS_H1}`,
    description: GOLF_TRANSFERS_SEO_DESCRIPTION,
    path: GOLF_TRANSFERS_PATH,
    areaServed: ["Northern Ireland", "Portrush", "Newcastle, County Down", "Belfast", "Dublin"],
    serviceType: "Golf Transfer",
  });
  const faqLd = getFaqPageJsonLd(GOLF_FAQS);

  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(breadcrumb) }} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(serviceLd) }} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(faqLd) }} />
      <Header />
      <main className={`${LANDING_PAGE_MAIN_WITH_QUOTE_HERO_CLASS} golf-transfers`}>
        {/* 1. Hero (owner, 7 Dec 2026): the golf enquiry is the booking method — no embedded airport
            calculator. Primary button scrolls to the enquiry form; WhatsApp secondary; a discreet link to the
            standard airport quote for transfers without golf equipment. */}
        <section className="golf-hero relative isolate flex min-h-[640px] items-end overflow-hidden !bg-[#071c38] md:min-h-[680px]" aria-labelledby="golf-hero-title">
          <img
            src={withBasePath("/images/hero/optimized/royal-portrush-1280.webp")}
            srcSet={`${withBasePath("/images/hero/optimized/royal-portrush-960.webp")} 960w, ${withBasePath("/images/hero/optimized/royal-portrush-1280.webp")} 1280w, ${withBasePath("/images/hero/optimized/royal-portrush-1920.webp")} 1920w`}
            sizes="100vw"
            alt=""
            fetchPriority="high"
            decoding="async"
            className="absolute inset-0 -z-20 h-full w-full object-cover object-[50%_60%]"
          />
          <div className="absolute inset-0 -z-10 bg-[linear-gradient(180deg,rgba(7,28,56,0.55)_0%,rgba(7,28,56,0.72)_45%,rgba(7,28,56,0.94)_100%)]" aria-hidden />
          <div className="mx-auto w-full max-w-[1200px] px-[clamp(16px,4vw,32px)] pb-12 pt-40 sm:pb-16 md:pt-48">
            <p className="text-xs font-extrabold uppercase tracking-[0.12em] text-[#2fbf4a]">{GOLF_POSITIONING_LINE}</p>
            <h1 id="golf-hero-title" className="golf-display mt-3 max-w-[16ch] text-[clamp(40px,8vw,68px)] font-semibold leading-[1.02] !text-white [-webkit-text-fill-color:#ffffff] [text-wrap:balance]">
              {GOLF_TRANSFERS_H1}
            </h1>
            <p className="mt-5 max-w-[620px] text-lg leading-relaxed text-[#e3eaf3]">{GOLF_HERO_INTRO}</p>
            <p className="mt-3 max-w-[620px] text-base leading-relaxed text-[#c9d4e2]">{GOLF_QUOTE_EXPLAINER}</p>
            <div className="mt-7 flex flex-col gap-3 sm:flex-row sm:items-center">
              <a href={`#${GOLF_ENQUIRY_ANCHOR}`} className={BTN_GREEN}>
                Request My Golf Quote
              </a>
              <a
                href={whatsAppChatUrl("Hi, I'd like a golf transfer quote.")}
                target="_blank"
                rel="noopener noreferrer"
                className="golf-hero-ghost inline-flex min-h-12 items-center justify-center rounded-full border-2 !border-white/80 !bg-transparent px-6 text-center font-extrabold !text-white [-webkit-text-fill-color:#ffffff] hover:!border-[#2fbf4a]"
              >
                Chat on WhatsApp
              </a>
            </div>
            <p className="mt-5 text-sm text-[#c9d4e2]">
              Just an airport transfer, without golf bags?{" "}
              <Link href="/#quote" className="font-bold !text-white underline decoration-[#2fbf4a] decoration-2 underline-offset-4 [-webkit-text-fill-color:#ffffff]">
                Get an instant airport price
              </Link>
            </p>
            <div className="mt-6 hidden md:block">
              <GoogleReviewsBadge />
            </div>
          </div>
        </section>

        <div className="bg-[#f3f6fa] pb-16 text-[#071c38]">
          <div className="mx-auto w-full max-w-[1200px] px-[clamp(16px,4vw,32px)] pt-3">
            <p className="text-right text-[11px] text-[#4a5568]">
              <span className="sr-only">Hero photograph: {GOLF_HERO_ALT}. </span>
              <a href={GOLF_HERO_CREDIT.sourceUrl} target="_blank" rel="noopener noreferrer" className="!text-[#4a5568] underline-offset-2 hover:underline [-webkit-text-fill-color:#4a5568]">
                {GOLF_HERO_CREDIT.text}
              </a>
            </p>
            <div className="[&_*]:!text-[#3d4a5c]">
              <LandingBreadcrumbs items={[{ name: "Home", href: "/" }, { name: "Golf Transfers" }]} />
            </div>
          </div>

          {/* 2. How a golf quote works (replaces "Two ways to book": one booking method on this page). */}
          <section className={SECTION} aria-labelledby="golf-how">
            <h2 id="golf-how" className={H2}>
              How your golf quote works
            </h2>
            <ol className="mt-7 grid gap-5 md:grid-cols-3">
              {GOLF_QUOTE_STEPS.map((step, i) => (
                <li key={step.title} className={`${CARD} flex flex-col gap-2`}>
                  <span className="inline-flex h-9 w-9 items-center justify-center rounded-full bg-[#2fbf4a] font-extrabold text-[#071c38]" aria-hidden>
                    {i + 1}
                  </span>
                  <h3 className="text-[19px] font-extrabold leading-tight">{step.title}</h3>
                  <p className="text-[#3d4a5c]">{step.body}</p>
                </li>
              ))}
            </ol>
          </section>

          {/* 3. Golf enquiry */}
          <section id={GOLF_ENQUIRY_ANCHOR} className={`${SECTION} scroll-mt-24`} aria-label="Golf enquiry">
            <GolfEnquiryForm />
          </section>

          {/* 4. Travelling with golf bags */}
          <section className={SECTION} aria-labelledby="golf-bags">
            <div className="grid gap-8 md:grid-cols-[1.1fr_1fr] md:items-start">
              <div className="min-w-0">
                <h2 id="golf-bags" className={H2}>
                  Travelling with golf bags
                </h2>
                <ul className="mt-5 space-y-3">
                  <Tick>Golf travel bags take more room than suitcases.</Tick>
                  <Tick>Tell us how many golf bags and suitcases your party has when you enquire.</Tick>
                  <Tick>What can be carried depends on your party, your luggage and the vehicle available on your dates, so we check before we quote.</Tick>
                </ul>
                <a href={`#${GOLF_ENQUIRY_ANCHOR}`} className={`${BTN_GREEN} mt-6`}>
                  Send a golf enquiry
                </a>
              </div>
              <div className={CARD}>
                <p className={EYEBROW_DARK}>What the enquiry asks</p>
                <ul className="mt-4 grid grid-cols-2 gap-3 text-base font-bold">
                  {["Golfers", "Other passengers", "Golf travel bags", "Suitcases"].map((x) => (
                    <li key={x} className="rounded-xl bg-[#f3f6fa] px-4 py-3">
                      {x}
                    </li>
                  ))}
                </ul>
                <p className="mt-4 text-sm leading-relaxed text-[#3d4a5c]">
                  We check what is available for your party and dates, and your quote sets out what we can provide.
                </p>
              </div>
            </div>
          </section>

          {/* 5. Golf airport transfers */}
          <section className={SECTION} aria-labelledby="golf-airports">
            <h2 id="golf-airports" className={H2}>
              Golf airport transfers
            </h2>
            <p className="mt-4 max-w-[720px] text-lg leading-relaxed text-[#3d4a5c]">
              Private golf transfers from Belfast International, Belfast City and Dublin Airport to your accommodation or the course in Northern Ireland.
            </p>
            <ul className="mt-5 grid gap-x-8 gap-y-3 md:grid-cols-2">
              {GOLF_AIRPORT_POINTS.map((p) => (
                <Tick key={p}>{p}</Tick>
              ))}
            </ul>
            <div className="mt-7 grid gap-5 md:grid-cols-3">
              {GOLF_AIRPORT_CARDS.map((a) => (
                <div key={a.path} className={`${CARD} flex flex-col gap-2`}>
                  <h3 className="text-[19px] font-extrabold">{a.name}</h3>
                  <Link href={a.path} className={LINK}>
                    {a.linkLabel}
                  </Link>
                </div>
              ))}
            </div>
            <p className="mt-6 text-[#3d4a5c]">
              Travelling without golf bags?{" "}
              <Link href="/#quote" className={LINK}>
                Get an instant airport price
              </Link>
            </p>
          </section>

          {/* 6. Royal Portrush and Royal County Down */}
          <section className={`${SECTION} grid gap-6 md:grid-cols-2`} aria-label="Featured golf courses">
            {GOLF_FEATURED_COURSES.map((c) => (
              <div key={c.name} className={`${CARD} flex flex-col gap-3`}>
                <h2 className={`${H2} !text-[clamp(28px,5vw,36px)]`}>{c.heading}</h2>
                <p className="font-bold text-[#18700a]">{c.area}</p>
                <p className="text-[#3d4a5c]">{c.note}</p>
                <p className="text-[#3d4a5c]">Tell us where you are staying and your tee-off time, and we will quote for the journeys you need.</p>
                <div className="mt-1 flex flex-wrap items-center gap-x-6 gap-y-3">
                  <a href={`#${GOLF_ENQUIRY_ANCHOR}`} className={BTN_GREEN}>
                    Request My Golf Quote
                  </a>
                  <Link href={c.coursePage.path} className={LINK}>
                    {c.coursePage.label}
                  </Link>
                  <Link href={c.townLink.path} className={LINK}>
                    {c.townLink.label}
                  </Link>
                </div>
              </div>
            ))}
          </section>

          {/* 7. More courses */}
          <section className={SECTION} aria-labelledby="golf-more-courses">
            <h2 id="golf-more-courses" className={H2}>
              More courses in Northern Ireland
            </h2>
            <ul className="mt-6 grid grid-cols-[repeat(auto-fill,minmax(min(100%,150px),1fr))] sm:grid-cols-[repeat(auto-fill,minmax(230px,1fr))] gap-4">
              {GOLF_MORE_COURSES.map((c) => (
                <li key={c.name} className={`${CARD} !p-5`}>
                  <p className="font-extrabold">
                    {"coursePage" in c ? (
                      <Link href={c.coursePage} className={LINK}>
                        {c.name}
                      </Link>
                    ) : (
                      c.name
                    )}
                  </p>
                  <p className="mt-1 text-sm font-semibold text-[#18700a]">{c.town}</p>
                </li>
              ))}
            </ul>
            <p className="mt-5 text-[#3d4a5c]">Playing somewhere else in Northern Ireland? Tell us in your enquiry.</p>
          </section>

          {/* 8. Hotel to course, and a whole golf trip */}
          <section className={`${SECTION} grid gap-6 md:grid-cols-2`} aria-label="Golf itineraries">
            <div className={`${CARD} flex flex-col items-start gap-3`}>
              <h2 className={`${H2} !text-[clamp(28px,5vw,36px)]`}>Hotel to course</h2>
              <p className="text-[#3d4a5c]">
                Journeys between your accommodation and the course can be part of your golf itinerary. Tell us where you are staying and your
                tee-off time, and we will include them in your personalised quote.
              </p>
              <a href={`#${GOLF_ENQUIRY_ANCHOR}`} className={`${BTN_GREEN} mt-1`}>
                Request My Golf Quote
              </a>
            </div>
            <div className={`${CARD} flex flex-col items-start gap-3`}>
              <h2 className={`${H2} !text-[clamp(28px,5vw,36px)]`}>A whole golf trip</h2>
              <p className="text-[#3d4a5c]">
                For a trip over several days, send the whole plan: arrival, hotels, courses and departure. We reply with one personalised quote
                for the journeys we can provide, subject to availability.
              </p>
              <p className="text-sm text-[#3d4a5c]">{GOLF_TRANSPORT_ONLY}</p>
              <a href={`#${GOLF_ENQUIRY_ANCHOR}`} className={`${BTN_GREEN} mt-1`}>
                Request My Golf Quote
              </a>
            </div>
            <div className="flex min-w-0 flex-col items-start gap-3 rounded-[20px] bg-[#071c38] p-6 text-white sm:p-[30px] md:col-span-2">
              <p className="text-xs font-extrabold uppercase tracking-[0.12em] text-[#2fbf4a]">Business Class</p>
              <p className="max-w-[720px] text-[#e3eaf3]">
                A Business Class executive car can be requested for your golf transportation, subject to availability. Tell us in your enquiry.
              </p>
              <Link href="/business-class/" className="inline-flex min-h-11 items-center font-bold text-white underline decoration-[#2fbf4a] decoration-2 underline-offset-4">
                About Business Class
              </Link>
            </div>
          </section>

          {/* 9. Flying in from the United States or Canada */}
          <section className={SECTION} aria-labelledby="golf-travel">
            <h2 id="golf-travel" className={H2}>
              Flying in from the United States or Canada
            </h2>
            <p className="mt-4 max-w-[720px] text-lg leading-relaxed text-[#3d4a5c]">
              A few things worth knowing before you travel. Rules can change, so please check the official links before you fly.
            </p>
            <div className="mt-7 grid gap-5 md:grid-cols-2 lg:grid-cols-3">
              {GOLF_TRAVEL_INFO.map((t) => (
                <div key={t.title} className={`${CARD} flex flex-col gap-2`}>
                  <h3 className="text-lg font-extrabold">{t.title}</h3>
                  <p className="text-[15px] leading-relaxed text-[#3d4a5c]">{t.text}</p>
                  {"link" in t && t.link ? (
                    <a href={t.link.href} target="_blank" rel="noopener noreferrer" className={`${LINK} mt-1 text-[15px]`}>
                      {t.link.label}
                    </a>
                  ) : null}
                </div>
              ))}
            </div>
            <p className="mt-5 text-[#3d4a5c]">
              Planning from home? Send a golf enquiry or message us on WhatsApp @belfasttaxi, and we will reply by email.
            </p>
            <p className="mt-2 text-xs text-[#4a5568]">{GOLF_TRAVEL_CHECKED}</p>
          </section>

          {/* 10. Reviews and what you can count on */}
          <section className={`${SECTION} grid gap-6 md:grid-cols-2`} aria-label="Reviews and service">
            <div className={`${CARD} flex flex-col items-start gap-3`}>
              <h2 className={`${H2} !text-[clamp(28px,5vw,36px)]`}>What customers say</h2>
              <GoogleReviewsBadge variant="confidence" />
            </div>
            <div className={`${CARD} flex flex-col gap-3`}>
              <h2 className={`${H2} !text-[clamp(28px,5vw,36px)]`}>What you can count on</h2>
              <ul className="space-y-3">
                {GOLF_COUNT_ON.map((p) => (
                  <Tick key={p}>{p}</Tick>
                ))}
              </ul>
            </div>
          </section>

          {/* 11. Questions */}
          <section className={`${SECTION} !max-w-[900px]`} aria-labelledby="golf-faq">
            <h2 id="golf-faq" className={H2}>
              Golf transfer questions
            </h2>
            <div className="mt-6 divide-y divide-[#dce3ec] rounded-[20px] border border-[#dce3ec] bg-white">
              {GOLF_FAQS.map((f) => (
                <details key={f.question} className="group px-5 py-1 sm:px-6">
                  <summary className="flex min-h-14 cursor-pointer list-none items-center justify-between gap-4 py-3 text-base font-bold [&::-webkit-details-marker]:hidden">
                    <span>{f.question}</span>
                    <span aria-hidden className="text-xl text-[#18700a] transition-transform group-open:rotate-45">
                      +
                    </span>
                  </summary>
                  <p className="pb-4 text-[15px] leading-relaxed text-[#3d4a5c]">{f.answer}</p>
                </details>
              ))}
            </div>
          </section>

          {/* 12. Final call to action and useful pages */}
          <section className={SECTION} aria-labelledby="golf-cta">
            <div className="flex flex-col items-start gap-4 rounded-[24px] bg-[#071c38] p-6 text-white sm:p-10">
              <h2 id="golf-cta" className={`${H2} !text-white [-webkit-text-fill-color:#ffffff]`}>
                Ready to plan your golf trip?
              </h2>
              <div className="flex flex-wrap gap-3">
                <a href={`#${GOLF_ENQUIRY_ANCHOR}`} className={BTN_GREEN}>
                  Request My Golf Quote
                </a>
                <a
                  href={whatsAppChatUrl("Hi, I'd like a golf transfer quote.")}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="golf-hero-ghost inline-flex min-h-12 items-center justify-center rounded-full border-2 !border-[rgba(255,255,255,0.8)] !bg-transparent px-6 text-center font-extrabold !text-white [-webkit-text-fill-color:#ffffff] hover:!border-[#2fbf4a]"
                >
                  Chat on WhatsApp
                </a>
              </div>
            </div>
            <nav aria-labelledby="golf-useful" className="mt-12">
              <h2 id="golf-useful" className="text-[13px] font-extrabold uppercase tracking-[0.12em] text-[#4a5568]">
                Useful pages
              </h2>
              <ul className="mt-4 flex flex-wrap gap-x-6 gap-y-3">
                {GOLF_USEFUL_PAGES.map((p) => (
                  <li key={p.path}>
                    <Link href={p.path} className={LINK}>
                      {p.label}
                    </Link>
                  </li>
                ))}
              </ul>
            </nav>
          </section>
        </div>
      </main>
      <Footer />
    </>
  );
}
