import Link from "next/link";
import { LOCATIONS_BELFAST_ROUTE_LINKS } from "@/lib/locations-content";
import SectionHeading from "./SectionHeading";

/** Four Belfast corridor pages. The homepage remains the Belfast hub. */
export default function PopularBelfastTransfers() {
  return (
    <section
      id="belfast-routes"
      className="relative scroll-mt-36 py-16 sm:py-20 md:scroll-mt-28 lg:py-24"
    >
      <div className="absolute inset-0 bg-navy-dark" />
      <div className="relative mx-auto max-w-7xl px-4 sm:px-6 desktop-shell lg:max-w-[1400px] lg:px-10 xl:px-12">
        <SectionHeading
          eyebrow="From Belfast"
          title="Popular Belfast Airport Transfers"
          description="Pre-booked private transfers for the Belfast journeys customers ask for most often."
        />

        <ul className="mt-10 grid gap-3 sm:grid-cols-2 lg:mt-12 lg:gap-4">
          {LOCATIONS_BELFAST_ROUTE_LINKS.map((route) => (
            <li key={route.href}>
              <Link
                href={route.href}
                className="flex min-h-14 items-center justify-between gap-4 rounded-2xl border border-white/10 bg-white/[0.03] px-5 py-4 text-left transition-colors hover:border-emerald/40 hover:bg-white/[0.06]"
              >
                <span className="text-base font-semibold text-white">{route.label}</span>
                <span className="shrink-0 text-sm font-semibold text-emerald" aria-hidden>
                  →
                </span>
              </Link>
            </li>
          ))}
        </ul>
        <p className="mt-6 text-sm leading-relaxed text-white/70">
          For departures from Aldergrove (BFS), see our{" "}
          <Link href="/airports/belfast-international/" className="text-emerald underline underline-offset-4">Belfast International Airport taxi guide</Link>{" "}
          for pickup planning, arrival collections and the airport charges included in your quote.
        </p>
        <p className="mt-6 text-sm leading-relaxed text-white/70">
          Flying from George Best Belfast City Airport (BHD)? Read our{" "}
          <Link href="/airports/belfast-city/" className="text-emerald underline underline-offset-4">Belfast City Airport taxi and pickup guide</Link>{" "}
          before getting a fixed-price quote for your city-centre or hotel journey.
        </p>
        <p data-dublin-city-links className="mt-6 text-sm leading-relaxed text-white/70">
          Travelling between Belfast and Dublin city? See our{" "}
          <Link href="/transfers/belfast-to-dublin-city/" className="text-emerald underline underline-offset-4">Belfast to Dublin taxi</Link>{" "}
          and{" "}
          <Link href="/transfers/dublin-to-belfast/" className="text-emerald underline underline-offset-4">Dublin to Belfast taxi</Link>{" "}
          pages for door-to-door transfers to and from your Dublin hotel, home or office.
        </p>
        <p className="mt-6 text-sm text-white/70">Arriving by train or coach? <Link href="/belfast-grand-central-station-taxi/" className="text-emerald underline underline-offset-4">Book a Belfast Grand Central Station taxi transfer</Link> to or from your home, hotel or airport.</p>
      </div>
    </section>
  );
}
