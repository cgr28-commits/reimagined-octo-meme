/**
 * One golf course landing page (owner, 28 Dec 2026). Shared by Royal Portrush, Royal County
 * Down and Lough Erne Resort. The golf enquiry is the only booking method here: there is no
 * instant airport calculator and no link to it. Content rules: src/lib/golf-course-pages.ts.
 */
import Link from "next/link";
import type { CSSProperties, ReactNode } from "react";
import Footer from "@/components/Footer";
import Header from "@/components/Header";
import LandingBreadcrumbs from "@/components/LandingBreadcrumbs";
import GolfEnquiryForm from "@/components/golf/GolfEnquiryForm";
import { SITE } from "@/lib/data";
import { whatsAppChatUrl } from "@/lib/contact-card";
import { withBasePath } from "@/lib/paths";
import { LANDING_PAGE_MAIN_WITH_QUOTE_HERO_CLASS } from "@/lib/landing-page-layout";
import { GOLF_ENQUIRY_ANCHOR } from "@/lib/golf-config";
import { GOLF_POSITIONING_LINE, GOLF_QUOTE_STEPS, GOLF_TRANSFERS_H1, GOLF_TRANSFERS_PATH, GOLF_TRANSPORT_ONLY } from "@/lib/golf-transfers-content";
import {
  GOLF_AIRPORT_PICKUP_WORDING,
  GOLF_BUSINESS_CLASS_WORDING,
  GOLF_CLUBS_WORDING,
  GOLF_COURSE_PAGES,
  GOLF_DISTANCE_NOTE,
  GOLF_FACTS_CHECKED,
  GOLF_GROUPS_WORDING,
  golfCourseFaqs,
  golfHeroInUse,
  golfHeroSrcSet,
  milesToKm,
  roundMiles,
  type GolfCoursePageData,
} from "@/lib/golf-course-pages";
import { getBreadcrumbJsonLd, getFaqPageJsonLd, getServiceAreaJsonLd } from "@/lib/structured-data";

const H2 = "golf-display text-[clamp(30px,7vw,44px)] font-semibold leading-[1.1] text-[#071c38] [overflow-wrap:break-word] [text-wrap:balance]";
const SECTION = "mx-auto w-full max-w-[1200px] px-[clamp(16px,4vw,32px)] pt-14 sm:pt-[72px]";
const CARD = "min-w-0 rounded-[20px] border border-[#dce3ec] bg-white p-6 sm:p-[30px]";
const EYEBROW_DARK = "text-xs font-extrabold uppercase tracking-[0.12em] text-[#18700a]";
const BTN_GREEN =
  "inline-flex min-h-12 items-center justify-center rounded-full bg-[#2fbf4a] px-6 text-center font-extrabold text-[#071c38] [-webkit-text-fill-color:#071c38] hover:bg-[#28a83f] focus-visible:outline focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-[#2fbf4a]";
const BTN_GHOST =
  "golf-hero-ghost inline-flex min-h-12 items-center justify-center rounded-full border-2 !border-[rgba(255,255,255,0.8)] !bg-transparent px-6 text-center font-extrabold !text-white [-webkit-text-fill-color:#ffffff] hover:!border-[#2fbf4a]";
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

