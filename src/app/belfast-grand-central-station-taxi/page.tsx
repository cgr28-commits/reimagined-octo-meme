import type { Metadata } from "next";
// White page and navy quote card, as on the home page (#1391). Every rule starts from <main data-white-quote>.
import "../home-white-canvas.css";
import "../white-quote-pages.css";
import Link from "next/link";
import Header from "@/components/Header";
import Footer from "@/components/Footer";
import HeroSlideshow from "@/components/HeroSlideshow";
import DriverUpdatesShowcase from "@/components/DriverUpdatesShowcase";
import LandingBreadcrumbs from "@/components/LandingBreadcrumbs";
import { LandingPageQuoteCta } from "@/components/LandingPageQuoteCta";
import { SITE } from "@/lib/data";
import { GRAND_CENTRAL_DESIGN3_HERO, getGrandCentralDesign3HeroImageUrl } from "@/lib/grand-central-design3-hero";
import { absoluteSiteUrl } from "@/lib/paths";
import { getBreadcrumbJsonLd, getFaqPageJsonLd, getServiceAreaJsonLd } from "@/lib/structured-data";
import styles from "./station.module.css";

const path = "/belfast-grand-central-station-taxi/";
const title = "Belfast Grand Central Station Taxi | Pre-Booked, Fixed Fare";
const description = "Pre-book your taxi from Belfast Grand Central Station to anywhere in Northern Ireland or the airports. Fixed fares, instant quotes and 24/7 online booking.";
const stationGuide = "https://www.translink.co.uk/using-translink/station-finder/belfast-grand-central-station";
const whatsapp = `https://wa.me/${SITE.whatsappAssistantLive ? SITE.whatsappAssistant : SITE.whatsapp}?text=${encodeURIComponent("Hello, I would like help arranging a Belfast Grand Central Station transfer.")}`;

export const metadata: Metadata = {
  title: { absolute: title }, description,
  alternates: { canonical: path },
  openGraph: {
    title,
    description,
    url: path,
    type: "website",
    images: [{ url: absoluteSiteUrl("/og-image-square.png?v=20261113b"), width: 1200, height: 1200, alt: SITE.name }],
  },
  twitter: { card: "summary", title, description, images: [absoluteSiteUrl("/og-image-square.png?v=20261113b")] },
};

