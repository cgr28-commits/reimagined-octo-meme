"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ComponentProps } from "react";
import { isLightLoadingPath } from "@/lib/light-loading-pages";

/**
 * next/link, except on the pages in src/lib/light-loading-pages.ts, where the linked page is not fetched
 * ahead of the tap. On every other page it passes everything through untouched.
 */
export default function PageLink({ prefetch, ...rest }: ComponentProps<typeof Link>) {
  const pathname = usePathname();
  return <Link {...rest} prefetch={isLightLoadingPath(pathname) ? false : prefetch} />;
}