export default function GolfCoursePage({ course }: { course: GolfCoursePageData }) {
  const faqs = golfCourseFaqs(course);
  const hero = golfHeroInUse(course);
  const whatsApp = whatsAppChatUrl(`Hi, I'd like a golf transfer quote for ${course.shortName}.`);
  const others = GOLF_COURSE_PAGES.filter((c) => c.slug !== course.slug);
  const breadcrumb = getBreadcrumbJsonLd([
    { name: "Home", path: "/" },
    { name: GOLF_TRANSFERS_H1, path: GOLF_TRANSFERS_PATH },
    { name: course.shortName, path: course.path },
  ]);
  const serviceLd = getServiceAreaJsonLd({
    name: `${SITE.name}: ${course.h1}`,
    description: course.seoDescription,
    path: course.path,
    areaServed: course.areaServed,
    serviceType: "Golf Transfer",
  });
  const faqLd = getFaqPageJsonLd(faqs);

  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(breadcrumb) }} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(serviceLd) }} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(faqLd) }} />
      <Header />
      <main className={`${LANDING_PAGE_MAIN_WITH_QUOTE_HERO_CLASS} golf-transfers`}>
        {/* 1. Hero. A licensed photograph where there is one; otherwise a plain navy placeholder. */}
        <section
          className="golf-hero relative isolate flex min-h-[560px] items-end overflow-hidden !bg-[#071c38] md:min-h-[620px]"
          aria-labelledby="golf-course-title"
          data-hero-photo={hero ? "licensed" : "placeholder"}
        >
          {hero ? (
            <picture>
              <source media="(min-width: 600px)" type="image/webp" srcSet={golfHeroSrcSet(hero.desktop, withBasePath)} sizes="100vw" />
              <img
                src={withBasePath(`${hero.mobile.base}-${hero.mobile.widths[hero.mobile.widths.length - 1]}.webp`)}
                srcSet={golfHeroSrcSet(hero.mobile, withBasePath)}
                sizes="100vw"
                alt=""
                fetchPriority="high"
                decoding="async"
                className="golf-hero-img absolute inset-0 -z-20 h-full w-full object-cover"
                style={{ "--golf-hero-pos-m": hero.mobile.position, "--golf-hero-pos-d": hero.desktop.position } as CSSProperties}
              />
            </picture>
          ) : (
            <div
              className="absolute inset-0 -z-20 bg-[radial-gradient(120%_90%_at_85%_0%,#12406b_0%,#0b2a4f_45%,#071c38_100%)]"
              aria-hidden
            />
          )}
          {/* Photograph: dark behind the words, clear where there are none. Phones: top to bottom. 768px and
              wider: left to right, so the photograph shows on the right of the heading. */}
          <div
            className={`absolute inset-0 -z-10 ${
              hero
                ? "bg-[linear-gradient(180deg,rgba(7,28,56,0.55)_0%,rgba(7,28,56,0.72)_45%,rgba(7,28,56,0.94)_100%)] md:bg-[linear-gradient(90deg,rgba(7,28,56,0.93)_0%,rgba(7,28,56,0.88)_42%,rgba(7,28,56,0.68)_56%,rgba(7,28,56,0.3)_72%,rgba(7,28,56,0.14)_100%)]"
                : "bg-[linear-gradient(180deg,rgba(7,28,56,0)_0%,rgba(7,28,56,0.6)_100%)]"
            }`}
            aria-hidden
          />
          <div className="mx-auto w-full max-w-[1200px] px-[clamp(16px,4vw,32px)] pb-12 pt-36 sm:pb-16 md:pt-44">
            <p className="text-xs font-extrabold uppercase tracking-[0.12em] text-[#2fbf4a] [text-shadow:0_1px_8px_rgba(7,28,56,0.9)]">{GOLF_POSITIONING_LINE}</p>
            <h1
              id="golf-course-title"
              className="golf-display mt-3 max-w-[18ch] text-[clamp(36px,8vw,64px)] font-semibold leading-[1.04] !text-white [-webkit-text-fill-color:#ffffff] [overflow-wrap:break-word] [text-wrap:balance]"
            >
              {course.h1}
            </h1>
            <p className="mt-3 text-base font-bold text-[#e3eaf3]">{course.area}</p>
            <p className="mt-4 max-w-[640px] text-lg leading-relaxed text-[#e3eaf3]">{course.intro}</p>
            <div className="mt-7 flex flex-col gap-3 sm:flex-row sm:items-center">
              <a href={`#${GOLF_ENQUIRY_ANCHOR}`} className={BTN_GREEN}>
                Request My Golf Quote
              </a>
              <a href={whatsApp} target="_blank" rel="noopener noreferrer" className={BTN_GHOST}>
                Chat on WhatsApp
              </a>
            </div>
            <p className="mt-5 max-w-[640px] text-sm leading-relaxed text-[#c9d4e2]">{GOLF_TRANSPORT_ONLY}</p>
          </div>
        </section>

        <div className="bg-[#f3f6fa] pb-16 text-[#071c38]">
          <div className="mx-auto w-full max-w-[1200px] px-[clamp(16px,4vw,32px)] pt-3">
            {hero ? (
              <p className="text-right text-[11px] text-[#4a5568]">
                <span className="sr-only">Hero photograph: {hero.alt}. </span>
                <a
                  href={hero.credit.sourceUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="!text-[#4a5568] underline-offset-2 hover:underline [-webkit-text-fill-color:#4a5568]"
                >
                  {hero.credit.text}
                </a>
              </p>
            ) : null}
            <div className="[&_*]:!text-[#3d4a5c]">
              <LandingBreadcrumbs
                items={[{ name: "Home", href: "/" }, { name: "Golf Transfers", href: GOLF_TRANSFERS_PATH }, { name: course.shortName }]}
              />
            </div>
          </div>

          {/* 2. Approximate road distances, both directions. Never driving times. */}
          <section className={SECTION} aria-labelledby="golf-course-distances">
            <h2 id="golf-course-distances" className={H2}>
              Road distances to {course.shortName}
            </h2>
            <p className="mt-4 max-w-[720px] text-lg leading-relaxed text-[#3d4a5c]">
              Approximate road distances between {course.shortName} and the three airports we collect from, in each direction.
            </p>
            <ul className="mt-7 grid gap-5 md:grid-cols-3">
              {course.distances.map((d) => (
                <li key={d.airportPath} className={`${CARD} flex flex-col gap-4`}>
                  <h3 className="text-[19px] font-extrabold leading-tight">{d.airport}</h3>
                  <dl className="grid gap-3">
                    <div className="rounded-xl bg-[#f3f6fa] px-4 py-3">
                      <dt className="text-sm font-semibold text-[#3d4a5c]">Airport to {course.shortName}</dt>
                      <dd className="mt-1 text-lg font-extrabold">
                        About {roundMiles(d.toCourse)} miles <span className="text-sm font-semibold text-[#3d4a5c]">({milesToKm(roundMiles(d.toCourse))} km)</span>
                      </dd>
                    </div>
                    <div className="rounded-xl bg-[#f3f6fa] px-4 py-3">
                      <dt className="text-sm font-semibold text-[#3d4a5c]">{course.shortName} to airport</dt>
                      <dd className="mt-1 text-lg font-extrabold">
                        About {roundMiles(d.toAirport)} miles <span className="text-sm font-semibold text-[#3d4a5c]">({milesToKm(roundMiles(d.toAirport))} km)</span>
                      </dd>
                    </div>
                  </dl>
                </li>
              ))}
            </ul>
            <p className="mt-4 text-sm text-[#4a5568]">{GOLF_DISTANCE_NOTE}</p>
          </section>

          {/* 3. How a golf quote works */}
          <section className={SECTION} aria-labelledby="golf-course-how">
            <h2 id="golf-course-how" className={H2}>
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

          {/* 4. Golf enquiry, with this course already chosen. */}
          <section id={GOLF_ENQUIRY_ANCHOR} className={`${SECTION} scroll-mt-24`} aria-label={`Golf enquiry for ${course.shortName}`}>
            <GolfEnquiryForm presetCourseId={course.courseId} />
          </section>

          {/* 5. Golf clubs, groups, Business Class, airport pickups */}
          <section className={`${SECTION} grid gap-6 md:grid-cols-2`} aria-label="Planning your golf transportation">
            <div className={`${CARD} flex flex-col items-start gap-3`}>
              <h2 className={`${H2} !text-[clamp(28px,5vw,36px)]`}>Golf clubs and luggage</h2>
              <p className="text-[#3d4a5c]">{GOLF_CLUBS_WORDING}</p>
              <a href={`#${GOLF_ENQUIRY_ANCHOR}`} className={`${BTN_GREEN} mt-1`}>
                Send a golf enquiry
              </a>
            </div>
            <div className={`${CARD} flex flex-col gap-3`}>
              <h2 className={`${H2} !text-[clamp(28px,5vw,36px)]`}>Good to know</h2>
              <ul className="space-y-3">
                <Tick>A private driver, booked in advance for your party.</Tick>
                <Tick>{GOLF_AIRPORT_PICKUP_WORDING}</Tick>
                <Tick>{GOLF_GROUPS_WORDING}</Tick>
                <Tick>{GOLF_BUSINESS_CLASS_WORDING}</Tick>
                <Tick>{GOLF_TRANSPORT_ONLY}</Tick>
              </ul>
            </div>
          </section>

          {/* 6. About the course: only facts checked on the course's own website. */}
          <section className={SECTION} aria-labelledby="golf-course-about">
            <h2 id="golf-course-about" className={H2}>
              About {course.name}
            </h2>
            <div className="mt-7 grid gap-6 md:grid-cols-[1.4fr_1fr] md:items-start">
              <div className={CARD}>
                <p className={EYEBROW_DARK}>Checked on the course website</p>
                <ul className="mt-4 space-y-3">
                  {course.facts.map((f) => (
                    <Tick key={f}>{f}</Tick>
                  ))}
                </ul>
                <p className="mt-5 text-sm text-[#4a5568]">{GOLF_FACTS_CHECKED}</p>
                <a href={course.official.href} target="_blank" rel="noopener noreferrer" className={`${LINK} mt-2 text-[15px]`}>
                  {course.official.label}
                </a>
              </div>
              <div className={CARD}>
                <p className="text-xs font-extrabold uppercase tracking-[0.12em] text-[#4a5568]">Unverified</p>
                <p className="mt-3 text-sm leading-relaxed text-[#3d4a5c]">We have not been able to confirm the following, so we do not state it:</p>
                <ul className="mt-3 list-disc space-y-2 pl-5 text-[15px] leading-relaxed text-[#3d4a5c]">
                  {course.unverified.map((u) => (
                    <li key={u}>{u}</li>
                  ))}
                </ul>
              </div>
            </div>
          </section>

          {/* 7. Questions */}
          <section className={`${SECTION} !max-w-[900px]`} aria-labelledby="golf-course-faq">
            <h2 id="golf-course-faq" className={H2}>
              {course.shortName} transfer questions
            </h2>
            <div className="mt-6 divide-y divide-[#dce3ec] rounded-[20px] border border-[#dce3ec] bg-white">
              {faqs.map((f) => (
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

          {/* 8. Final call to action and links back to Golf Transfers */}
          <section className={SECTION} aria-labelledby="golf-course-cta">
            <div className="flex flex-col items-start gap-4 rounded-[24px] bg-[#071c38] p-6 text-white sm:p-10">
              <h2 id="golf-course-cta" className={`${H2} !text-white [-webkit-text-fill-color:#ffffff]`}>
                Playing {course.shortName}?
              </h2>
              <p className="max-w-[640px] text-[#e3eaf3]">Send your dates, party and luggage, and we will reply with a personalised quotation.</p>
              <div className="flex w-full flex-col gap-3 sm:w-auto sm:flex-row">
                <a href={`#${GOLF_ENQUIRY_ANCHOR}`} className={BTN_GREEN}>
                  Request My Golf Quote
                </a>
                <a href={whatsApp} target="_blank" rel="noopener noreferrer" className={BTN_GHOST}>
                  Chat on WhatsApp
                </a>
              </div>
            </div>
            <nav aria-labelledby="golf-course-useful" className="mt-12">
              <h2 id="golf-course-useful" className="text-[13px] font-extrabold uppercase tracking-[0.12em] text-[#4a5568]">
                More golf transfers
              </h2>
              <ul className="mt-4 flex flex-wrap gap-x-6 gap-y-3">
                <li>
                  <Link href={GOLF_TRANSFERS_PATH} className={LINK}>
                    All golf transfers in Northern Ireland
                  </Link>
                </li>
                {others.map((o) => (
                  <li key={o.slug}>
                    <Link href={o.path} className={LINK}>
                      {o.shortName} transfers
                    </Link>
                  </li>
                ))}
                <li>
                  <Link href={course.townLink.path} className={LINK}>
                    {course.townLink.label}
                  </Link>
                </li>
                <li>
                  <Link href="/contact/" className={LINK}>
                    Contact
                  </Link>
                </li>
              </ul>
            </nav>
          </section>
        </div>
      </main>
      <Footer />
    </>
  );
}
