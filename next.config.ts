import type { NextConfig } from "next";
import { transferLegacyRedirectEntries } from "./src/lib/transfer-legacy-redirects.mjs";

const isGithubPages = process.env.GITHUB_PAGES === "true";

const vcardHeaders = [
  { key: "Content-Type", value: "text/vcard; charset=utf-8" },
  {
    key: "Content-Disposition",
    value: 'inline; filename="My-Airport-Taxi-NI.vcf"',
  },
  { key: "Cache-Control", value: "public, max-age=300" },
];

const nextConfig: NextConfig = {
  ...(isGithubPages ? { output: "export" as const } : {}),
  basePath: "",
  trailingSlash: isGithubPages,
  env: {
    NEXT_PUBLIC_BASE_PATH: "",
    // Smart Journey owner dashboard: always baked in ("" unless a build sets it to "1"), so
    // production builds drop the dashboard code completely instead of checking at run time.
    NEXT_PUBLIC_SMART_JOURNEY_DASHBOARD: process.env.NEXT_PUBLIC_SMART_JOURNEY_DASHBOARD === "1" ? "1" : "",
    // Social Media Centre owner panel: same rule, so production builds leave it out completely.
    NEXT_PUBLIC_SOCIAL_CENTRE_DASHBOARD: process.env.NEXT_PUBLIC_SOCIAL_CENTRE_DASHBOARD === "1" ? "1" : "",
  },
  images: {
    unoptimized: isGithubPages,
    remotePatterns: [
      {
        protocol: "https",
        hostname: "images.unsplash.com",
      },
    ],
  },
  async redirects() {
    if (isGithubPages) {
      return [];
    }
    return transferLegacyRedirectEntries();
  },
  async headers() {
    if (isGithubPages) {
      return [];
    }
    return [
      {
        source: "/My-Airport-Taxi-NI.vcf",
        headers: vcardHeaders,
      },
      {
        source: "/my-airport-taxi-ni.vcf",
        headers: vcardHeaders,
      },
    ];
  },
};

export default nextConfig;
