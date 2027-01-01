import Link from "next/link";
import { EVENTS_HUB_PATH, EVENTS_HUB_PUBLIC_ENABLED } from "@/lib/bespoke-public";
import { AirportQuickPicksProvider } from "./AirportQuickPicks";
import GoogleReviewsBadge from "./GoogleReviewsBadge";
import HubHeadingText from "./HubHeadingText";
import TwoWayHeadingText from "./TwoWayHeadingText";
import FromAirportText from "./FromAirportText";
import KeepTogether from "./KeepTogether";
import DesktopQuoteBenefits from "./DesktopQuoteBenefits";
import HeroBenefitsRow from "./HeroBenefitsRow";
import { JourneyBenefitsProvider } from "./JourneyBenefits";
import type { JourneyLink } from "@/lib/dublin-journey-links";
import type { JourneyBenefitType } from "@/lib/journey-benefits";
import { HERO_BENEFITS_FOR_TYPE, type HeroBenefitsFor } from "@/lib/hero-benefits";
import { THREE_AIRPORTS_HERO } from "@/lib/homepage-desktop-hero";
import { HOMEPAGE_FRAMED_PHOTO_PRELOAD } from "@/lib/homepage-hero-preload";
import { withBasePath } from "@/lib/paths";
import { HOMEPAGE_INTRO_KEEP } from "@/lib/keep-together";
import HeroBenefits from "./HeroBenefits";
import HomepageHeroSideRails from "./HomepageHeroSideRails";
import OptimizedHeroPicture from "./OptimizedHeroPicture";
import PageLink from "./PageLink";
import QuoteCard from "./QuoteCard";
import QuoteHelpContact from "./QuoteHelpContact";
import styles from "./HeroSlideshow.module.css";
import type { CSSProperties, ReactNode } from "react";
import type { SelectedPlace, TownGuidePickup } from "@/lib/selected-place";
import type { StartingFarePlace } from "../../shared/starting-fares";
import type { SavedQuotePublicSummary } from "@/lib/saved-quote-api";

/** Journey details a landing page hands to the quote tool (the homepage passes none). */
export type QuoteHeroJourney = {
  eventTransfer?: boolean;
  event?: { title: string; date: string };
  airportCode?: string;
  direction?: "to-airport" | "from-airport";
  addressHint?: string;
  guidePickup?: TownGuidePickup | null;
  bookingIntroduction?: string;
  preferMinibus?: boolean;
  businessClassAnyRoute?: boolean;
};

