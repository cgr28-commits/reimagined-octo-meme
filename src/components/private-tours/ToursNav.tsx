"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";

const TABS = [
  { href: "/tours/", label: "All tours", match: /^\/private-tours\/(?!attractions|plan|cruise-excursions|owner)/ },
  { href: "/private-tours/attractions/", label: "Places", match: /^\/private-tours\/attractions/ },
  { href: "/private-tours/plan/", label: "Plan your day", match: /^\/private-tours\/plan/ },
  { href: "/private-tours/cruise-excursions/", label: "Cruise guests", match: /^\/private-tours\/cruise-excursions/ },
];

/** Tours bar under the main site header: the way back to the main website, then the four parts of the tours section. */
export default function ToursNav() {
  const path = `${usePathname() || ""}/`.replace(/\/+$/, "/");
  return (
    <div className="pt-top">
      <div className="pt-top-in">
        <p className="pt-back">
          <Link href="/"><span aria-hidden="true">← </span>Main website</Link>
          <Link href="/airports/">Airport transfers</Link>
        </p>
        <nav aria-label="Private Tours">
          {TABS.map((t) => <Link key={t.href} href={t.href} aria-current={t.match.test(path) ? "page" : undefined}>{t.label}</Link>)}
        </nav>
      </div>
    </div>
  );
}
