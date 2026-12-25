import Link from "next/link";
import { AIRPORTS } from "@/lib/data";
import {
  COVERAGE_DESCRIPTION,
  COVERAGE_HEADING,
  COVERAGE_ROI_NOTE,
  COVERAGE_TOTAL,
  NI_COVERAGE,
  ROI_COVERAGE,
} from "@/lib/homepage-coverage";
import CoverageGroup from "./CoverageGroup";
import SectionHeading from "./SectionHeading";

export default function AreasSection() {
  return (
    <section id="areas" className="relative scroll-mt-36 md:scroll-mt-28 py-20">
      <div className="absolute inset-0 bg-navy-dark" />
      <div className="absolute inset-0 opacity-20">
        <div className="h-full w-full bg-[radial-gradient(ellipse_at_center,_var(--color-emerald)_0%,_transparent_70%)]" />
      </div>

      <div className="relative mx-auto max-w-7xl px-4 sm:px-6 desktop-shell lg:max-w-[1400px] lg:px-10 xl:px-12">
        <div className="lg:flex lg:items-end lg:justify-between lg:gap-12">
          <SectionHeading
            align="left"
            eyebrow="Areas We Cover"
            title={COVERAGE_HEADING}
            navId="areas"
            description={COVERAGE_DESCRIPTION}
          />

          <div className="mt-8 flex flex-wrap gap-4 lg:mt-0 lg:shrink-0 lg:flex-nowrap">
            <div className="rounded-xl border border-white/10 bg-white/5 px-5 py-4">
              <p className="text-2xl font-bold text-emerald">{COVERAGE_TOTAL}</p>
              <p className="text-sm text-white/50">Towns &amp; Cities</p>
            </div>
            <div className="rounded-xl border border-white/10 bg-white/5 px-5 py-4">
              <p className="text-2xl font-bold text-emerald">{AIRPORTS.length}</p>
              <p className="text-sm text-white/50">Major Airports</p>
            </div>
            <div className="rounded-xl border border-white/10 bg-white/5 px-5 py-4">
              <p className="text-2xl font-bold text-emerald">24/7</p>
              <p className="text-sm text-white/50">Book online</p>
            </div>
          </div>
        </div>

        <div className="mt-8 grid gap-4 lg:mt-10 lg:grid-cols-12 lg:gap-6">
          <CoverageGroup
            title="Northern Ireland"
            note="Choose your town for local airport transfer details."
            locations={NI_COVERAGE}
            columnsClass="md:grid-cols-4 lg:grid-cols-3 xl:grid-cols-4"
            className="lg:col-span-7"
          />
          <CoverageGroup
            title="Republic of Ireland"
            note={COVERAGE_ROI_NOTE}
            locations={ROI_COVERAGE}
            columnsClass="md:grid-cols-4 lg:grid-cols-2 xl:grid-cols-3"
            className="lg:col-span-5"
          />
        </div>
        <p className="mt-5 text-sm text-white/55">
          <Link href="/locations/" className="text-emerald hover:text-emerald-light">
            View airport taxi towns
          </Link>
          {" · "}
          <Link
            href="/belfast-cruise-terminal-transfers/"
            className="text-emerald hover:text-emerald-light"
          >
            Belfast cruise terminal transfers
          </Link>
        </p>
      </div>
    </section>
  );
}
