"use client";

import { useEffect, useState } from "react";
import { resolveWorkerBaseUrl } from "@/lib/worker-api";

/**
 * One source of Google review numbers for the whole website (owner, 12 Dec 2026).
 *
 * - Source: the Worker's GET /google-reviews/summary. The Worker refreshes it from Google about
 *   once a day and keeps the last good numbers in KV (bad data from Google never replaces them).
 * - Fallback: the last numbers this browser successfully retrieved (localStorage).
 * - If neither is available the count and rating are left out — never a hard-coded number.
 *
 * Fetched at most once per page load, however many badges are on the page.
 */
export type GoogleReviewSummary = { rating?: string; count?: number };

const STORAGE_KEY = "matni-google-review-summary";
let inflight: Promise<GoogleReviewSummary | null> | null = null;

export function parseGoogleReviewSummary(data: unknown): GoogleReviewSummary | null {
  if (!data || typeof data !== "object") return null;
  const { rating, count } = data as { rating?: unknown; count?: unknown };
  const out: GoogleReviewSummary = {};
  if (typeof rating === "number" && rating >= 1 && rating <= 5) out.rating = rating.toFixed(1);
  else if (typeof rating === "string" && /^[1-5]\.\d$/.test(rating)) out.rating = rating;
  if (typeof count === "number" && Number.isInteger(count) && count > 0) out.count = count;
  return out.rating || out.count ? out : null;
}

function readSaved(): GoogleReviewSummary | null {
  try {
    return parseGoogleReviewSummary(JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null"));
  } catch {
    return null;
  }
}

function save(summary: GoogleReviewSummary): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(summary));
  } catch {
    // Storage blocked (private mode): the live numbers still show for this visit.
  }
}

function fetchLive(): Promise<GoogleReviewSummary | null> {
  if (!inflight) {
    inflight = fetch(`${resolveWorkerBaseUrl()}/google-reviews/summary`, { headers: { Accept: "application/json" } })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        const summary = parseGoogleReviewSummary(data);
        if (summary) save(summary);
        return summary;
      })
      .catch(() => null);
  }
  return inflight;
}

/** Live Google rating and count; empty until known. */
export function useGoogleReviewSummary(): GoogleReviewSummary {
  const [summary, setSummary] = useState<GoogleReviewSummary>({});
  useEffect(() => {
    let cancelled = false;
    const saved = readSaved();
    if (saved) setSummary(saved);
    void fetchLive().then((live) => {
      if (!cancelled && live) setSummary(live);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return summary;
}

/** Screen-reader label that only states the numbers we actually have. */
export function googleReviewsAriaLabel({ rating, count }: GoogleReviewSummary, suffix = ""): string {
  const parts = [rating ? `Rated ${rating} out of 5 on Google` : "Our Google reviews", count ? `from ${count} reviews` : ""];
  return `${parts.filter(Boolean).join(" ")}${suffix}`;
}