const routes = [
  { name: "Causeway Coast & Portrush", text: "Arrived from Dublin and heading north? Book a direct car from Grand Central to Portrush, Portstewart, Ballycastle or a Causeway Coast hotel, with your luggage in the boot and no change of train. Enter the exact address, travel date, time, passengers and suitcases for a fixed quote." },
  { name: "Derry~Londonderry", text: "Travel from the station to Derry~Londonderry door to door. Useful when you are carrying luggage or arriving late. Enter your full destination address with your travel date, time, passengers and suitcases for a journey-specific fixed price." },
  { name: "Newcastle & the Mournes", text: "Book a transfer from Grand Central to Newcastle, Dundrum or a Mourne Mountains address. Include every passenger and suitcase so the calculator suggests the right vehicle." },
  { name: "Armagh & Craigavon", text: "Head from the station to Armagh, Portadown, Lurgan or the villages around them. Choose Return if you need collecting again for your train home." },
  { name: "Ballymena & Antrim", text: "Arrange the onward journey from Grand Central to Ballymena, Antrim, Larne or a rural address in County Antrim. Use the precise address, especially outside the towns." },
  { name: "Enniskillen & Fermanagh", text: "Go straight from the station to Enniskillen, a lakeside lodge or anywhere in Fermanagh in one pre-booked car. Long-distance journeys are quoted from your exact address." },
  { name: "Belfast International Airport", text: "Connect your train or coach journey with a flight from Belfast International. Choose the airport as your destination for an outbound connection, or the station after an airport arrival. Leave time for baggage collection and your onward check-in.", href: "/airports/belfast-international/" },
  { name: "George Best Belfast City Airport", text: "Arrange the road connection between Grand Central and Belfast City Airport in either direction. Check that you have selected Belfast City, rather than Belfast International, before requesting your quote.", href: "/airports/belfast-city/" },
  { name: "Dublin Airport", text: "Book a private cross-border connection between the station and Dublin Airport. Enter your terminal where known and plan your collection around the airline’s check-in advice. Your quote uses the existing airport and applicable toll rules.", href: "/airports/dublin/" },
  { name: "Newtownabbey", text: "Travel between Grand Central and your home, workplace or accommodation in Newtownabbey. Use your full address for a journey-specific quote, whether you are heading for a train or coming home with luggage." },
  { name: "Glengormley", text: "Pre-book a station transfer from your Glengormley address, or arrange the final part of your journey home after arriving in Belfast. Choose Return if you need both legs." },
  { name: "Carrickfergus", text: "Arrange a private transfer between the station and Carrickfergus without changing vehicles with your bags. Enter the actual pickup or destination address rather than just the town name." },
  { name: "Whiteabbey", text: "Connect Grand Central with an address in Whiteabbey. If someone else is travelling, use the travelling passenger’s contact details so collection updates reach the right person." },
  { name: "Bangor", text: "Choose a pre-booked car between Grand Central and your Bangor destination when a door-to-door road connection suits your plans. Include every passenger and suitcase so the calculator can show suitable vehicles." },
  { name: "Holywood", text: "Book a station journey to or from a Holywood home, hotel or business address. An Estate can be useful when your party needs more luggage space than a Saloon offers." },
  { name: "Lisburn", text: "Plan a road transfer between Grand Central and Lisburn for a family visit, business trip or onward rail connection. For travel to the station, choose a pickup time that leaves a comfortable margin before departure." },
  { name: "Ballyclare", text: "Arrange your onward car journey to Ballyclare before your train or coach arrives. For rural addresses outside the town, select the precise address and add the building name where needed." },
  { name: "Titanic Quarter", text: "Travel between the station and your hotel, workplace or visitor destination in Titanic Quarter. Confirm the building or venue in the address search; Titanic Quarter railway station may be a different destination." },
  { name: "Belfast city-centre hotels", text: "Book a collection at your hotel or an onward transfer after arriving with luggage. Enter the hotel’s full name and check the selected address. Grand Central Hotel and Grand Central Station are different places." },
];

const airportConnections = [
  { name: "Belfast International", href: "/airports/belfast-international/", link: "Belfast International Airport taxi guide →", text: "Aldergrove is around 30 minutes from Belfast city centre in normal traffic. Plan your onward journey around your airline’s check-in time, not just the train or coach timetable." },
  { name: "Belfast City Airport", href: "/airports/belfast-city/", link: "Belfast City Airport taxi guide →", text: "George Best Belfast City Airport is the closest to the station, around 15 minutes from the city centre in normal traffic. Handy when you are changing from rail to a short flight." },
  { name: "Dublin Airport", href: "/airports/dublin/", link: "Dublin Airport transfer guide →", text: "Around two hours by road from Belfast in normal traffic, with applicable tolls included in your quote. Add your terminal when you know it." },
];

