"use client";

import Link from "@/components/PageLink";
import { useEffect, useId, useState } from "react";
import { createPortal } from "react-dom";
import Logo from "./Logo";
import QuoteNavLink from "./QuoteNavLink";
import SiteNavLink from "./SiteNavLink";
import { SITE } from "@/lib/data";
import { withBasePath } from "@/lib/paths";
import { PUBLIC_MENU_LINKS as NAV_LINKS } from "@/lib/public-nav";

/** Desktop bar keeps the main pages; homepage shortcuts go under "More" so the bar fits laptops. */
// Laptop/desktop bar: these sit under "More" so the links never run into the logo or
// the phone number (the bar is capped at 1400px wide, so this holds on big screens too).
const DESKTOP_MORE_HREFS = new Set([
  "/belfast-grand-central-station-taxi/",
  "/events/",
  "/belfast-cruise-terminal-transfers/",
  "/#vehicles",
  "/#flight-status",
  "/#areas",
  "/#why-us",
  "/#faq",
  "/#chauffeur",
  "/#driver-tracking",
]);
const DESKTOP_MORE_LINKS = NAV_LINKS.filter((link) => DESKTOP_MORE_HREFS.has(link.href));
// Shown in the bar from 1280px; under "More" on smaller laptops.
const WIDE_BAR_HREFS = new Set(["/tours/", "/golf-transfers-northern-ireland/"]);
// Desktop (1200px+): no "More" menu and no phone number in the bar. These links sit in
// the bar directly; the homepage shortcuts (Vehicles, Check Flights, Areas, Why Us) stay
// in the footer Quick Links and on the homepage itself.
const DESKTOP_WIDE_DIRECT_HREFS = new Set([
  "/tours/",
  "/golf-transfers-northern-ireland/",
  "/belfast-grand-central-station-taxi/",
  "/events/",
  "/belfast-cruise-terminal-transfers/",
  "/#faq",
]);
const WIDE_BAR_LINKS = NAV_LINKS.filter((link) => WIDE_BAR_HREFS.has(link.href));
import { whatsAppChatUrl } from "@/lib/contact-card";
import { useWhatsAppAssistantHref } from "@/lib/whatsapp-journey-context";