type Props = {
  /** Landing pages: the page's own H1 text. Omit for the homepage heading. */
  heading?: ReactNode;
  /** Exact place or service to accent in a plain text landing-page heading. */
  headingSubject?: string;
  /** Route headings: show ⇄ in place of "to". The wording stays in the page. */
  twoWay?: boolean;
  /** Landing pages: the page's own short introduction. Omit for the homepage wording. */
  intro?: string;
  /** Town-to-airport landing pages: intro shown instead when opened with ?from=airport. */
  introFromAirport?: string;
  /** The ?from= value that switches to introFromAirport (default "airport"). */
  introFromValue?: string;
  journey?: QuoteHeroJourney;
  eventChoices?: ReactNode;
  /** Marks the H1 as the menu's scroll/focus target for this page. */
  navId?: string;
  /** Saved-quote link: the quote to restore into the tool. */
  restore?: {
    quote: SavedQuotePublicSummary;
    journeyIntent: "to-airport" | "from-airport" | "address-to-address";
    pickupPlace: SelectedPlace;
    dropoffPlace: SelectedPlace;
    dropoffHint?: string;
  };
  /**
   * Landing pages: this page's own hero background photo (768px+). Default: Belfast International.
   * `sizes` (optional) tells the browser how wide the photo is drawn so it can choose a file; left out, the
   * photo is taken to fill the window ("100vw"), as it always has.
   */
  heroBackground?: { baseName: string; widths: readonly number[]; sizes?: string };
  /**
   * Fetch that background photo only from this window width up. Default 768. Pages whose phones and tablets
   * show the home page's corner picture instead pass 1200, so each device fetches one picture.
   */
  heroBackgroundFrom?: number;
  /**
   * Dev-only: absolute or site-root URL for a full-bleed hero photo (all viewports).
   * When set, replaces OptimizedHeroPicture so concept packs can be reviewed without
   * touching production `/images/hero` assets.
   */
  heroImageSrc?: string;
  /**
   * Town/airport Design 3 heroes: mark the section so CSS reuses the homepage compact
   * right-side photo (::before), not a full-bleed `.homepage-hero-media` layer.
   */
  design3TownHero?: boolean;
  /** Site-root URL for the compact Design 3 photo (CSS --design3-hero-image). */
  design3HeroImageUrl?: string;
  /** Design 3 photo shown larger and clearer, with a lighter navy fade; "day" suits a daylight photo (owner, 23 Dec 2026; hero-more-photo.css). */
  morePhoto?: boolean | "day";
  /** With morePhoto on phones and tablets: how far across the photo the landmark is, e.g. "79%". */
  photoFocus?: string;
  /**
   * The rotating image cards under the quote tool (laptops 1200px+). Off by default, and no
   * page turns them on since the owner removed them from the homepage (17 Nov 2026).
   */
  showRotatingCards?: boolean;
  /**
   * Homepage only, laptops 1200px+ (owner, 17 Nov 2026): more room for the heading and intro,
   * with the quote tool lower and bigger. Styling only — see [data-desktop-roomy] in globals.css.
   */
  desktopRoomy?: boolean;
  /** Saved-quote summary and Book button, shown above the quote tool at every step. */
  belowIntro?: ReactNode;
  /** Homepage only: neutral quote tool with airport quick picks and "More journeys" links. */
  homepageQuickPicks?: boolean;
  /**
   * Airport landing pages (owner, 22 Dec 2026): the homepage's four one-tap airport buttons in this
   * page's quote tool. The page keeps its own card title and pre-filled airport; a tapped airport
   * replaces the one already in the journey. Not for event, station, port or city-to-city pages.
   */
  airportQuickPicks?: boolean;
  /**
   * Airport and Belfast ⇄ Dublin pages: the journey whose starting prices show. Its page shows the home page's
   * framed three-airport picture, with the prices over it, instead of a photograph of its own.
   */
  startingPrices?: { place: StartingFarePlace; homeFirst?: boolean };
  /** The two airport hubs (owner, 31 Dec 2026): the home page's framed three-airport picture in place of their own. */
  threeAirportsPhoto?: boolean;
  /** Page-specific quote card title (e.g. "Events & Concerts"). */
  quoteCardTitle?: string;
  /**
   * Which quote benefits to show before the customer chooses a journey. Omit to follow the prefilled
   * airport, or the general set when nothing is prefilled (homepage, town pages).
   */
  benefits?: JourneyBenefitType;
  /** Subtle links to the matching journey pages, directly under the quote introduction. */
  journeyLinks?: readonly JourneyLink[];
};

/** Homepage only: other journey types, linking to their own pages (owner, 14 Nov 2026). */
const MORE_JOURNEYS = [
  { href: "/transfers/belfast-to-dublin-airport/", label: "Belfast ↔ Dublin" },
  { href: "/belfast-cruise-terminal-transfers/", label: "Cruise port" },
  { href: "/belfast-grand-central-station-taxi/", label: "Train station" },
  // Only while the Events pages are switched on; otherwise this link would 404.
  ...(EVENTS_HUB_PUBLIC_ENABLED ? [{ href: EVENTS_HUB_PATH, label: "Concerts & Events" }] : []),
];

function HomepageMoreJourneys() {
  return (
    <nav aria-label="More journeys" data-more-journeys className="mx-auto mt-3 flex max-w-xl flex-wrap items-center justify-center gap-x-1.5 gap-y-2 text-[13px]">
      <span data-more-journeys-label className="font-semibold">Popular:</span>
      {MORE_JOURNEYS.map((j) => (
        <Link key={j.href} href={j.href} className="inline-flex min-h-9 items-center rounded-full border border-white/25 bg-white/10 px-3 font-semibold text-white hover:border-emerald hover:bg-white/15">
          {j.label}
        </Link>
      ))}
    </nav>
  );
}

const HOMEPAGE_INTRO =
  "Pre-booked private transfers to Belfast International, George Best Belfast City and Dublin Airport, across Northern Ireland and Ireland. Whether you’re travelling to the airport, attending an event or planning a longer journey, you get your own vehicle and driver at a fixed price.";

/**
 * Server component: static H1/copy stay outside the QuoteCard client boundary.
 * Tablet keeps the Belfast International photograph. Desktop uses a static navy
 * gradient; phones retain their existing navy background.
 */
