import Link from "@/components/PageLink";
import Logo from "./Logo";
import CookieSettingsLink from "./CookieSettingsLink";
import FooterContact from "./FooterContact";
import { SERVICE_FLAGS, SITE, SITE_PUBLIC_SEO_BLURB } from "@/lib/data";
import { PUBLIC_NAV_LINKS as NAV_LINKS } from "@/lib/public-nav";
import { AIRPORT_PAGES, airportTaxiAnchor, TOWN_HUB_PAGES } from "@/lib/location-pages";
import { DUBLIN_FOOTER_LINKS } from "@/lib/dublin-journey-links";
import { TOURS } from "@/lib/tours";

export default function Footer() {
  const year = new Date().getFullYear();

  return (
    <footer className="relative border-t border-white/10 bg-navy-dark">
      <div className="mx-auto max-w-7xl px-4 py-14 sm:px-6 desktop-shell lg:max-w-[1400px] lg:px-10 lg:py-16 xl:px-12">
        <div
          className={`grid gap-10 sm:grid-cols-2 lg:grid-cols-3 ${
            SERVICE_FLAGS.dayTrips ? "min-[1200px]:grid-cols-6" : "min-[1200px]:grid-cols-5"
          }`}
        >
          {/* 1024-1199px: brand on its own row, then three columns, so nothing is squeezed. */}
          <div className="sm:col-span-2 lg:col-span-3 min-[1200px]:col-span-1">
            <Logo wide className="h-12 max-w-full" />
            <p className="mt-4 max-w-xs text-sm leading-relaxed text-white/50">
              {SITE_PUBLIC_SEO_BLURB}
            </p>
            <Link
              href="/manage-booking/"
              prefetch={false}
              data-footer-manage-booking
              className="mt-6 inline-flex min-h-11 items-center gap-2 whitespace-nowrap rounded-full border border-emerald/50 px-5 lg:hidden text-sm font-semibold text-white transition-colors hover:border-emerald hover:bg-emerald/10"
            >
              <svg className="h-4 w-4 text-emerald" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden>
                <path strokeLinecap="round" strokeLinejoin="round" d="M8 7V3m8 4V3M4 11h16M5 5h14a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z" />
              </svg>
              Manage Your Booking
            </Link>
          </div>

          <div>
            <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-white/75">
              Quick Links
            </h3>
            <ul className="mt-4 space-y-2">
              {NAV_LINKS.map((link) => (
                <li key={link.href}>
                  <a
                    href={link.href}
                    className="text-sm text-white/50 transition-colors hover:text-emerald"
                  >
                    {link.label}
                  </a>
                </li>
              ))}
              <li>
                <Link
                  href="/manage-booking/"
                  prefetch={false}
                  className="text-sm text-white/50 transition-colors hover:text-emerald"
                >
                  Manage Your Booking
                </Link>
              </li>
              <li>
                <Link
                  href="/my-bookings/"
                  prefetch={false}
                  className="text-sm text-white/50 transition-colors hover:text-emerald"
                >
                  My Bookings
                </Link>
              </li>
              <li><Link href="/belfast-grand-central-station-taxi/" className="text-sm text-white/50 transition-colors hover:text-emerald">Grand Central Station taxis</Link></li>
              <li>
                <Link
                  href="/belfast-cruise-terminal-transfers/"
                  className="text-sm text-white/50 transition-colors hover:text-emerald"
                >
                  Belfast cruise transfers
                </Link>
              </li>
            </ul>
          </div>

          <div>
            <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-white/75">
              Airports
            </h3>
            <ul className="mt-4 space-y-2">
              {AIRPORT_PAGES.map((page) => (
                <li key={page.slug}>
                  <Link
                    href={`/airports/${page.slug}/`}
                    className="text-sm text-white/50 transition-colors hover:text-emerald"
                  >
                    {airportTaxiAnchor(page)}
                  </Link>
                </li>
              ))}
            </ul>
          </div>

          {SERVICE_FLAGS.dayTrips ? (
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-white/75">
                Tours
              </h3>
              <ul className="mt-4 space-y-2">
                <li>
                  <Link href="/tours/" className="text-sm text-white/50 transition-colors hover:text-emerald">
                    All day trips
                  </Link>
                </li>
                {TOURS.map((tour) => (
                  <li key={tour.slug}>
                    <Link
                      href={`/tours/${tour.slug}/`}
                      className="text-sm text-white/50 transition-colors hover:text-emerald"
                    >
                      {tour.title}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          <div>
            <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-white/75">
              Contact
            </h3>
            <FooterContact />
          </div>

          <div>
            <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-white/75">
              Service Hours
            </h3>
            <p className="mt-4 text-sm text-white/50">
              Open 24 hours a day,
              <br />
              7 days a week,
              <br />
              365 days a year.
            </p>
          </div>
        </div>

        {SERVICE_FLAGS.addressToAddress ? (
          <div className="mt-12 border-t border-white/10 pt-8">
            <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-white/75">
              Airport taxi towns
            </h3>
            <ul className="mt-4 flex flex-wrap gap-x-5 gap-y-2">
              {TOWN_HUB_PAGES.map((hub) => (
                <li key={hub.slug}>
                  <Link
                    href={`/locations/${hub.slug}/`}
                    className="text-sm text-white/50 transition-colors hover:text-emerald"
                  >
                    {hub.town.name}
                  </Link>
                </li>
              ))}
              <li>
                <Link
                  href="/locations/"
                  className="text-sm text-white/50 transition-colors hover:text-emerald"
                >
                  All locations
                </Link>
              </li>
              <li>
                <Link
                  href="/airport-transfers-northern-ireland/"
                  className="text-sm text-white/50 transition-colors hover:text-emerald"
                >
                  Airport transfers Northern Ireland
                </Link>
              </li>
              <li>
                <Link
                  href="/golf-transfers-northern-ireland/"
                  className="text-sm text-white/50 transition-colors hover:text-emerald"
                >
                  Golf transfers
                </Link>
              </li>
            </ul>
          </div>
        ) : null}

        {/* The four Belfast ⇄ Dublin pages, one link each, on every page. */}
        <div
          data-footer-dublin-routes
          className={SERVICE_FLAGS.addressToAddress ? "mt-8" : "mt-12 border-t border-white/10 pt-8"}
        >
          <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-white/75">
            Belfast ⇄ Dublin transfers
          </h3>
          <ul className="mt-4 flex flex-wrap gap-x-5 gap-y-2">
            {DUBLIN_FOOTER_LINKS.map((link) => (
              <li key={link.href}>
                <Link
                  href={link.href}
                  className="text-sm text-white/50 transition-colors hover:text-emerald"
                >
                  {link.label}
                </Link>
              </li>
            ))}
          </ul>
        </div>

        <div className="mt-12 flex flex-col items-center justify-between gap-4 border-t border-white/10 pt-8 sm:flex-row">
          <p className="text-xs text-white/70">
            &copy; {year} {SITE.name}. All rights reserved.
          </p>
          <div className="flex flex-wrap items-center justify-center gap-4 text-xs text-white/70">
            <Link
              href="/manage-booking/"
              prefetch={false}
              data-footer-manage-booking="desktop"
              className="hidden min-h-10 items-center gap-2 whitespace-nowrap rounded-full border border-emerald/50 px-4 text-sm font-semibold text-white transition-colors hover:border-emerald hover:bg-emerald/10 lg:inline-flex"
            >
              <svg className="h-4 w-4 text-emerald" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden>
                <path strokeLinecap="round" strokeLinejoin="round" d="M8 7V3m8 4V3M4 11h16M5 5h14a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z" />
              </svg>
              Manage Your Booking
            </Link>
            <Link
              href="/contact/"
              className="inline-flex min-h-11 items-center rounded-[0.55rem] border border-white/18 px-3 py-1.5 text-xs font-semibold text-white/80 lg:min-h-0 transition-colors hover:border-emerald/40 hover:text-emerald"
            >
              Save to contacts
            </Link>
            <span className="text-white/20">|</span>
            <Link href="/terms/" className="transition-colors hover:text-emerald">
              Terms &amp; Conditions
            </Link>
            <span className="text-white/20">|</span>
            <Link href="/cancellation/" className="transition-colors hover:text-emerald">
              Cancellation Policy
            </Link>
            <span className="text-white/20">|</span>
            <Link href="/airport-transfer-prices/" className="transition-colors hover:text-emerald">
              How prices work
            </Link>
            <span className="text-white/20">|</span>
            <Link href="/privacy/" className="transition-colors hover:text-emerald">
              Privacy Policy
            </Link>
            <span className="text-white/20">|</span>
            <CookieSettingsLink className="transition-colors hover:text-emerald" />
            <span className="text-white/20">|</span>
            <Link href="/photo-credits/" className="transition-colors hover:text-emerald">
              Photo credits
            </Link>
            <span className="hidden text-white/20 sm:inline">|</span>
            <span className="text-white/65">Fully licensed &amp; insured private hire operator</span>
          </div>
        </div>
      </div>
    </footer>
  );
}
