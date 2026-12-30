import { TOURS as PRIVATE_TOURS, guidePrice, tourPhoto } from "@/lib/private-tours";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import Footer from "@/components/Footer";
import Header from "@/components/Header";
import TourBookingForm from "@/components/TourBookingForm";
import ToursMessage from "@/components/private-tours/ToursMessage";
import { SERVICE_FLAGS, SITE } from "@/lib/data";
import { TOUR_BENEFITS } from "@/lib/tours";
import "./tours-hub.css";
import { getBreadcrumbJsonLd, getFaqPageJsonLd, getTourItemListJsonLd } from "@/lib/structured-data";

const TITLE = "Private Tours from Belfast | Giant's Causeway from £395";
const DESCRIPTION =
  "Private day tours from Belfast with your own driver: Giant's Causeway, Game of Thrones, Antrim Coast and Belfast city. From £195 per car, up to 4 people.";

const INCLUDED = [
  "Private tours for up to 4 passengers",
  "Belfast hotel collection, Dublin by request",
  "Flexible itineraries",
  "Return transport included",
  "Exclusive vehicle for your group",
] as const;

type HubTour = { id: string; slug: string; name: string; kicker: string; tagline: string; photo: string; cruise: boolean };
/** "FULL DAY · CAUSEWAY COAST" -> "Full day". Cruise days are planned around the ship instead. */
const durationOf = (t: HubTour) => {
  if (t.cruise) return "Port day";
  const d = t.kicker.split("·")[0].trim().toLowerCase();
  return d.charAt(0).toUpperCase() + d.slice(1);
};

const HUB_FAQS = [
  {
    question: "How much is a private day tour from Belfast?",
    answer:
      "A half day (around 4 hours) is from £195 and a full day (around 8 hours) is from £395. That's the price per car, not per person, for up to 4 passengers. Attraction entry tickets are extra.",
  },
  {
    question: "Where do you pick up from?",
    answer:
      "We collect you from your Belfast hotel, B&B, home or Belfast Cruise Terminal and bring you back at the end of the day. Picking up outside Belfast? We'll confirm the price when you enquire.",
  },
  {
    question: "Can we choose our own stops?",
    answer:
      "Yes. Every tour is private, so you decide where to stop and for how long. You can combine the Giant's Causeway with Game of Thrones locations or the Antrim Coast on the same day.",
  },
  {
    question: "Are the tours suitable for cruise passengers?",
    answer:
      "Yes. Tell us your ship and all-aboard time and we'll plan the day so you're back at Belfast Cruise Terminal in good time.",
  },
] as const;