const faqs = [
  ["Can I pre-book a taxi from Belfast Grand Central Station?", "Yes. Enter the station as your pickup, then your destination, travel date, collection time, passengers and suitcases to receive your fixed-price quote. Short-notice journeys may need availability approval before payment."],
  ["Is there a taxi rank at Belfast Grand Central Station?", "Yes. Translink lists a public-hire (black taxi) rank on Boyne Bridge Place, beside the station, next to the general drop-off spaces. Rank taxis are not pre-booked, so what is available depends on when you arrive. If you would rather arrange your onward journey in advance, you can pre-book with us: you agree a fixed fare before you travel, and your driver meets you at the collection point in your booking confirmation, which is separate from the rank."],
  ["Where will my driver collect me?", "Follow the collection point agreed for your booking. The public-hire taxi rank is separate from a pre-booked private transfer; do not assume your driver will be waiting there. If you do not have a confirmed meeting point, contact us on WhatsApp before making your way outside."],
  ["I'm arriving at Grand Central from Dublin — can you take me anywhere in Northern Ireland?", "Yes. Enter Belfast Grand Central Station as the pickup and your destination anywhere in Northern Ireland, from the Causeway Coast to Fermanagh. Add your travel date, time, passengers and suitcases for a fixed price before you book. Book for a realistic time after your Enterprise train or coach is due, allowing for baggage and the walk to the agreed collection point."],
  ["Can I get a taxi from Belfast City Airport to Grand Central Station?", "Yes. Select George Best Belfast City Airport as the pickup and Belfast Grand Central Station as the destination, with your travel date, flight arrival time, passengers and suitcases, for a fixed quote. Add your flight number when you book so we can monitor your landing. Airport pickups include up to 60 minutes complimentary waiting. The same journey can be booked the other way for a flight."],
  ["Can I get a taxi from Belfast International Airport to Grand Central Station?", "Yes. Choose Belfast International Airport as the pickup and Belfast Grand Central Station as the destination, then add your travel date, flight arrival time, passengers and suitcases to see your fixed price. Add your flight number when booking; we monitor inbound flights where possible and airport pickups include up to 60 minutes complimentary waiting."],
  ["Can I book a taxi to Belfast International Airport?", "Yes. Select Belfast Grand Central Station as the pickup and Belfast International Airport as the destination. You can also book the reverse journey. Applicable airport access charges are shown through the existing quote system."],
  ["Can I travel to Dublin Airport?", "Yes. Private transfers are available between Grand Central and Dublin Airport in either direction, subject to availability. Your fixed quote accounts for the applicable airport charges and tolls; this page does not publish an estimated fare."],
  ["Can I book a taxi to the station from Newtownabbey?", "Yes. Enter your full Newtownabbey pickup address and select Belfast Grand Central Station as your destination. Choose a collection time that leaves time to reach your train or coach, then add your travel date, passengers and suitcases for your quote."],
  ["Can I book a return journey?", "Yes. Select Return in the calculator. Where an instant online price is offered you can review the combined fare before paying."],
  ["Can I pay securely online?", "Yes. Eligible bookings use our secure online card checkout. If a short-notice journey needs availability approval, follow the payment instructions once it is approved. Keep your booking confirmation for your journey details."],
  ["What happens if my train is delayed?", "Contact us on WhatsApp as soon as you know, giving your booking reference and revised arrival time. We will discuss what is possible; a revised pickup is subject to availability. Station pickups have the normal non-airport allowance of 10 minutes from the agreed pickup time. Further waiting may be charged. Automatic train monitoring and the airport waiting allowance are not included."],
  ["Can I book an 8-seater for a station transfer?", "Yes. Choose up to eight passengers in the calculator when the 8-Seater Minibus is available. Enter your luggage accurately so we can assess the space required. Group journeys use the existing minibus pricing, minimum notice and availability rules; your booking must be confirmed before travel."],
  ["Is Business Class available for Grand Central Station?", "Business Class is available to select when offered for your journey and passenger/luggage combination. The current capacity is up to three passengers and two large suitcases. It uses the existing Business Class fare and availability rules. Station collections use an agreed collection point; airport Meet & Greet and flight-monitoring benefits do not apply to a station pickup."],
  ["Can I book an Estate for extra luggage?", "Yes. Enter your passenger and suitcase counts to see suitable vehicle options. Saloon and Estate bookings accommodate up to four passengers; the Estate offers additional luggage capacity. Any Estate supplement is already included in the fixed price shown in your quote. Airport access charges remain separate from the vehicle supplement."],
];

