import type { Metadata, Viewport } from "next";
import { Cormorant_Garamond, Manrope } from "next/font/google";
import Script from "next/script";
import { preconnect } from "react-dom";
import "./globals.css";
import "./seasonal-christmas.css";
import "./mobile-home-mockup.css";
import "./desktop-home-premium.css";
import "./desktop-home-twocolumn.css";
import "./hero-more-photo.css";
import "./tablet-d3-brand.css";
import "./mobile-quote-results-compact.css";
import "./private-transfer-quote.css";
import "./vehicle-choice.css";
import "./website-fare-comparison.css";
import "./saved-quote-offer.css";
import { CHRISTMAS_DECORATIONS } from "@/lib/seasonal";
import PreventHorizontalScroll from "@/components/PreventHorizontalScroll";
import CookieConsent from "@/components/CookieConsent";
import PromoPopup from "@/components/PromoPopup";
import ChristmasWelcome from "@/components/ChristmasWelcome";
import GoogleAdsTag from "@/components/GoogleAdsTag";
import AdsAttributionCapture from "@/components/AdsAttributionCapture";
import AdFraudMonitor from "@/components/AdFraudMonitor";
import SiteHashScroll from "@/components/SiteHashScroll";
import WhatsAppQrFloating from "@/components/WhatsAppQrLauncher";
import SiteOfflineGate from "@/components/SiteOfflineGate";
import { SITE, SITE_OFFLINE, SITE_PUBLIC_SEO_DESCRIPTION } from "@/lib/data";
import {
  arePublicLivePricesEnabled,
  getPublicUnapprovedPriceLabel,
} from "@/lib/pricing-config";
import { getGoogleAdsConfig } from "@/lib/google-ads";
import { absoluteSiteUrl } from "@/lib/paths";
import { resolveWorkerBaseUrl } from "@/lib/worker-api";
import { getLocalBusinessJsonLd, getWebSiteJsonLd } from "@/lib/structured-data";
import { PAGE_RECOVERY_SCRIPT } from "@/lib/page-recovery";
import { TIP_TOKEN_STRIP_SCRIPT } from "../../shared/journey-tip";
import { TAP_TIP_TOKEN_STRIP_SCRIPT } from "../../shared/tap-page";

const manrope = Manrope({
  subsets: ["latin"],
  variable: "--font-manrope",
  display: "swap",
});

const cormorant = Cormorant_Garamond({
  subsets: ["latin"],
  weight: ["500", "600", "700"],
  // Upright faces only. The italic face is used on one page (Business Class), which loads its own in
  // src/app/business-class/page.tsx. Listed here it was preloaded on every page of the site (23 Dec 2026).
  // Any other page that sets Cormorant in italic must load the italic face the same way.
  style: ["normal"],
  variable: "--font-cormorant",
  display: "swap",
});

const offlineActive = SITE_OFFLINE.enabled && Date.parse(SITE_OFFLINE.until) > Date.now();

const livePrices = arePublicLivePricesEnabled();
const description = offlineActive
  ? `${SITE.name} is temporarily offline. WhatsApp @${SITE.whatsappUsername} for bookings.`
  : livePrices
    ? SITE_PUBLIC_SEO_DESCRIPTION
    : `${SITE_PUBLIC_SEO_DESCRIPTION} ${getPublicUnapprovedPriceLabel()} — request a quote online.`;

const ogImage = {
  url: absoluteSiteUrl("/og-image-square.png?v=20261113b"),
  width: 1200,
  height: 1200,
  alt: `${SITE.name} — Premium Airport Transfers`,
};

/** Navy browser bar (iPhone Safari status bar and tab tint), matching the site header. */
export const viewport: Viewport = {
  themeColor: "#071C38",
};

export const metadata: Metadata = {
  metadataBase: new URL(SITE.url),
  title: offlineActive
    ? `${SITE.name} | Temporarily offline`
    : `${SITE.name} | Airport Transfers`,
  description,
  robots: offlineActive
    ? {
        index: false,
        follow: false,
        googleBot: {
          index: false,
          follow: false,
        },
      }
    : {
        index: true,
        follow: true,
        googleBot: {
          index: true,
          follow: true,
        },
      },
  keywords: [
    "airport taxi",
    "Belfast airport transfer",
    "Belfast City Airport taxi",
    "Belfast International Airport transfer",
    "Northern Ireland taxi",
    "Dublin airport taxi",
    "airport shuttle NI",
    "chauffeur Belfast",
    "executive private hire NI",
  ],
  openGraph: {
    title: SITE.name,
    description,
    type: "website",
    locale: "en_GB",
    url: SITE.url,
    siteName: SITE.name,
    images: [ogImage],
  },
  // No site-wide twitter:title/description: X falls back to each page's own
  // og:title/og:description, so shared links preview the actual page.
  twitter: {
    card: "summary_large_image",
    images: [ogImage.url],
  },
  // Navy circle brand mark (white car + green plane). ?v= busts sticky crawler/browser caches.
  icons: {
    icon: [
      { url: absoluteSiteUrl("/favicon.ico?v=20260811navy"), sizes: "any" },
      {
        url: absoluteSiteUrl("/favicon-32.png?v=20260811navy"),
        type: "image/png",
        sizes: "32x32",
      },
      {
        url: absoluteSiteUrl("/favicon.png?v=20260811navy"),
        type: "image/png",
        sizes: "256x256",
      },
      {
        url: absoluteSiteUrl("/icon.png?v=20260811navy"),
        type: "image/png",
        sizes: "512x512",
      },
    ],
    apple: absoluteSiteUrl("/icon.png?v=20260811navy"),
    shortcut: absoluteSiteUrl("/favicon.ico?v=20260811navy"),
  },
};

