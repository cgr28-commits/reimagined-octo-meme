"use client";

import { BUSINESS_CLASS_PAGE_PUBLIC_ENABLED } from "@/lib/bespoke-public";
import { useEffect, useState } from "react";
import Image from "next/image";
import DesktopVehicleSources from "./DesktopVehicleSources";
import Link from "next/link";
import { withBasePath } from "@/lib/paths";
import DeviceBookingCta from "./DeviceBookingCta";
import SectionHeading from "./SectionHeading";
import { fetchPublicPricingConfig } from "@/lib/owner-pricing-api";
import {
  ESTATE_CUSTOMER_DESCRIPTION,
  ESTATE_CUSTOMER_NAME,
  EXECUTIVE_CUSTOMER_NAME,
  SALOON_CUSTOMER_NAME,
  MINIBUS_CUSTOMER_DESCRIPTION,
  MINIBUS_CUSTOMER_NAME,
} from "../../shared/vehicle-display";

const VEHICLE_WIDTHS = [800, 1536] as const;
const SALOON_IMAGE = withBasePath("/images/vehicles/quote-saloon.webp");
const ESTATE_IMAGE = withBasePath("/images/vehicles/quote-estate.webp");
const BUSINESS_CLASS_IMAGE = withBasePath("/images/vehicles/quote-business-class.webp");
const MINIBUS_IMAGE = withBasePath("/images/vehicles/quote-minibus.webp");

function vehicleSrcSet(ext: "avif" | "webp"): string {
  return VEHICLE_WIDTHS.map(
    (width) => `${withBasePath(`/images/vehicles/flyer-vehicle-${width}.${ext}`)} ${width}w`,
  ).join(", ");
}

const FLEET = [
  {
    id: "saloon",
    title: SALOON_CUSTOMER_NAME,
    detail: "1–4 passengers",
    image: SALOON_IMAGE,
    imageScale: 0.84,
  },
  {
    id: "estate",
    title: ESTATE_CUSTOMER_NAME,
    detail: ESTATE_CUSTOMER_DESCRIPTION,
    image: ESTATE_IMAGE,
    imageScale: 0.8,
  },
  {
    id: "executive",
    title: EXECUTIVE_CUSTOMER_NAME,
    detail: "Mercedes, BMW, Lexus or similar",
    image: BUSINESS_CLASS_IMAGE,
    imageScale: 1,
  },
  {
    id: "minibus",
    title: MINIBUS_CUSTOMER_NAME,
    detail: MINIBUS_CUSTOMER_DESCRIPTION,
    image: MINIBUS_IMAGE,
    imageScale: 1,
  },
] as const;