export default function Header() {
  const [menuOpen, setMenuOpen] = useState(false);
  const assistantWhatsAppHref = useWhatsAppAssistantHref();
  const [mounted, setMounted] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const menuId = useId();

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    function onScroll() {
      setScrolled(window.scrollY > 8);
    }
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  useEffect(() => {
    if (!menuOpen) return;

    const html = document.documentElement;
    const body = document.body;
    const scrollY = window.scrollY;
    const prevHtmlOverflow = html.style.overflow;
    const prevBodyOverflow = body.style.overflow;
    const prevBodyPosition = body.style.position;
    const prevBodyTop = body.style.top;
    const prevBodyWidth = body.style.width;

    // Lock the page behind the overlay (iOS Safari-friendly).
    html.style.overflow = "hidden";
    body.style.overflow = "hidden";
    body.style.position = "fixed";
    body.style.top = `-${scrollY}px`;
    body.style.width = "100%";

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };

    window.addEventListener("keydown", onKeyDown);
    return () => {
      html.style.overflow = prevHtmlOverflow;
      body.style.overflow = prevBodyOverflow;
      body.style.position = prevBodyPosition;
      body.style.top = prevBodyTop;
      body.style.width = prevBodyWidth;
      window.scrollTo(0, scrollY);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  function closeMenu() {
    setMenuOpen(false);
  }

  const mobileMenu =
    mounted && menuOpen
      ? createPortal(
          <div
            className="fixed inset-0 z-[80] flex h-[100dvh] max-h-[100dvh] flex-col lg:hidden"
            role="dialog"
            aria-modal="true"
            aria-label="Site menu"
          >
            <button
              type="button"
              className="absolute inset-0 bg-navy-dark/70 backdrop-blur-sm"
              aria-label="Close menu"
              onClick={closeMenu}
            />
            <div
              id={menuId}
              className="relative z-10 flex h-full min-h-0 w-full flex-col border-b border-white/10 bg-navy pt-[env(safe-area-inset-top)] shadow-2xl"
            >
              <div className="flex shrink-0 items-center justify-between gap-3 px-4 py-3">
                <Link href="/" aria-label={`${SITE.name} home`} className="shrink-0" onClick={closeMenu}>
                  {/* The menu panel turns light under html[data-mobile-light]; swap to the
                      navy-text logo there so the wordmark stays visible. */}
                  <Logo wide className="menu-logo-dark h-10 max-w-[70vw]" />
                  <Logo wide className="menu-logo-light hidden h-10 max-w-[70vw]" theme="light" />
                </Link>
                <button
                  type="button"
                  className="flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-lg border border-white/15 bg-white/5 px-3 py-2"
                  onClick={closeMenu}
                  aria-label="Close menu"
                >
                  <span className="text-xs font-semibold text-white/90">Close</span>
                  <svg className="h-5 w-5 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden>
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>

              <nav
                className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-[calc(1.5rem+env(safe-area-inset-bottom))] pt-2 touch-pan-y"
                aria-label="Mobile navigation"
              >
                <p className="mb-3 text-sm text-white/60">Airport transfers across Northern Ireland.</p>
                <div className="flex flex-col gap-1">
                  {NAV_LINKS.map((link) => (
                    <SiteNavLink
                      key={link.href}
                      href={link.href}
                      onNavigate={closeMenu}
                      className="min-h-11 rounded-lg px-3 py-3 text-base font-medium text-white/90 transition-colors hover:bg-white/5 hover:text-emerald"
                    >
                      {link.label}
                    </SiteNavLink>
                  ))}
                  <hr className="my-3 border-white/10" />
                  <SiteNavLink
                    href="/my-bookings/"
                    prefetch={false}
                    onNavigate={closeMenu}
                    className="min-h-11 rounded-lg px-3 py-3 text-base font-medium text-white/90 transition-colors hover:bg-white/5 hover:text-emerald"
                  >
                    My Bookings
                  </SiteNavLink>
                  <SiteNavLink
                    href="/manage-booking/"
                    prefetch={false}
                    onNavigate={closeMenu}
                    className="btn-secondary flex min-h-11 w-full items-center justify-center px-5 text-sm"
                  >
                    Manage Your Booking
                  </SiteNavLink>
                  <QuoteNavLink
                    onNavigate={closeMenu}
                    className="btn-primary flex min-h-11 w-full items-center justify-center px-5 text-sm"
                  >
                    Get a Quote
                  </QuoteNavLink>
                  <a
                    href={whatsAppChatUrl()}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={closeMenu}
                    className="mt-2 flex min-h-11 items-center justify-center rounded-full border border-white/20 px-5 py-3 text-center text-sm font-semibold text-white/90"
                  >
                    WhatsApp @{SITE.whatsappUsername}
                  </a>
                  <SiteNavLink
                    href="/contact/"
                    onNavigate={closeMenu}
                    className="flex min-h-11 items-center justify-center rounded-full border border-white/20 px-5 py-3 text-center text-sm font-semibold text-white/90"
                  >
                    Contact
                  </SiteNavLink>
                </div>
              </nav>
            </div>
          </div>,
          document.body,
        )
      : null;

  return (
    <>
      <header
        data-site-header
        className={`fixed inset-x-0 top-0 z-[60] max-w-[100%] transition-[background-color,backdrop-filter,border-color] duration-200 ${
          scrolled
            ? "border-b border-white/10 bg-navy/95 backdrop-blur-md"
            : "bg-gradient-to-b from-navy via-navy/70 to-transparent"
        }`}
      >
        {/* Desktop/laptop trust strip — visible from md (768px+), matching pre-xl breakpoint layout */}
        <div className="hidden md:block">
          <div className="desktop-shell mx-auto flex max-w-7xl flex-wrap items-center justify-center gap-x-6 gap-y-1 px-4 py-2 text-xs font-medium text-white/55 sm:justify-between sm:px-6 sm:text-sm lg:max-w-[1400px] lg:px-10 xl:px-12">
            <p className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1">
              <span className="text-emerald/90">Licensed &amp; insured</span>
              <span className="text-white/20" aria-hidden>
                ·
              </span>
              <span className="text-emerald/90">Flight tracking</span>
              <span className="text-white/20" aria-hidden>
                ·
              </span>
              <span className="text-emerald/90">Secure card payment</span>
            </p>
            <p className="hidden text-white/40 lg:block">Book online 24/7 across Northern Ireland</p>
          </div>
        </div>

        <div className="desktop-shell mx-auto flex max-w-7xl items-center justify-between gap-3 px-4 py-1.5 sm:px-6 md:py-3 lg:grid lg:max-w-[1400px] lg:grid-cols-[auto_minmax(0,1fr)_auto] lg:items-center lg:gap-x-6 lg:px-10 xl:gap-x-8 xl:px-12">
          <Link
            href="/"
            aria-label={`${SITE.name} home`}
            className="shrink-0"
            onClick={(event) => {
              // Already on the homepage (e.g. mid-quote): return to the first screen in place,
              // keeping the address bar (ad click IDs etc.) and the journey details.
              // Nothing is cleared, quoted or charged. Other pages follow the link as normal.
              try {
                if (window.location.pathname === "/" && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
                  event.preventDefault();
                  window.dispatchEvent(new Event("matni-logo-home"));
                }
              } catch {
                // ignore
              }
            }}
          >
            {/* The compact mark: only the previous mobile design shows it (globals.css hides it on phones,
                tablets and desktop), so it loads on demand and is no longer preloaded on every page (23 Dec 2026). */}
            <Logo className="quote-header-logo h-[3.25rem] sm:h-16 md:h-20" />
            {/* The logo customers see: the wide lockup, a CSS background (globals.css). Preloaded just below
                so it is ready for the first paint, not fetched after the stylesheet. */}
            <span className="quote-header-logo-wide hidden" aria-hidden="true" />
            <link rel="preload" as="image" href={withBasePath("/logo-wide.svg")} type="image/svg+xml" />
          </Link>

          <nav
            className="hidden items-center lg:flex lg:justify-center lg:gap-5 xl:gap-7"
            aria-label="Main navigation"
          >
            {NAV_LINKS.map((link) => (
              <SiteNavLink
                key={link.href}
                href={link.href}
                className={`whitespace-nowrap text-sm font-medium text-white/70 transition-colors hover:text-emerald${
                  DESKTOP_WIDE_DIRECT_HREFS.has(link.href)
                    ? " lg:hidden min-[75rem]:inline"
                    : DESKTOP_MORE_HREFS.has(link.href) ? " lg:hidden" : ""
                }`}
              >
                {link.label}
              </SiteNavLink>
            ))}
            {DESKTOP_MORE_LINKS.length > 0 ? (
              <details className="group relative hidden lg:block min-[75rem]:hidden" data-desktop-nav-more>
                <summary className="flex cursor-pointer list-none items-center gap-1 whitespace-nowrap text-sm font-medium text-white/70 transition-colors hover:text-emerald [&::-webkit-details-marker]:hidden">
                  More
                  <svg className="h-4 w-4 transition-transform group-open:rotate-180" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden>
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                  </svg>
                </summary>
                <div className="absolute right-0 top-full z-50 mt-3 flex min-w-[12rem] flex-col rounded-xl border border-white/10 bg-navy p-2 shadow-2xl">
                  {[...WIDE_BAR_LINKS, ...DESKTOP_MORE_LINKS].map((link) => (
                    <SiteNavLink
                      key={link.href}
                      href={link.href}
                      onNavigate={() => {
                        if (typeof document !== "undefined") {
                          document.querySelectorAll("details[data-desktop-nav-more][open]").forEach((d) => d.removeAttribute("open"));
                        }
                      }}
                      className={`whitespace-nowrap rounded-lg px-3 py-2 text-sm font-medium text-white/80 transition-colors hover:bg-white/5 hover:text-emerald${
                        ""
                      }`}
                    >
                      {link.label}
                    </SiteNavLink>
                  ))}
                </div>
              </details>
            ) : null}
          </nav>

          {/* Desktop/laptop CTAs — slim pre-xl styles (not btn-primary / mobile chrome) */}
          <div className="hidden items-center gap-3 lg:flex lg:justify-self-end">
            <SiteNavLink href="/contact/" data-header-contact-link className="rounded-full border border-white/20 px-4 py-2 text-sm font-semibold text-white/90 transition-colors hover:border-emerald hover:text-emerald">
              Contact
            </SiteNavLink>
            <QuoteNavLink className="rounded-full bg-emerald px-5 py-2 text-sm font-semibold text-navy transition-all hover:bg-emerald-light hover:shadow-lg hover:shadow-emerald/25 lg:px-6">
              Get a Quote
            </QuoteNavLink>
          </div>

          {/* Mobile only (< md): logo + WhatsApp (quote assistant) + Menu; the phone number is on the Contact page only (owner, 17 Nov 2026). Slimmer chrome so the logo leads. */}
          <div data-mobile-header-actions className="flex min-w-0 items-center justify-end gap-1.5 sm:gap-2 lg:hidden">
            <a
              href={assistantWhatsAppHref}
              target="_blank"
              rel="noopener noreferrer"
              data-matni-whatsapp-quick="true"
              aria-label="WhatsApp us for an instant airport transfer quote"
              className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md bg-[#25D366] text-white transition-colors hover:brightness-105 active:brightness-95"
            >
              <svg className="h-[1.15rem] w-[1.15rem] sm:h-5 sm:w-5" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
                <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.435 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z" />
              </svg>
            </a>
            <button
              type="button"
              className="flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1 rounded-md border border-white/18 bg-white/[0.07] px-1.5 sm:gap-2 sm:px-3"
              onClick={() => setMenuOpen((open) => !open)}
              aria-expanded={menuOpen}
              aria-controls={menuId}
              aria-label={menuOpen ? "Close menu" : "Open menu — all services"}
            >
              <span className="text-xs font-semibold tracking-wide text-white/90">Menu</span>
              <svg className="h-4 w-4 text-white sm:h-5 sm:w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden>
                {menuOpen ? (
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                ) : (
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 12h16M4 18h16" />
                )}
              </svg>
            </button>
          </div>
        </div>
      </header>

      {mobileMenu}
    </>
  );
}