/** The booking API's origin when it is a separate secure host; null when it shares the site's own. */
function bookingApiOrigin(): string | null {
  try {
    const api = new URL(resolveWorkerBaseUrl());
    if (api.protocol !== "https:" || api.origin === new URL(SITE.url).origin) return null;
    return api.origin;
  } catch {
    return null;
  }
}

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const structuredData = [getWebSiteJsonLd(), getLocalBusinessJsonLd()];

  const googleAdsConfig = getGoogleAdsConfig();

  // Open the connection to the booking API while the page loads, so its first answers (booking notice,
  // review count, quote settings) are not held up by connection set-up (23 Dec 2026).
  const apiOrigin = bookingApiOrigin();
  if (apiOrigin) preconnect(apiOrigin, { crossOrigin: "anonymous" });

  return (
    <html lang="en-GB" className={`${manrope.variable} ${cormorant.variable}`} suppressHydrationWarning>
<head>
        {/* First in <head>, so it hears about any page file that fails to load. See src/lib/page-recovery.ts. */}
        <script id="matni-page-recovery-script" dangerouslySetInnerHTML={{ __html: PAGE_RECOVERY_SCRIPT }} />
        {/* Runs before the page is first painted, so phones never flash the previous design. */}
        <script id="matni-mobile-design" dangerouslySetInnerHTML={{ __html: `try{var k="matni-mobile-design",live=/myairporttaxini\.co\.uk$/i.test(location.hostname),q=new URLSearchParams(location.search).get("mobile");if(q==="classic"||q==="d3"||(!live&&q==="light"))localStorage.setItem(k,q);var m=localStorage.getItem(k);if(m!=="classic"&&(live||m!=="light"))m="d3";if(m!=="classic"&&window.CSS&&CSS.supports("color","color-mix(in oklab, red, red)")&&CSS.supports("selector(:has(a))")){var d=document.documentElement,mq=window.matchMedia("(max-width: 1199.98px)"),on=function(){if(mq.matches){if(!d.hasAttribute("data-mobile-light"))d.setAttribute("data-mobile-light","");if(m==="d3"&&!d.hasAttribute("data-mobile-d3"))d.setAttribute("data-mobile-d3","")}else{if(d.hasAttribute("data-mobile-light"))d.removeAttribute("data-mobile-light");if(d.hasAttribute("data-mobile-d3"))d.removeAttribute("data-mobile-d3")}};on();if(mq.addEventListener)mq.addEventListener("change",on);new MutationObserver(on).observe(d,{attributes:true,attributeFilter:["data-mobile-light","data-mobile-d3"]})}}catch(e){}` }} />
      </head>
      <body className="overflow-x-clip antialiased">
        {/* Seasonal switch: src/lib/seasonal.ts. seasonal-christmas.css keys off this marker. */}
        {CHRISTMAS_DECORATIONS.enabled ? <span data-seasonal-christmas hidden /> : null}
        {/* Mobile Design 3 is the default on phones and tablets (below 1200px); the switch script is in <head>. The
            existing tablet layout and 1200px+ is the desktop design. The switch follows window resizes.
            ?mobile=classic switches back to the previous mobile design on this browser; ?mobile=d3 returns.
            ?mobile=light (Design 2 preview) is only available away from the live domain.
            Browsers without :has()/color-mix() keep the previous mobile design. */}
        <Script id="strip-tip-token" strategy="beforeInteractive">
          {TIP_TOKEN_STRIP_SCRIPT}
        </Script>
        <Script id="strip-tap-tip-token" strategy="beforeInteractive">
          {TAP_TIP_TOKEN_STRIP_SCRIPT}
        </Script>
        <Script id="matni-landing-click-id" strategy="beforeInteractive">
          {`try{if(!window.__matniLandingSearch&&typeof window.location.search==="string"&&window.location.search.length>1){window.__matniLandingSearch=window.location.search}}catch(e){}`}
        </Script>
        {googleAdsConfig.tagEnabled ? (
          <Script id="google-consent-default" strategy="beforeInteractive">
            {`
              window.dataLayer = window.dataLayer || [];
              function gtag(){dataLayer.push(arguments);}
              gtag('consent', 'default', {
                ad_storage: 'denied',
                ad_user_data: 'denied',
                ad_personalization: 'denied',
                analytics_storage: 'denied',
                wait_for_update: 500
              });
            `}
          </Script>
        ) : null}
        {structuredData.map((schema, index) => (
          <script
            key={Array.isArray(schema["@type"]) ? schema["@type"].join("-") : schema["@type"] ?? index}
            type="application/ld+json"
            dangerouslySetInnerHTML={{ __html: JSON.stringify(schema) }}
          />
        ))}
        <SiteOfflineGate>
          <div className="relative w-full max-w-full overflow-x-clip">
            {children}
          </div>
          {/* Outside the overflow clip so position:fixed is viewport-relative on mobile */}
          <GoogleAdsTag />
          <AdsAttributionCapture />
          <AdFraudMonitor />
          <SiteHashScroll />
          <WhatsAppQrFloating />
          <CookieConsent />
          <PromoPopup />
          <ChristmasWelcome />
        </SiteOfflineGate>
        <PreventHorizontalScroll />
      </body>
    </html>
  );
}