export default function GrandCentralStationPage() {
  const schema = [
    getBreadcrumbJsonLd([{ name: "Home", path: "/" }, { name: "Belfast Grand Central Station Taxi", path }]),
    getFaqPageJsonLd(faqs.map(([question, answer]) => ({ question, answer }))),
    getServiceAreaJsonLd({ name: "Belfast Grand Central Station Taxi Transfers", description, path, serviceType: "Pre-booked station taxi transfer", areaServed: ["Belfast Grand Central Station", "Greater Belfast", ...routes.map((route) => route.name)] }),
  ];
  return <>
    {schema.map((item) => <script key={item["@type"]} type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(item).replace(/</g, "\\u003c") }} />)}
    <Header />
    <main className={styles.page} data-white-quote="">
      {/* Quote tool first: the same quote hero as the homepage, with this page's heading. */}
      <HeroSlideshow
        heading="Belfast Grand Central Station Taxi Transfers"
        headingSubject="Belfast Grand Central Station"
        benefits="station"
        intro="Pre-book a private taxi to or from Belfast Grand Central Station. Fixed price before you pay."
        journey={{ bookingIntroduction: "Pre-book your transfer to or from Belfast Grand Central Station in just a few clicks." }}
        design3TownHero
        desktopRoomy
        design3HeroImageUrl={getGrandCentralDesign3HeroImageUrl()}
      />
      {/* Homepage "Book. Stay informed. Relax." showcase, once per hub, below the quote area (owner, 18 Dec 2026). */}
      <DriverUpdatesShowcase />
      <section className={styles.hero} style={{ paddingTop: 32 }}>
        <div className={styles.shell}>
          <LandingBreadcrumbs items={[{ name: "Home", href: "/" }, { name: "Grand Central Station taxis" }]} />
          <p className="mt-6 rounded-xl border border-emerald/30 bg-emerald/5 p-4 text-sm leading-relaxed text-white/85"><strong>Station pickup:</strong> Follow the meeting instructions agreed for your booking. Do not assume collection at the public-hire taxi rank. If your meeting point is not confirmed, contact us on WhatsApp before heading outside.</p>
          <div className={styles.heroGrid}>
            <div className={styles.intro}>
              <p className={styles.eyebrow}>By train. By coach. Onward with us.</p>
              <p className={styles.lead}>Your next connection, arranged before you arrive.</p>
              <p>Arriving on the Enterprise from Dublin, a cross-border coach or a local train? Pre-book a private taxi from Belfast Grand Central Station to anywhere in Northern Ireland — home, a hotel, the coast or the airports — with a fixed-price quote and straightforward online booking. Heading the other way, we&apos;ll get you to the station on time too.</p>
              <div className={styles.actions}><LandingPageQuoteCta label="Get Instant Quote" /><a href={whatsapp} target="_blank" rel="noopener noreferrer">Ask us on WhatsApp ↗</a></div>
              <ul className={styles.benefits}><li>Fixed-price quotes</li><li>Cars &amp; up to 8 passengers</li><li>Outward &amp; return in one booking</li></ul>
              <figure className={styles.stationPhoto}>
                {/* The AI dusk illustration on every screen size (owner, 17 Dec 2026). */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={getGrandCentralDesign3HeroImageUrl(1280)}
                  srcSet={GRAND_CENTRAL_DESIGN3_HERO.widths.map((width) => `${getGrandCentralDesign3HeroImageUrl(width)} ${width}w`).join(", ")}
                  sizes="(max-width: 640px) calc(100vw - 32px), 800px"
                  width={1280} height={853} loading="lazy" decoding="async"
                  alt="AI illustration of Belfast Grand Central Station at dusk, with the lit glass entrance and station name"
                />
                <figcaption>AI illustration of Belfast Grand Central Station at dusk. Follow the pickup instructions in your booking confirmation.</figcaption>
              </figure>
              <div className={styles.note}><strong>A station transfer, planned around you.</strong><p>Choose either direction in the calculator. Select the station in Belfast, not Grand Central Hotel or Lanyon Place.</p></div>
            </div>
          </div>
        </div>
      </section>
      <nav className={`${styles.shell} ${styles.jumpLinks}`} aria-label="On this page"><a href="#quote">Get a quote</a><a href="#meeting-point">Where to meet your driver</a><a href="#rank-or-prebooked">Rank or pre-booked</a><a href="#airport-connections">Airport connections</a><a href="#routes">Popular destinations</a><a href="#station-vehicles">Vehicles and luggage</a><a href="#station-faqs">FAQs</a></nav>
      <div className={styles.shell}>
        <section className={styles.section}>
          <p className={styles.eyebrow}>Make the connection</p>
          <h2>Taxi transfers to and from Belfast Grand Central Station</h2>
          <div className={styles.columns}><p>Arriving by train or coach is only one part of the journey. A pre-booked transfer gives you an agreed pickup time and a price to review before booking, particularly useful when you are travelling with children, several bags or a business appointment ahead.</p><p>Grand Central brings rail and coach connections together, including Enterprise journeys to and from Dublin and cross-border X1 and X2 coach services. Check your ticket for the correct Belfast station and allow time to get from your platform or coach stand to the agreed collection point.</p></div>
        </section>
        <section className={`${styles.section} ${styles.travelGrid}`}>
          <article id="meeting-point" className={styles.travelCard}><p className={styles.eyebrow}>Arriving in Belfast</p><h2>Where to meet your driver</h2>
            <p>Book for a realistic collection time after your train or coach arrival, leaving time to collect your bags and walk through the station. Keep your phone available and follow the meeting instructions agreed for your booking.</p>
            <p>Translink lists general drop-off spaces on Boyne Bridge Place alongside a separate public-hire taxi rank. The dedicated drop-off spaces have a maximum stay of 10 minutes. This is a site access limit, not an extension of your booking’s waiting allowance.</p>
            <p>A private pre-booked collection does not mean joining the black-taxi rank. Confirm your meeting point with us; access, signs and space availability may affect the lawful place your driver can stop.</p>
            <a href={stationGuide} target="_blank" rel="noopener noreferrer">Read Translink’s current station access guide ↗</a>
          </article>
          <article className={styles.travelCard}><p className={styles.eyebrow}>Catching your connection</p><h2>Travelling to Grand Central Station</h2>
            <p>Arrange collection from your home, hotel or workplace and select Belfast Grand Central Station as the destination. Your driver can take you to a permitted drop-off point; allow time to walk inside and find your departure.</p>
            <p>For an Enterprise train or another rail or coach service, work back from the departure time on your ticket. Include a margin for traffic, luggage and boarding rather than using the service departure as your taxi pickup time.</p>
            <p>Check the station name carefully. Grand Central, Lanyon Place and Grand Central Hotel are distinct locations. Use <a href="https://www.translink.co.uk/" target="_blank" rel="noopener noreferrer">Translink’s journey information</a> for your rail or coach itinerary.</p>
          </article>
        </section>
        <section className={styles.section} id="rank-or-prebooked">
          <p className={styles.eyebrow}>Two ways to get a car</p>
          <h2>Taxi rank or private collection?</h2>
          <div className={styles.columns}>
            <p><strong>Public-hire rank.</strong> The black-taxi rank is on Boyne Bridge Place beside the station. You do not book it, so you wait your turn and take what is available when you arrive.</p>
            <p><strong>Pre-booked with us.</strong> Your fare is fixed before you travel, your driver is assigned in advance and you meet at the collection point in your booking confirmation. That is not the rank, so please do not queue there.</p>
          </div>
        </section>
        <section className={styles.section} id="airport-connections">
          <p className={styles.eyebrow}>Train or coach to plane</p>
          <h2>From Grand Central to all three main airports</h2>
          <div className={styles.routes}>
            {airportConnections.map((airport) => <article key={airport.href} className={styles.route}>
              <h3>{airport.name}</h3><p>{airport.text}</p>
              <div className={styles.routeActions}><Link href={airport.href}>{airport.link}</Link></div>
            </article>)}
          </div>
        </section>
        <section className={styles.section} id="routes">
          <p className={styles.eyebrow}>One station. Many onward journeys.</p>
          <h2>From Grand Central to anywhere in Northern Ireland</h2>
          <p>Every route below can be booked in either direction, and you can go anywhere else in Northern Ireland too. Your fare comes from the existing calculator using your selected addresses, vehicle and journey details.</p>
          <nav className={styles.destinationLinks} aria-label="Choose a popular destination">{routes.map((route, index) => <a key={route.name} href={`#station-route-${index}`}>{route.name}</a>)}</nav>
          <div className={styles.routes}>{routes.map((route, index) => <article id={`station-route-${index}`} key={route.name} className={styles.route}>
            <p className={styles.routeLabel}>Grand Central Station ↔</p><h3>{route.name}</h3><p>{route.text}</p>
            <div className={styles.routeActions}><LandingPageQuoteCta label={`Quote ${route.name} transfer`} className={styles.textCta} />{route.href && <Link href={route.href}>Airport guide →</Link>}</div>
          </article>)}</div>
          <p className={styles.small}>Going somewhere not listed, from Dundonald to Coleraine? Enter the precise address, travel date, time, passengers and suitcases for a quote, or ask us on WhatsApp if you need help.</p>
        </section>
        <section className={styles.section} id="station-vehicles">
          <p className={styles.eyebrow}>The right vehicle for your journey</p>
          <h2>Saloon, Estate, Business Class and 8-seater transfers</h2>
          <p>From an individual business trip to a family or group arrival, enter your journey, travel date, time, passengers and luggage to see suitable vehicles and their current fares. Business Class and the 8-Seater Minibus are subject to availability.</p>
          <div className={styles.routes}>
            <article className={styles.route}><h3>Standard Saloon (Sedan) and Large Luggage Car (Estate)</h3><p>Both accommodate up to four passengers. Choose Saloon for 2 standard 23kg suitcases + 2 small bags, or Estate for 4 large suitcases + 2 small bags. Any Estate supplement is included in the price shown in your quote.</p><div className={styles.routeActions}><LandingPageQuoteCta label="Quote a Saloon or Estate" className={styles.textCta} /></div></article>
            <article className={styles.route}><h3>Business Class (Executive Sedan)</h3><p>A premium vehicle option for up to three passengers and two large suitcases, when offered by the calculator. Suitable for a business visit, hotel connection or onward airport journey. Station pickups use your agreed collection point.</p><div className={styles.routeActions}><LandingPageQuoteCta label="Check Business Class options" className={styles.textCta} /></div></article>
            <article className={styles.route}><h3>8-Seater Minibus (Passenger Van)</h3><p>Travel together with up to eight passengers, plus the driver. Enter your suitcase count and tell us about any unusual luggage so capacity can be checked. The existing minibus availability and advance-booking requirements apply.</p><div className={styles.routeActions}><LandingPageQuoteCta label="Check 8-seater options" className={styles.textCta} /></div></article>
          </div>
        </section>
        <section className={styles.section}><p className={styles.eyebrow}>A familiar service, a new connection</p><h2>Why choose My Airport Taxi NI?</h2>
          <ul className={styles.why}>{["A fixed-price quote to review before booking", "Simple online booking for pre-booked transfers", "Secure online card payments", "Saloon and Estate options for up to four passengers", "Business Class and up to eight passengers by Minibus, when available", "Additional luggage capacity with Estate"].map((benefit) => <li key={benefit}><span aria-hidden="true">✓</span>{benefit}</li>)}</ul>
          <p>Choose the vehicle that fits your luggage and check your booking confirmation. Airport access costs apply only where your journey involves an airport; the station itself does not attract an airport pickup fee or a flight-number requirement.</p>
        </section>
        <section id="station-faqs" className={styles.section}><p className={styles.eyebrow}>Before you travel</p><h2>Grand Central Station taxi questions</h2><div className={styles.faqs}>{faqs.map(([question, answer]) => <details key={question}><summary>{question}</summary><p>{answer}</p></details>)}</div><p className={styles.small}>Read the <Link href="/terms/">booking terms</Link> and <Link href="/cancellation/">cancellation policy</Link> before confirming your journey.</p></section>
      </div>
      <section className={styles.final}><div className={styles.shell}><p className={styles.eyebrow}>Your onward journey starts here</p><h2>Book your Grand Central Station transfer</h2><p>To the station or from it. Enter your journey, travel date, time, passengers and suitcases, choose your vehicle and see your fixed quote before you book.</p><div className={styles.actions}><LandingPageQuoteCta label="Get Instant Quote" /><a href={whatsapp} target="_blank" rel="noopener noreferrer">Message us on WhatsApp ↗</a></div></div></section>
    </main><Footer />
  </>;
}