export default function VehiclesSection() {
  const [minibusOn, setMinibusOn] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void fetchPublicPricingConfig().then((config) => {
      if (!cancelled) setMinibusOn(config.minibus.publicEnabled === true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <section id="vehicles" className="relative scroll-mt-36 md:scroll-mt-28 py-20 sm:py-28 lg:py-32">
      <div className="absolute inset-0 bg-gradient-to-b from-navy via-navy-light/15 to-navy" />
      <div className="relative mx-auto max-w-7xl px-4 sm:px-6 desktop-shell lg:max-w-[1400px] lg:px-10 xl:px-12">
        <SectionHeading
          eyebrow="Your journey"
          title="Vehicles for your airport transfer"
          navId="vehicles"
          description={
            minibusOn
              ? "Professional private airport transfer. Choose a Saloon, Estate or similar larger vehicle, Business Class, or an 8-seater when it suits your passengers and luggage."
              : "Saloon and Estate airport transfers for up to 4 passengers, plus Business Class and an 8-seater when available. Enter your passengers and luggage to see the vehicles offered for your journey."
          }
        />

        {minibusOn ? (
          <div className="mt-12 space-y-6 lg:mt-16">
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4" data-public-vehicle-fleet>
              {FLEET.map((vehicle) => (
                <div
                  key={vehicle.id}
                  data-fleet-vehicle={vehicle.id}
                  className="rounded-2xl border border-white/12 bg-white/[0.04] px-4 py-5 text-center"
                >
                  <div className="relative mx-auto aspect-[2/1] w-full max-w-[280px] bg-transparent">
                    <picture className="contents">
                      <DesktopVehicleSources vehicle={vehicle.id} sizes="(min-width: 1440px) 320px, 24vw" />
                      <source
                        srcSet={vehicle.image.replace(/\.webp$/, "-transparent.webp")}
                        type="image/webp"
                      />
                      <Image
                        src={vehicle.image.replace(/\.webp$/, "-transparent.webp")}
                        alt={`${vehicle.title} airport transfer vehicle`}
                        fill
                        sizes="280px"
                        className="object-contain object-center p-3"
                        style={vehicle.imageScale === 1 ? undefined : { transform: `scale(${vehicle.imageScale})` }}
                      />
                    </picture>
                  </div>
                  <p className="mt-3 text-lg font-bold text-white">{vehicle.title}</p>
                  <p className="mt-1 text-sm text-white/65">{vehicle.detail}</p>
                  {vehicle.id === "executive" ? (
                    <Link
                      href="/transfers/business-class-dublin-airport/"
                      className="mt-2 inline-block text-sm font-semibold text-emerald hover:text-emerald-light"
                    >
                      Business Class Dublin Airport transfers
                    </Link>
                  ) : null}
                  {vehicle.id === "executive" && BUSINESS_CLASS_PAGE_PUBLIC_ENABLED ? (
                    <Link
                      href="/business-class/"
                      className="mt-1 block text-sm font-semibold text-emerald hover:text-emerald-light"
                    >
                      Executive transfers across Belfast and Northern Ireland
                    </Link>
                  ) : null}
                  {vehicle.id === "minibus" ? (
                    <Link
                      href="/transfers/7-seater-airport-transfers-belfast/"
                      className="mt-2 inline-block text-sm font-semibold text-emerald hover:text-emerald-light"
                    >
                      8-seater airport transfers
                    </Link>
                  ) : null}
                </div>
              ))}
            </div>
            <DeviceBookingCta
              whatsappMessage="Hi, I'd like a quote for an airport transfer."
              mobileLabel="Get a quote on WhatsApp"
              desktopLabel="Get a fixed quote"
              className="inline-flex items-center gap-2 rounded-full bg-emerald px-6 py-3 text-sm font-semibold text-navy transition-all hover:bg-emerald-light hover:shadow-lg hover:shadow-emerald/25"
            />
          </div>
        ) : (
          <div className="mt-12 grid items-center gap-10 lg:mt-16 lg:grid-cols-2 lg:gap-16">
            <div className="relative aspect-[16/10] overflow-hidden rounded-2xl border border-white/10 shadow-2xl shadow-black/30">
              <picture>
                <source
                  type="image/avif"
                  srcSet={vehicleSrcSet("avif")}
                  sizes="(max-width: 1024px) 100vw, 50vw"
                />
                <source
                  type="image/webp"
                  srcSet={vehicleSrcSet("webp")}
                  sizes="(max-width: 1024px) 100vw, 50vw"
                />
                <img
                  src={withBasePath("/images/vehicles/flyer-vehicle.jpg")}
                  alt="Estate car with open boot and suitcases ready for an airport transfer"
                  width={1536}
                  height={1024}
                  sizes="(max-width: 1024px) 100vw, 50vw"
                  loading="lazy"
                  decoding="async"
                  className="h-full w-full object-cover"
                />
              </picture>
              <div className="absolute inset-0 bg-gradient-to-t from-navy/50 via-transparent to-transparent" />
            </div>

            <div className="space-y-5">
              <div className="rounded-2xl border border-emerald/30 bg-emerald/10 px-5 py-5">
                <p className="text-xs font-semibold uppercase tracking-wider text-emerald">
                  Saloon &amp; Estate: up to 4 · Business Class: up to 3
                </p>
                <p className="mt-1 text-xl font-bold text-white">Saloon, Estate &amp; Business Class</p>
                <p className="mt-2 text-sm leading-relaxed text-white/70">
                  Instant quote where eligible. You choose among the vehicles that suit your
                  passengers and luggage. Business Class is a premium executive vehicle, available on
                  request and subject to confirmation. Airport pickups in Business Class
                  include Meet &amp; Greet, a name board, luggage assistance, barrier and parking,
                  bottled water and phone charging.
                </p>
                <p className="mt-3 text-sm leading-relaxed text-white/70">
                  Travelling to or from Dublin Airport? Read about{" "}
                  <Link
                    href="/transfers/business-class-dublin-airport/"
                    className="font-semibold text-emerald hover:text-emerald-light"
                  >
                    Business Class Dublin Airport transfers
                  </Link>
                  .
                </p>
              </div>

              <DeviceBookingCta
                whatsappMessage="Hi, I'd like a quote for an airport transfer."
                mobileLabel="Get a quote on WhatsApp"
                desktopLabel="Get a fixed quote"
                className="inline-flex items-center gap-2 rounded-full bg-emerald px-6 py-3 text-sm font-semibold text-navy transition-all hover:bg-emerald-light hover:shadow-lg hover:shadow-emerald/25"
              />
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