export const metadata: Metadata = {
  title: { absolute: TITLE },
  description: DESCRIPTION,
  openGraph: {
    title: TITLE,
    description: DESCRIPTION,
    type: "website",
    locale: "en_GB",
    siteName: SITE.name,
    url: "/tours/",
    images: [
      {
        url: "/images/tours/giants-causeway.jpg",
        width: 1400,
        height: 788,
        alt: "Hexagonal basalt columns at Giant's Causeway on the Causeway Coast at sunset",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: TITLE,
    description: DESCRIPTION,
    images: ["/images/tours/giants-causeway.jpg"],
  },
  alternates: {
    canonical: "/tours/",
  },
  keywords: [
    "private tours from Belfast",
    "private Giant's Causeway tour from Belfast",
    "Northern Ireland private day trips",
    "Giant's Causeway chauffeur trip",
    "Belfast private hire day trip",
    "Game of Thrones locations transport NI",
    "Causeway Coast private hire",
  ],
};

export default function ToursPage() {
  // Soft-hidden via SERVICE_FLAGS.dayTrips — code retained for restore
  if (!SERVICE_FLAGS.dayTrips) {
    notFound();
  }

  const structuredData = getTourItemListJsonLd();
  const breadcrumbLd = getBreadcrumbJsonLd([
    { name: "Home", path: "/" },
    { name: "Day Trips", path: "/tours/" },
  ]);
  const faqLd = getFaqPageJsonLd(HUB_FAQS);

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(structuredData) }}
      />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(breadcrumbLd) }} />
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(faqLd) }} />
      <Header />
      <main className="th" id="tours-main">
        <section className="th-hero bg-navy">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img className="absolute" src={tourPhoto("giants-causeway")} alt="" fetchPriority="high" />
          <div className="th-wrap">
            <Link href="/" className="th-back">
              <span aria-hidden="true">←</span> Back to home
            </Link>
            <p className="th-eyebrow">Private Tours</p>
            <h1 id="th-title">Private Northern Ireland Tours from Dublin &amp; Belfast</h1>
            <p className="th-lead">
              Discover Northern Ireland at your own pace with a private driver and a personalised itinerary.
            </p>
            <div className="th-actions">
              <a href="#tours" className="th-btn th-btn-main">Choose your tour</a>
              <Link href="/private-tours/plan/" className="th-btn th-btn-alt">Build your own tour</Link>
            </div>
            <ul className="th-facts">
              <li><b>From £195</b> half day</li>
              <li><b>From £395</b> full day</li>
              <li><b>Per car</b> up to 4 people</li>
            </ul>
          </div>
        </section>

        <section id="tours" className="th-tours"><div className="th-wrap th-section">
          <h2>Choose your tour</h2>
          <p className="th-sub">Prices are for the private car, not per person. Change any stop to suit you.</p>
          <div className="th-grid">
            {(PRIVATE_TOURS as readonly HubTour[]).map((tour) => {
              const priced = guidePrice(tour.id).label.startsWith("from");
              return (
                <Link key={tour.id} href={`/private-tours/${tour.slug}/`} className="th-card">
                  <span className="th-photo">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={tourPhoto(tour.photo)} alt="" loading="lazy" />
                    <span className="th-tag">{durationOf(tour)}</span>
                  </span>
                  <span className="th-body">
                    <h3>{tour.name}</h3>
                    <span className="th-text">{tour.tagline}</span>
                    <span className="th-foot">
                      <span className={priced ? "th-price" : "th-price th-price-text"}>
                        {guidePrice(tour.id).label}
                        {priced ? <small>per car, up to 4 people</small> : null}
                      </span>
                      <span className="th-view">View tour <span aria-hidden="true">→</span></span>
                    </span>
                  </span>
                </Link>
              );
            })}
          </div>
        </div></section>

        <section className="th-band">
          <div className="th-wrap th-section th-own">
            <div>
              <h2>Build your own tour</h2>
              <p>
                Pick the places you want to see, choose where you start and finish, and send it to us for a personal
                quote. Nothing is charged when you ask.
              </p>
              <Link href="/private-tours/plan/" className="th-btn th-btn-dark">Get Your Private Tour Quote</Link>
              <p className="th-dublin">
                <b>Staying in Dublin?</b> We collect there by request only. <a href="#message">Send us a message</a> with your
                hotel and date, and we&rsquo;ll tell you whether we can collect you and the price before you book.
              </p>
            </div>
            <dl>
              <div><dt>From your hotel or home</dt><dd>Picked up at the door in Belfast and brought back at the end of the day.</dd></div>
              <div><dt>Straight from your flight</dt><dd>Land at Belfast International or Belfast City, take your tour and finish at your hotel, or finish at the airport for your flight home.</dd></div>
              <div><dt>From your cruise ship</dt><dd>Planned around your all-aboard time, starting and finishing at Belfast Harbour.</dd></div>
            </dl>
          </div>
        </section>

        <section><div className="th-wrap th-section">
          <p className="th-eyebrow th-eyebrow-dark">Why book with us</p>
          <h2>Day Trips, Your Way</h2>
          <p className="th-intro">
            Whether you&rsquo;re staying in Dublin or Belfast, arriving on a cruise ship or visiting Northern Ireland on holiday, enjoy comfortable, door-to-door travel without the crowds or restrictions of a coach tour.
          </p>
          <ul className="th-included">
            {INCLUDED.map((item) => <li key={item}>{item}</li>)}
          </ul>
          <div className="th-benefits">
            {TOUR_BENEFITS.map((benefit) => (
              <article key={benefit.title}>
                <h3>{benefit.title}</h3>
                <p>{benefit.description}</p>
              </article>
            ))}
          </div>
        </div></section>

        <section><div className="th-wrap th-section th-narrow">
          <h2>Private day tours from Belfast — questions</h2>
          <dl className="th-faq">
            {HUB_FAQS.map((faq) => (
              <div key={faq.question}>
                <dt>{faq.question}</dt>
                <dd>{faq.answer}</dd>
              </div>
            ))}
          </dl>
          <ToursMessage summary="Prefer to send us a message instead?">
            <TourBookingForm
              id="book"
              tourTitle="Private day trip in Northern Ireland"
              heading="Ready to plan your day trip?"
              centered
            />
          </ToursMessage>
        </div></section>
      </main>
      <Footer />
    </>
  );
}