export default function HeroSlideshow({ heading, headingSubject, twoWay = false, intro, introFromAirport, introFromValue, journey, eventChoices, navId, restore, belowIntro, homepageQuickPicks = false, airportQuickPicks = false, heroBackground: ownBackground, heroBackgroundFrom: ownBackgroundFrom = 768, heroImageSrc, design3TownHero: ownTownHero = false, design3HeroImageUrl, morePhoto = false, photoFocus, showRotatingCards = false, desktopRoomy: ownRoomy = false, startingPrices, threeAirportsPhoto = false, quoteCardTitle, benefits, journeyLinks }: Props = {}) {
  // Pages with starting prices show the home page's framed picture in place of their own, on every device (owner,
  // 31 Dec 2026), in the home page's own way: its frame, its files and one picture per device.
  const airportsPhoto = Boolean(startingPrices) || threeAirportsPhoto;
  const design3TownHero = ownTownHero && !airportsPhoto;
  const desktopRoomy = ownRoomy || airportsPhoto;
  const heroBackground = airportsPhoto ? THREE_AIRPORTS_HERO : ownBackground;
  const heroBackgroundFrom = airportsPhoto ? 1200 : ownBackgroundFrom;
  const introText = intro ?? HOMEPAGE_INTRO;
  const benefitType: JourneyBenefitType =
    benefits ?? (!journey?.airportCode ? "general" : journey.direction === "from-airport" ? "airport-collection" : "airport-departure");
  // Moving benefits above every quote tool (owner, 31 Dec 2026), except concerts and events, and a saved quote, which
  // opens on its price. Any new page built on this hero has them too; scripts/check-hero-benefits.ts lists them all.
  const showHeroBenefits = !journey?.eventTransfer && !restore;
  // The home page and the airports' own pages are about journeys both ways.
  const heroBenefitsFor: HeroBenefitsFor = !startingPrices ? HERO_BENEFITS_FOR_TYPE[benefitType]
    : startingPrices.place === "DUBLIN_CITY" ? (startingPrices.homeFirst ? "from-city" : "to-city")
      : startingPrices.homeFirst === undefined ? "any-airport" : startingPrices.homeFirst ? "from-airport" : "to-airport";
  // Homepage only: split after the first sentence so phones can show the short version.
  const introSplit = intro ? null : /^([\s\S]+?[.!?])\s+([\s\S]+)$/.exec(introText);
  const introLead = introSplit ? introSplit[1] : introText;
  const introMore = introSplit ? introSplit[2] : "";
  // Design 3 town/airport heroes use the compact ::before photo (homepage geometry), not this layer.
  const photoAllViewports = Boolean(heroImageSrc) && !design3TownHero;
  // Desktop (1200px+) uses the 1280px copy of the same photo when the 960px one is passed.
  const design3HeroImageLarge = design3HeroImageUrl?.replace(/-960\.(webp|avif|jpg)$/, "-1280.$1");
  const design3ImageStyle =
    design3TownHero && design3HeroImageUrl
      ? ({
          ["--design3-hero-image" as string]: `url("${design3HeroImageUrl}")`,
          ...(photoFocus ? { ["--photo-focus" as string]: photoFocus } : {}),
          ["--design3-hero-image-lg" as string]: `url("${design3HeroImageLarge}")`,
        } as CSSProperties)
      : undefined;
  return (
    <JourneyBenefitsProvider type={benefitType}>
    {/* Phones: the framed picture starts with the page, as on the home page. */}
    {airportsPhoto ? (
      <link rel="preload" as="image" href={withBasePath(HOMEPAGE_FRAMED_PHOTO_PRELOAD.href)} type={HOMEPAGE_FRAMED_PHOTO_PRELOAD.type} media={HOMEPAGE_FRAMED_PHOTO_PRELOAD.media} fetchPriority="high" />
    ) : null}
    <section
      data-desktop-roomy={desktopRoomy ? "" : undefined}
      // Every page with this hero: two-column quote layout on desktops 1200px+ (desktop-home-twocolumn.css).
      data-desktop-split=""
      data-design3-town-hero={design3TownHero ? "" : undefined}
      data-more-photo={design3TownHero && morePhoto ? (morePhoto === "day" ? "day" : "") : undefined}
      // Airport landing pages with the homepage's airport buttons (styling hook only).
      data-airport-quick-picks={airportQuickPicks ? "" : undefined}
      // The home page's hero under a page's own, longer heading: phones let it wrap (mobile-home-mockup.css).
      data-own-heading={desktopRoomy && !design3TownHero && heading ? "" : undefined}
      // This page has a photograph of its own, for the frame on the white pages (white-quote-pages.css, #1391):
      // "own" is drawn by the stylesheet, "picture" is the <picture> below, "airports" is the home page's frame.
      // The home page has its own rules.
      data-page-photo={homepageQuickPicks ? undefined : airportsPhoto ? "airports" : design3TownHero ? "own" : heroBackground ? "picture" : undefined}
      style={design3ImageStyle}
      className="homepage-hero relative max-w-full overflow-x-clip overflow-y-hidden bg-navy pt-16 md:pt-28"
    >
      {/* Hidden for Design 3 town/airport heroes — photo comes from section::before like the homepage. */}
      <div className="homepage-hero-media absolute inset-0 overflow-hidden bg-navy" aria-hidden="true">
        {design3TownHero ? null : heroImageSrc ? (
          // Dev concept preview: show on phones too (production heroes stay 768px+ only).
          // eslint-disable-next-line @next/next/no-img-element -- arbitrary preview URLs, not the optimized hero pipeline
          <img
            src={heroImageSrc}
            alt=""
            width={1600}
            height={900}
            className="homepage-hero-photo hero-photo absolute inset-0 h-full w-full object-cover"
            data-town-hero-preview=""
          />
        ) : (
          <OptimizedHeroPicture
            baseName={heroBackground?.baseName ?? "belfast-international-homepage"}
            alt=""
            priority
            widths={heroBackground?.widths ?? [960, 1280]}
            width={1280}
            height={720}
            loadFromMinWidth={photoAllViewports ? undefined : heroBackgroundFrom}
            sizes={heroBackground?.sizes}
            className="homepage-hero-photo hero-photo absolute inset-0 h-full w-full object-cover"
          />
        )}
        {design3TownHero ? null : <div className="homepage-hero-scrim absolute inset-0" />}
      </div>

      {belowIntro ? (
        <div data-saved-quote-banner className="relative z-10 mx-auto w-full max-w-7xl px-4 pt-3 sm:px-6 md:pt-0 lg:max-w-[1400px] lg:px-10 xl:px-12">{belowIntro}</div>
      ) : null}

      {/* Mobile: short heading, then the benefit icons, then the quote form.
          Tablet (md): quote first, then the heading.
          Desktop (lg+): heading, then benefits above a centred quote form. */}
      <div className="homepage-hero-layout desktop-shell relative mx-auto grid w-full min-w-0 max-w-7xl grid-cols-1 gap-1.5 px-4 py-1.5 sm:px-6 md:gap-12 md:px-6 md:py-16 lg:max-w-[1400px] lg:items-start lg:gap-14 lg:px-10 lg:py-14 xl:gap-16 xl:px-12 xl:py-16">
        {showRotatingCards ? <HomepageHeroSideRails /> : null}
        {/* Benefits, and no prices: over the page's framed photograph, or in a bar of their own where it has none. */}
        {showHeroBenefits ? <HeroBenefits journey={heroBenefitsFor} photo={homepageQuickPicks || airportsPhoto ? "airports" : design3TownHero || heroBackground ? "own" : "none"} /> : null}
        <div id="homepage-booking-intro" className="homepage-hero-copy order-1 min-w-0 text-center md:order-2 lg:order-1 lg:pt-2">
          <h1 {...(navId ? { "data-site-nav-heading": navId, tabIndex: -1 } : {})} className="font-sans text-balance text-[1.5625rem] font-semibold leading-[1.15] tracking-tight text-white md:text-[2.7rem] md:leading-[1.08] lg:text-[2.9rem] xl:text-[3.15rem] xl:leading-[1.06]">
            {heading ? (
              <span className="text-white">
                {typeof heading === "string" && headingSubject
                  ? twoWay ? <TwoWayHeadingText text={heading} subject={headingSubject} /> : <HubHeadingText text={heading} subject={headingSubject} />
                  : heading}
              </span>
            ) : (
              <>
                <span className="text-white">Belfast &amp; Dublin <span data-hero-green className="text-emerald">Airport Transfers</span></span>{" "}
                
              </>
            )}
          </h1>

          <p data-homepage-intro={intro ? undefined : true} className="mx-auto mt-1.5 max-w-xl text-pretty text-[0.9rem] leading-snug text-white/90 md:mt-5 md:text-lg md:leading-relaxed lg:mt-6 lg:text-[1.125rem]">
            <span data-intro-default>
              <FromAirportText text={introText} fromAirportText={introFromAirport} fromValue={introFromValue} keepPlaceNames={Boolean(intro)} />
            </span>
            {/* Desktop homepage (owner, 17 Nov 2026): the shorter wording; shown by desktop-home-premium.css from 1200px. */}
            {introSplit ? (
              <span data-intro-desktop hidden>
                <KeepTogether text="Pre-booked private transfers to Belfast International, George Best Belfast City and Dublin Airport, across Northern Ireland and Ireland." groups={HOMEPAGE_INTRO_KEEP} />
              </span>
            ) : null}
          </p>
          {/* Mobile Design 2 only (hidden elsewhere by CSS). */}
          <p className="hidden" data-d2-intro-sub>Pre-booked taxis at a fixed price, across all of Ireland.</p>
          {/* Mobile Design 3 only (hidden elsewhere by CSS). */}
          {/* Phones show only the first sentence (data-d3-intro-more is hidden by CSS below 768px). */}
          <p className="hidden" data-d3-intro-sub>
            {/* Homepage (owner, 29 Dec 2026): the same words, with each place name and short phrase marked as a
                group, so the white home page can keep a group on one line (src/lib/keep-together.ts). */}
            <span data-d3-intro-lead>
              {introSplit ? (
                <KeepTogether text={introLead} groups={HOMEPAGE_INTRO_KEEP} />
              ) : (
                <FromAirportText text={introLead} fromAirportText={introFromAirport} fromValue={introFromValue} keepPlaceNames />
              )}
            </span>
            {introMore ? (
              <span data-d3-intro-more>
                {" "}
                <KeepTogether text={introMore} groups={HOMEPAGE_INTRO_KEEP} />
              </span>
            ) : null}
            {/* Homepage on phones only (owner, 17 Nov 2026); mobile-home-mockup.css shows it up to 767px.
                Tablet and desktop keep the wording above. */}
            {introSplit ? (
              <span data-d3-intro-phone hidden>
                Pre-booked private transfers to Belfast International, George Best Belfast City and Dublin Airport, across Northern Ireland and Ireland.
              </span>
            ) : null}
          </p>
          <div className="hidden" data-d2-rating>
            <GoogleReviewsBadge variant="compact" />
          </div>
          {journeyLinks?.length ? (
            <nav aria-label="Other Belfast and Dublin journeys" data-journey-switch className={styles.journeyLinks}>
              {journeyLinks.map((link) => (
                <PageLink key={link.href} href={link.href} aria-label={link.label}>
                  <span className={link.shortLabel ? "hidden md:inline" : undefined}>{link.label}</span>
                  {link.shortLabel ? <span className="md:hidden">{link.shortLabel}</span> : null}
                </PageLink>
              ))}
            </nav>
          ) : null}
        </div>

        <div
          className="homepage-hero-quote order-2 min-w-0 w-full scroll-mt-20 md:order-1 md:scroll-mt-28 lg:order-2 lg:justify-self-stretch"
          id="quote"
        >
          <HeroBenefitsRow />
          <AirportQuickPicksProvider enabled={airportQuickPicks}>
          <QuoteCard
            presentation="homepage"
            homepagePolish
            homepageQuickPicks={homepageQuickPicks}
            quoteCardTitle={quoteCardTitle}
            bookingIntroduction={journey?.bookingIntroduction}
            initialEventTransfer={journey?.eventTransfer}
            initialEvent={journey?.event}
            eventChoices={eventChoices}
            initialAirportCode={journey?.airportCode ?? ""}
            initialDirection={journey?.direction ?? "to-airport"}
            initialAddressHint={journey?.addressHint ?? ""}
            initialGuidePickup={journey?.guidePickup ?? null}
            preferMinibus={journey?.preferMinibus ?? false}
            businessClassAnyRoute={journey?.businessClassAnyRoute ?? false}
            {...(restore ? {
              restoredQuote: restore.quote,
              initialJourneyIntent: restore.journeyIntent,
              initialPickupPlace: restore.pickupPlace,
              initialDropoffPlace: restore.dropoffPlace,
              initialDropoffHint: restore.dropoffHint,
            } : {})}
          />
          </AirportQuickPicksProvider>
          {homepageQuickPicks ? <HomepageMoreJourneys /> : null}
          <QuoteHelpContact />
          <div className="mt-4 flex justify-center" data-hero-reviews-badge>
            <GoogleReviewsBadge />
          </div>
          <DesktopQuoteBenefits />
        </div>
      </div>
    </section>
    </JourneyBenefitsProvider>
  );
}
