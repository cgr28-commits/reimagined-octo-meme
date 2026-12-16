/**
 * Shared booking-form navigation: scroll + focus after step/CTA changes.
 * Measures the live fixed header — does not rely on URL hash alone.
 *
 * Quote stages use stable ids:
 * - #journey-type-selector
 * - #passenger-luggage-section
 * - #quote-route-summary
 */

import {
  cancelCompetingScrollJobs,
  getScrollJobGeneration,
  isScrollJobGenerationCurrent,
  trackScrollJob,
} from "@/lib/scroll-jobs";

export type BookingNavTargetId =
  | "quote"
  | "step1-journey-details"
  | "step2-travel-details"
  | "step3-customer-details"
  | "journey-type-selector"
  | "passenger-luggage-section"
  | "quote-route-summary"
  | "quote-results-summary"
  | "quote-price-summary"
  | "quote-step1-next"
  | "quote-step2-next"
  | "quote-availability-confirmation"
  | "bookingRequestResult"
  | "step2-journey-summary"
  | "step2-flight-details"
  | "quote-section-addresses"
  | "quote-section-schedule"
  | "quote-book-now-anchor";

export type QuoteStepNavTarget = 1 | 2 | 3;

/** Keep section tops ~12–16px below the fixed header. */
export const HEADER_CLEARANCE_PX = 16;
const LONG_JUMP_PX = 900;
const RESULTS_CORRECTION_MS = 150;
const RESULTS_CORRECTION_TOLERANCE_PX = 4;

export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined") return true;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Live fixed-header element (main site chrome). */
export function getFixedHeaderElement(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const header = document.querySelector("header.fixed, header[class*='fixed']");
  return header instanceof HTMLElement ? header : null;
}

/** Bottom edge of the fixed header in viewport coordinates. */
export function getHeaderBottomPx(): number {
  const header = getFixedHeaderElement();
  if (header) {
    return Math.round(header.getBoundingClientRect().bottom);
  }
  // No site chrome (e.g. manage-booking) — do not invent a phantom offset.
  return 0;
}

/** Legacy offset helper — header height + clearance. */
export function getFixedHeaderOffsetPx(): number {
  if (typeof document === "undefined") return 144;
  const header = getFixedHeaderElement();
  if (!header) return HEADER_CLEARANCE_PX;
  const height = header.getBoundingClientRect().height;
  return Math.max(HEADER_CLEARANCE_PX, Math.round(height + HEADER_CLEARANCE_PX));
}

export function resolveBookingNavElement(
  target: BookingNavTargetId | HTMLElement | string | null | undefined,
): HTMLElement | null {
  if (typeof document === "undefined" || target == null) return null;
  if (typeof target !== "string") return target;
  return document.getElementById(target);
}

function scrollBehaviorForDistance(distancePx: number): ScrollBehavior {
  if (prefersReducedMotion()) return "auto";
  if (distancePx >= LONG_JUMP_PX) return "auto";
  return "smooth";
}

/**
 * Precise Y so the target top sits `clearancePx` below the header bottom.
 * Formula: scrollY + target.getBoundingClientRect().top - (headerBottom + clearance)
 */
export function computeScrollTopBelowHeader(
  element: HTMLElement,
  clearancePx: number = HEADER_CLEARANCE_PX,
): number {
  const headerBottom = getHeaderBottomPx();
  const top = element.getBoundingClientRect().top;
  return Math.max(0, Math.round(window.scrollY + top - (headerBottom + clearancePx)));
}

function focusHeadingIn(element: HTMLElement): void {
  const heading =
    element.matches("h1,h2,h3,h4,[data-booking-nav-heading],[data-site-nav-heading]")
      ? element
      : element.querySelector<HTMLElement>(
          "h1,h2,h3,[data-booking-nav-heading],[data-site-nav-heading]",
        );
  if (!heading) return;
  if (!heading.hasAttribute("tabindex")) {
    heading.tabIndex = -1;
  }
  try {
    heading.focus({ preventScroll: true });
  } catch {
    heading.focus();
  }
}

/**
 * Scroll a booking target into view using the measured header bottom + clearance.
 */
export function scrollBookingTargetIntoView(
  target: BookingNavTargetId | HTMLElement | string | null | undefined,
  options?: {
    focusHeading?: boolean;
    behavior?: ScrollBehavior;
    clearancePx?: number;
  },
): void {
  const element = resolveBookingNavElement(target);
  if (!element || typeof window === "undefined") return;

  const clearancePx = options?.clearancePx ?? HEADER_CLEARANCE_PX;
  const nextTop = computeScrollTopBelowHeader(element, clearancePx);
  const distance = Math.abs(window.scrollY - nextTop);
  const behavior = options?.behavior ?? scrollBehaviorForDistance(distance);

  window.scrollTo({ top: nextTop, behavior });

  if (options?.focusHeading) {
    focusHeadingIn(element);
  }
}

/**
 * After React commits, scroll (and optionally focus) the target.
 * Cancel the returned cleanup if another navigation supersedes this one.
 *
 * Pass `correctAfterMs` after large DOM swaps (step change / success card) so
 * iOS layout settle / document-height collapse cannot leave the user mid-page.
 */
export function scheduleBookingNavAfterRender(
  target: BookingNavTargetId | HTMLElement | string | null | undefined,
  options?: {
    focusHeading?: boolean;
    behavior?: ScrollBehavior;
    clearancePx?: number;
    /** Re-measure and correct if layout shifted after the first scroll. */
    correctAfterMs?: number;
    /**
     * Scroll in this turn when the target is already in the DOM (e.g. after
     * flushSync). Skips the two-frame wait so the tap does not feel frozen.
     */
    immediate?: boolean;
  },
): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }

  const generation = getScrollJobGeneration();
  let cancelled = false;
  let raf1 = 0;
  let raf2 = 0;
  let correctionTimer = 0;
  const clearancePx = options?.clearancePx ?? HEADER_CLEARANCE_PX;

  const apply = (behavior?: ScrollBehavior) => {
    scrollBookingTargetIntoView(target, {
      focusHeading: options?.focusHeading,
      behavior,
      clearancePx,
    });
  };

  const scheduleCorrection = () => {
    const correctAfterMs = options?.correctAfterMs;
    if (correctAfterMs == null || correctAfterMs <= 0) return;
    correctionTimer = window.setTimeout(() => {
      if (cancelled || !isScrollJobGenerationCurrent(generation)) return;
      const element = resolveBookingNavElement(target);
      if (!element) return;
      const desired = computeScrollTopBelowHeader(element, clearancePx);
      if (Math.abs(window.scrollY - desired) > RESULTS_CORRECTION_TOLERANCE_PX) {
        window.scrollTo({ top: desired, behavior: "auto" });
      }
    }, correctAfterMs);
  };

  const applyNow = (behavior?: ScrollBehavior) => {
    if (cancelled || !isScrollJobGenerationCurrent(generation)) return;
    apply(behavior);
    scheduleCorrection();
  };

  if (options?.immediate && resolveBookingNavElement(target)) {
    applyNow(options?.behavior);
  } else {
    raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(() => {
        applyNow(options?.behavior);
      });
    });
  }

  const cancel = () => {
    cancelled = true;
    if (raf1) window.cancelAnimationFrame(raf1);
    if (raf2) window.cancelAnimationFrame(raf2);
    if (correctionTimer) window.clearTimeout(correctionTimer);
  };
  return trackScrollJob(cancel);
}

/**
 * Guided quote-flow scroll: cancel any in-flight scroll job, then scroll once.
 * Use for every deliberate A2A/booking stage transition so effects cannot fight.
 */
export function scrollQuoteStage(
  target: BookingNavTargetId | HTMLElement | string | null | undefined,
  options?: {
    focusHeading?: boolean;
    behavior?: ScrollBehavior;
    clearancePx?: number;
    correctAfterMs?: number;
    immediate?: boolean;
  },
): () => void {
  cancelCompetingScrollJobs();
  if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
    document.activeElement.blur();
  }
  return scheduleBookingNavAfterRender(target, {
    focusHeading: options?.focusHeading ?? true,
    correctAfterMs: options?.correctAfterMs ?? 150,
    behavior: options?.behavior,
    clearancePx: options?.clearancePx,
    immediate: options?.immediate,
  });
}

/**
 * After iPhone time picker Done/blur: land on the next booking block
 * (flight number when shown, otherwise YOUR JOURNEY) without covering
 * "Continue to your details".
 *
 * Aligns the target under the sticky header, then clamps so
 * `#quote-step2-next` (Back + Continue) stays fully visible. Does not focus
 * headings — iOS focus scrolling was overshooting past the CTA.
 */
export function scrollJourneySummaryAfterTimeConfirm(
  summary: BookingNavTargetId | HTMLElement | string | null | undefined,
  continueCta: BookingNavTargetId | HTMLElement | string | null | undefined = "quote-step2-next",
): () => void {
  // Reuse the controlled glide even for long movements after the native picker closes.
  return scheduleBookTransferGlide(summary, {
    computeScrollTop: (summaryEl) => {
      const clearancePx = HEADER_CLEARANCE_PX;
      let nextTop = computeScrollTopBelowHeader(summaryEl, clearancePx);

      const ctaEl = resolveBookingNavElement(continueCta);
      if (ctaEl) {
        const viewportHeight =
          window.visualViewport?.height != null
            ? Math.round(window.visualViewport.height + (window.visualViewport.offsetTop ?? 0))
            : window.innerHeight;
        const bottomPad = 16;
        const ctaRect = ctaEl.getBoundingClientRect();
        const ctaBottomDoc = window.scrollY + ctaRect.bottom;
        // Do not scroll so far that Continue sits below the fold.
        const maxKeepCtaInView = Math.max(0, Math.round(ctaBottomDoc - viewportHeight + bottomPad));
        // Do not scroll so far that Continue is covered by the sticky header.
        const headerBottom = getHeaderBottomPx();
        const ctaTopDoc = window.scrollY + ctaRect.top;
        const maxKeepCtaBelowHeader = Math.max(
          0,
          Math.round(ctaTopDoc - (headerBottom + clearancePx)),
        );
        nextTop = Math.min(nextTop, maxKeepCtaInView, maxKeepCtaBelowHeader);
      }

      return Math.max(0, nextTop);
    },
  });
}

/**
 * Mobile Express free-area acknowledgement → reveal Book Now with a short, calm scroll.
 *
 * Only scrolls by the amount the Book Now CTA is still below the fold — does not
 * centre the page (that felt like “too high”). One smooth move, plus a single
 * quiet correction if iOS undoes it; no multi-retry judder.
 */
export function scheduleScrollToBookNowAfterExpressAck(): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }

  const generation = getScrollJobGeneration();
  let cancelled = false;
  let raf2 = 0;
  let correctTimer = 0;

  const resolveCta = (): HTMLElement | null => {
    const buttons = document.querySelectorAll<HTMLElement>("#quote-book-now-button");
    for (const button of buttons) {
      if (button.getClientRects().length > 0) return button;
    }
    const sections = document.querySelectorAll<HTMLElement>("#quote-step1-next");
    for (const section of sections) {
      if (section.getClientRects().length > 0) return section;
    }
    return null;
  };

  /** Pixels the CTA still sits below the comfortable bottom of the viewport. */
  const overflowBelowFoldPx = (element: HTMLElement): number => {
    const rect = element.getBoundingClientRect();
    const bottomGap = Math.max(20, 12 + (window.visualViewport?.offsetTop ?? 0));
    const comfortableBottom = window.innerHeight - bottomGap;
    return Math.round(rect.bottom - comfortableBottom);
  };

  const revealBookNow = (behavior: ScrollBehavior): boolean => {
    const element = resolveCta();
    if (!element) return false;

    const overflow = overflowBelowFoldPx(element);
    // Already fully visible with a little breathing room — do nothing.
    if (overflow <= 8) return false;

    const html = document.documentElement;
    const prevAnchor = html.style.overflowAnchor;
    html.style.overflowAnchor = "none";

    // Minimal move: only as far as needed to bring Book Now onto the screen.
    window.scrollBy({ top: overflow + 12, behavior });

    window.setTimeout(() => {
      html.style.overflowAnchor = prevAnchor;
    }, 400);

    return true;
  };

  const active = document.activeElement;
  if (active instanceof HTMLElement) {
    active.blur();
  }

  const behavior: ScrollBehavior = prefersReducedMotion() ? "auto" : "smooth";

  const raf1 = window.requestAnimationFrame(() => {
    raf2 = window.requestAnimationFrame(() => {
      if (cancelled || !isScrollJobGenerationCurrent(generation)) return;
      revealBookNow(behavior);

      // One delayed correction only — avoids the judder from stacked smooth scrolls.
      correctTimer = window.setTimeout(() => {
        if (cancelled || !isScrollJobGenerationCurrent(generation)) return;
        const element = resolveCta();
        if (!element) return;
        if (overflowBelowFoldPx(element) > 24) {
          revealBookNow("auto");
        }
      }, 320);
    });
  });

  const cancel = () => {
    cancelled = true;
    window.cancelAnimationFrame(raf1);
    if (raf2) window.cancelAnimationFrame(raf2);
    if (correctTimer) window.clearTimeout(correctTimer);
  };
  return trackScrollJob(cancel);
}

/**
 * Final mobile/desktop results scroll to #quote-route-summary.
 * - Waits two animation frames for layout settle
 * - Uses behavior: "auto" to avoid Safari overshoot
 * - One corrective scroll ~150ms later if displaced by >4px
 * - Does not focus the price card or Book Now
 */
export function schedulePreciseResultsScroll(
  target: BookingNavTargetId | string = "quote-route-summary",
): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }

  const generation = getScrollJobGeneration();
  let cancelled = false;
  let raf2 = 0;
  let correctionTimer = 0;

  const applyScroll = () => {
    const element = resolveBookingNavElement(target);
    if (!element || cancelled || !isScrollJobGenerationCurrent(generation)) return;
    const nextTop = computeScrollTopBelowHeader(element, HEADER_CLEARANCE_PX);
    window.scrollTo({ top: nextTop, behavior: "auto" });
  };

  const raf1 = window.requestAnimationFrame(() => {
    raf2 = window.requestAnimationFrame(() => {
      if (cancelled || !isScrollJobGenerationCurrent(generation)) return;
      applyScroll();
      correctionTimer = window.setTimeout(() => {
        if (cancelled || !isScrollJobGenerationCurrent(generation)) return;
        const element = resolveBookingNavElement(target);
        if (!element) return;
        const desired = computeScrollTopBelowHeader(element, HEADER_CLEARANCE_PX);
        if (Math.abs(window.scrollY - desired) > RESULTS_CORRECTION_TOLERANCE_PX) {
          window.scrollTo({ top: desired, behavior: "auto" });
        }
      }, RESULTS_CORRECTION_MS);
    });
  });

  const cancel = () => {
    cancelled = true;
    window.cancelAnimationFrame(raf1);
    if (raf2) window.cancelAnimationFrame(raf2);
    if (correctionTimer) window.clearTimeout(correctionTimer);
  };
  return trackScrollJob(cancel);
}

/** Pause after the last luggage choice so the selection can register. */
export const QUOTE_REVEAL_PAUSE_MS = 350;
/** Controlled glide. Native smooth scroll is too fast and is not used. */
export const QUOTE_REVEAL_SCROLL_MS = 1100;
/** Space between the sticky header and the Vehicle options heading. */
export const QUOTE_REVEAL_BREATHING_PX = 12;
/** Keep the full mobile action clear of browser chrome and bottom overlays. */
export const QUOTE_REVEAL_ACTION_CLEARANCE_PX = 24;
const REVEAL_EDGE_TOLERANCE_PX = 8;

export type QuoteRevealMetrics = {
  scrollY: number;
  /** Visual viewport height at the moment the glide starts. */
  viewportHeight: number;
  headerBottom: number;
  /** Vehicle heading (Saloon, Estate, or 7-Seater) in visual-viewport coordinates. */
  headingTop: number;
  /** Only supplied on the existing mobile breakpoint; desktop keeps its heading stop. */
  actionTop?: number;
  actionBottom?: number;
  bottomInset?: number;
  clearancePx?: number;
  /** Largest scroll offset the document can actually reach. */
  maxScroll?: number;
};

/** Gentle ease-in-out. Slow at the start and the end. */
export function quoteRevealEaseInOut(t: number): number {
  const clamped = Math.min(1, Math.max(0, t));
  return clamped < 0.5 ? 4 * clamped * clamped * clamped : 1 - ((-2 * clamped + 2) ** 3) / 2;
}

/**
 * Resting scroll offset for the first quote reveal.
 * Stop at the selected result on mobile and Vehicle options on desktop.
 * Never hide the selected heading simply to force a lower action into view.
 */
export function computeQuoteRevealScrollTop(metrics: QuoteRevealMetrics): number | null {
  const breathing = metrics.clearancePx ?? QUOTE_REVEAL_BREATHING_PX;
  const idealHeadingTop = metrics.headerBottom + breathing;
  const delta = metrics.headingTop - idealHeadingTop;
  const desiredTop = metrics.scrollY + delta;
  // Keep the selected vehicle heading visible on mobile. The summary is compact
  // enough for common iPhones; unusually short viewports can scroll naturally.
  const maxScroll = metrics.maxScroll ?? Number.POSITIVE_INFINITY;
  const nextTop = Math.min(maxScroll, Math.max(0, Math.round(desiredTop)));
  return Math.abs(nextTop - metrics.scrollY) <= REVEAL_EDGE_TOLERANCE_PX ? null : nextTop;
}

/**
 * Visible viewport at this instant.
 * Height is the visual viewport only. offsetTop is subtracted from element
 * positions so the address bar is not treated as extra visible space.
 */
function readVisualViewport(): { height: number; offsetTop: number } {
  const visual = window.visualViewport;
  if (visual && visual.height > 0) {
    const offsetTop = Number.isFinite(visual.offsetTop) ? visual.offsetTop : 0;
    return { height: Math.round(visual.height), offsetTop };
  }
  return { height: window.innerHeight, offsetTop: 0 };
}

/**
 * Measure the heading and, on mobile only, the visible result-card action.
 * The four vehicle options plus summary cannot always fit on one phone screen.
 */
function measureQuoteReveal(): QuoteRevealMetrics | null {
  const mobile = window.matchMedia("(max-width: 767px)").matches;
  // Desktop homepage (1200px+): "Your journey" heads the results, above the vehicles,
  // so the reveal stops there.
  // Desktop hub pages: the quote sits mid-page and the navy summary is sticky, so the reveal
  // aligns the top of the vehicle step ("Choose your vehicle") under the header instead.
  const hubTitle = !mobile && window.matchMedia("(min-width: 1200px)").matches
    ? document.querySelector<HTMLElement>("[data-hub-quote] [data-results-desktop-title]")
    : null;
  const heading = hubTitle && hubTitle.getClientRects().length > 0 ? hubTitle : document.querySelector<HTMLElement>(mobile
    ? "[data-quote-selected-vehicle-card]"
    : window.matchMedia("(min-width: 1200px)").matches &&
        document.querySelector(":is(.homepage-hero, [data-hub-quote]) #quote-results-summary [data-homepage-journey-summary]")
      ? ":is(.homepage-hero, [data-hub-quote]) #quote-results-summary [data-homepage-journey-summary]"
      : "[data-quote-vehicle-options-heading]");
  // Mobile Design 3 (phones and tablets): stop with the navy journey summary card just under
  // the header, the vehicles below it (falls back to the progress line).
  const design3Steps = document.documentElement.hasAttribute("data-mobile-d3")
    ? document.querySelector<HTMLElement>("[data-mobile-steps]")
    : null;
  if (design3Steps && design3Steps.getClientRects().length > 0) {
    const visual = readVisualViewport();
    const layoutClientHeight = document.documentElement.clientHeight || visual.height;
    const headerBottom = Math.round(getHeaderBottomPx() - visual.offsetTop);
    // Owner reference (9 Dec 2026): after a new quote, the navy journey summary card sits fully
    // visible straight under the sticky header, with the vehicle, image and fixed price below it.
    // Anchor to that card (not the vehicle heading); fall back to the progress line if absent.
    const journeyCard = document.querySelector<HTMLElement>(
      "[data-d2-journey-card]",
    );
    const anchor: HTMLElement =
      journeyCard && journeyCard.getClientRects().length > 0 ? journeyCard : design3Steps;
    return {
      scrollY: window.scrollY,
      viewportHeight: visual.height,
      headerBottom,
      headingTop: anchor.getBoundingClientRect().top - visual.offsetTop,
      maxScroll: Math.max(0, Math.round(document.documentElement.scrollHeight - Math.min(visual.height, layoutClientHeight))),
    };
  }
  if (!(heading instanceof HTMLElement) || heading.getClientRects().length === 0) return null;
  const visual = readVisualViewport();
  const headingRect = heading.getBoundingClientRect();
  const action = mobile ? Array.from(document.querySelectorAll<HTMLElement>("[data-quote-result-card] #quote-book-now-button"))
    .find(element => element.getClientRects().length > 0) : undefined;
  const actionRect = action?.getBoundingClientRect();
  const bottomInset = mobile ? Math.max(0, Number.parseFloat(window.getComputedStyle(document.documentElement)
    .getPropertyValue("--matni-cookie-banner-offset")) || 0) : 0;
  const layoutClientHeight = document.documentElement.clientHeight || visual.height;
  const maxScroll = Math.max(
    0,
    Math.round(document.documentElement.scrollHeight - Math.min(visual.height, layoutClientHeight)),
  );
  return {
    scrollY: window.scrollY,
    viewportHeight: visual.height,
    headerBottom: Math.round(getHeaderBottomPx() - visual.offsetTop),
    headingTop: headingRect.top - visual.offsetTop,
    ...(actionRect ? { actionTop: actionRect.top - visual.offsetTop, actionBottom: actionRect.bottom - visual.offsetTop, bottomInset } : {}),
    maxScroll,
  };
}

/**
 * First completed quote only.
 * Waits so the luggage choice can register, then reveals all available vehicle
 * choices on desktop, or the selected result below the fixed header on mobile.
 * One ease-in-out glide of QUOTE_REVEAL_SCROLL_MS. Document coordinates stay
 * fixed during the glide; the visible viewport height still follows iPhone bars.
 * Reduced motion jumps to the same stop. A touch, swipe, wheel, or scroll key
 * cancels it. Fare updates do not start another scroll.
 */
export function scheduleQuoteRevealScroll(handlers: {
  onConsume: () => void;
  onRetry: () => void;
}): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }

  let stopped = false;
  let consumed = false;
  let userInterrupted = false;
  let timer = 0;
  let frame = 0;
  let restoreMotion = () => {};

  const consume = () => {
    if (consumed) return;
    consumed = true;
    handlers.onConsume();
  };

  const haltMotion = () => {
    if (frame) window.cancelAnimationFrame(frame);
    frame = 0;
    restoreMotion();
    restoreMotion = () => {};
  };

  const onUserMove = () => {
    if (stopped || userInterrupted) return;
    userInterrupted = true;
    haltMotion();
    stopListening();
    consume();
  };

  const onKey = (event: KeyboardEvent) => {
    if (!["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End", " "].includes(event.key)) {
      return;
    }
    const target = event.target;
    if (target instanceof HTMLElement && target.closest("input, textarea, select")) return;
    onUserMove();
  };

  const stopListening = () => {
    window.removeEventListener("wheel", onUserMove);
    window.removeEventListener("touchstart", onUserMove);
    window.removeEventListener("touchmove", onUserMove);
    window.removeEventListener("keydown", onKey);
  };

  window.addEventListener("wheel", onUserMove, { passive: true });
  window.addEventListener("touchstart", onUserMove, { passive: true });
  window.addEventListener("touchmove", onUserMove, { passive: true });
  window.addEventListener("keydown", onKey);

  let attempts = 0;

  const scrollOnce = (target: number, metrics: QuoteRevealMetrics) => {
    const root = document.documentElement;
    const previousBehavior = root.style.scrollBehavior;
    const previousAnchor = root.style.overflowAnchor;
    root.style.scrollBehavior = "auto";
    root.style.overflowAnchor = "none";
    const mobile = window.matchMedia("(max-width: 767px)").matches;
    let layoutObserver: ResizeObserver | null = null;
    const startY = window.scrollY;
    const change = target - startY;
    restoreMotion = () => {
      root.style.scrollBehavior = previousBehavior;
      root.style.overflowAnchor = previousAnchor;
      layoutObserver?.disconnect();
    };
    if (prefersReducedMotion() || Math.abs(change) <= REVEAL_EDGE_TOLERANCE_PX) {
      if (Math.abs(change) > 1) window.scrollTo(0, target);
      haltMotion();
      stopListening();
      return;
    }
    const started = performance.now();
    if (mobile && typeof ResizeObserver !== "undefined") {
      const results = document.getElementById("quote-results-summary");
      if (results) {
        // A late return-fare breakdown can grow above the card. Remeasure only
        // for a real layout change, never as feedback from our own scroll.
        layoutObserver = new ResizeObserver(() => {
          if (!stopped && !userInterrupted) metrics = measureQuoteReveal() ?? metrics;
        });
        layoutObserver.observe(results);
      }
    }
    const tick = (now: number) => {
      if (stopped || userInterrupted) {
        haltMotion();
        stopListening();
        return;
      }
      const progress = Math.min(1, (now - started) / QUOTE_REVEAL_SCROLL_MS);
      if (mobile && metrics.actionBottom != null) {
        // Do not feed this animation's changing scroll position back into its
        // destination or force a layout measurement on every frame.
        target = computeQuoteRevealScrollTop({
          ...metrics,
          viewportHeight: readVisualViewport().height,
        }) ?? target;
      }
      const y = progress >= 1 ? target : startY + (target - startY) * quoteRevealEaseInOut(progress);
      window.scrollTo(0, y);
      if (progress >= 1) {
        haltMotion();
        stopListening();
        return;
      }
      frame = window.requestAnimationFrame(tick);
    };
    frame = window.requestAnimationFrame(tick);
  };

  const begin = () => {
    if (stopped || userInterrupted) {
      if (userInterrupted) consume();
      stopListening();
      return;
    }
    const metrics = measureQuoteReveal();
    if (!metrics) {
      // Vehicle options is not laid out yet. Do not scroll to the price card.
      if (attempts < 8) {
        attempts += 1;
        timer = window.setTimeout(begin, 50);
        return;
      }
      consume();
      stopListening();
      return;
    }
    consume();
    const nextTop = computeQuoteRevealScrollTop(metrics);
    if (nextTop == null) {
      stopListening();
      return;
    }
    scrollOnce(nextTop, metrics);
  };

  timer = window.setTimeout(() => {
    if (stopped || userInterrupted) {
      if (userInterrupted) consume();
      stopListening();
      return;
    }
    frame = window.requestAnimationFrame(() => {
      frame = window.requestAnimationFrame(begin);
    });
  }, QUOTE_REVEAL_PAUSE_MS);

  const cancel = () => {
    stopped = true;
    window.clearTimeout(timer);
    haltMotion();
    stopListening();
    if (!consumed) handlers.onRetry();
  };
  return trackScrollJob(cancel);
}

/** Breathing room under the sticky header for the Your details heading. */
export const BOOK_TRANSFER_CLEARANCE_PX = 20;

export type BookTransferMetrics = {
  scrollY: number;
  headerBottom: number;
  headingTop: number;
  clearancePx?: number;
  maxScroll?: number;
};

/**
 * Resting offset for Book This Transfer.
 * Puts the Your details heading just below the sticky header.
 */
export function computeBookTransferScrollTop(metrics: BookTransferMetrics): number | null {
  const clearance = metrics.clearancePx ?? BOOK_TRANSFER_CLEARANCE_PX;
  const idealHeadingTop = metrics.headerBottom + clearance;
  const delta = metrics.headingTop - idealHeadingTop;
  const maxScroll = metrics.maxScroll ?? Number.POSITIVE_INFINITY;
  const nextTop = Math.min(maxScroll, Math.max(0, Math.round(metrics.scrollY + delta)));
  return Math.abs(nextTop - metrics.scrollY) <= REVEAL_EDGE_TOLERANCE_PX ? null : nextTop;
}

function measureBookTransferHeading(element: HTMLElement): BookTransferMetrics {
  const marked = element.matches("[data-booking-nav-heading]")
    ? element
    : element.querySelector<HTMLElement>("[data-booking-nav-heading]");
  const anchor = marked && marked.getClientRects().length > 0 ? marked : element;
  const visual = readVisualViewport();
  const layoutClientHeight = document.documentElement.clientHeight || visual.height;
  return {
    scrollY: window.scrollY,
    headerBottom: Math.round(getHeaderBottomPx() - visual.offsetTop),
    headingTop: anchor.getBoundingClientRect().top - visual.offsetTop,
    maxScroll: Math.max(
      0,
      Math.round(document.documentElement.scrollHeight - Math.min(visual.height, layoutClientHeight)),
    ),
  };
}

/**
 * Controlled 720ms ease-in-out glide shared by the quote form.
 * Book This Transfer → Your details, and One way / Return → the next section.
 * Same easing as the quote reveal. One measurement, no second jump.
 * A touch, swipe, wheel, or scroll key releases the page immediately.
 */
export function scheduleBookTransferGlide(
  target: BookingNavTargetId | HTMLElement | string | null | undefined,
  options?: { computeScrollTop?: (element: HTMLElement) => number | null },
): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }

  cancelCompetingScrollJobs();
  if (document.activeElement instanceof HTMLElement) {
    document.activeElement.blur();
  }

  let stopped = false;
  let userInterrupted = false;
  let frame = 0;
  let restoreMotion = () => {};

  const haltMotion = () => {
    if (frame) window.cancelAnimationFrame(frame);
    frame = 0;
    restoreMotion();
    restoreMotion = () => {};
  };

  const onUserMove = () => {
    if (stopped || userInterrupted) return;
    userInterrupted = true;
    haltMotion();
    stopListening();
  };

  const onKey = (event: KeyboardEvent) => {
    if (!["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End", " "].includes(event.key)) {
      return;
    }
    const eventTarget = event.target;
    if (eventTarget instanceof HTMLElement && eventTarget.closest("input, textarea, select")) return;
    onUserMove();
  };

  const stopListening = () => {
    window.removeEventListener("wheel", onUserMove);
    window.removeEventListener("touchstart", onUserMove);
    window.removeEventListener("touchmove", onUserMove);
    window.removeEventListener("keydown", onKey);
  };

  window.addEventListener("wheel", onUserMove, { passive: true });
  window.addEventListener("touchstart", onUserMove, { passive: true });
  window.addEventListener("touchmove", onUserMove, { passive: true });
  window.addEventListener("keydown", onKey);

  const glideTo = (nextTop: number) => {
    const root = document.documentElement;
    const previousBehavior = root.style.scrollBehavior;
    root.style.scrollBehavior = "auto";
    const startY = window.scrollY;
    const change = nextTop - startY;
    restoreMotion = () => {
      root.style.scrollBehavior = previousBehavior;
    };

    if (prefersReducedMotion() || Math.abs(change) <= REVEAL_EDGE_TOLERANCE_PX) {
      if (Math.abs(change) > 1) window.scrollTo(0, nextTop);
      haltMotion();
      stopListening();
      return;
    }

    const started = performance.now();
    const tick = (now: number) => {
      if (stopped || userInterrupted) {
        haltMotion();
        stopListening();
        return;
      }
      const progress = Math.min(1, (now - started) / QUOTE_REVEAL_SCROLL_MS);
      const y = progress >= 1 ? nextTop : startY + change * quoteRevealEaseInOut(progress);
      window.scrollTo(0, y);
      if (stopped || userInterrupted) {
        haltMotion();
        stopListening();
        return;
      }
      if (progress < 1) {
        frame = window.requestAnimationFrame(tick);
      } else {
        haltMotion();
        stopListening();
      }
    };
    frame = window.requestAnimationFrame(tick);
  };

  const begin = () => {
    if (stopped || userInterrupted) {
      stopListening();
      return;
    }
    const element = resolveBookingNavElement(target);
    if (!element || element.getClientRects().length === 0) {
      stopListening();
      return;
    }
    const nextTop = options?.computeScrollTop
      ? options.computeScrollTop(element)
      : computeBookTransferScrollTop(measureBookTransferHeading(element));
    if (nextTop == null) {
      stopListening();
      return;
    }
    glideTo(nextTop);
  };

  frame = window.requestAnimationFrame(() => {
    frame = window.requestAnimationFrame(begin);
  });

  const cancel = () => {
    stopped = true;
    haltMotion();
    stopListening();
  };
  return trackScrollJob(cancel);
}

/** Name, phone and email. Focusing these on arrival scrolls them into view. */
export const BOOKING_CUSTOMER_FIELDS = "#name, #mobile, #email";

export type BookingAnchorBox = { width: number; height: number } | null;

/** Clipped or hidden boxes (1px headings, display:none) are not scroll targets. */
export function isBookingAnchorVisible(box: BookingAnchorBox): boolean {
  return !!box && box.width > 8 && box.height > 8;
}

/**
 * Pickup date and time first. A visually hidden heading falls through to the
 * schedule fields, then the travel-details block. Customer details are never
 * a candidate.
 */
export function chooseBookingScheduleAnchor(candidates: {
  heading: BookingAnchorBox;
  schedule: BookingAnchorBox;
  travel: BookingAnchorBox;
}): "heading" | "schedule" | "travel" | null {
  if (isBookingAnchorVisible(candidates.heading)) return "heading";
  if (isBookingAnchorVisible(candidates.schedule)) return "schedule";
  if (isBookingAnchorVisible(candidates.travel)) return "travel";
  return null;
}

function bookingAnchorBox(element: HTMLElement | null): BookingAnchorBox {
  if (!element || element.getClientRects().length === 0) return null;
  const rect = element.getBoundingClientRect();
  return { width: rect.width, height: rect.height };
}

/** Visible pickup date/time block on the booking details step. */
export function bookingScheduleScrollTarget(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const heading = document.querySelector<HTMLElement>(
    "#step2-travel-details > h2[data-booking-nav-heading]",
  );
  const schedule = document.querySelector<HTMLElement>(
    "#step2-travel-details [data-quote-schedule]",
  );
  const travel = document.getElementById("step2-travel-details");
  const choice = chooseBookingScheduleAnchor({
    heading: bookingAnchorBox(heading),
    schedule: bookingAnchorBox(schedule),
    travel: bookingAnchorBox(travel),
  });
  if (choice === "heading") return heading;
  if (choice === "schedule") return schedule;
  if (choice === "travel") return travel;
  return null;
}

function focusBookingAnchor(element: HTMLElement): void {
  if (!element.hasAttribute("tabindex")) {
    element.tabIndex = -1;
  }
  try {
    element.focus({ preventScroll: true });
  } catch {
    // A focus that scrolls would hide the date and time fields again.
  }
}

function dismissAutomaticCustomerFocus(): void {
  const active = document.activeElement;
  if (active instanceof HTMLElement && active.matches(BOOKING_CUSTOMER_FIELDS)) {
    active.blur();
  }
}

/**
 * Book This Transfer opens with pickup date and time under the sticky header.
 * Return date and time follow in the same block. Name, phone and email do not
 * take focus on arrival — that focus was scrolling them into view and hiding
 * the date fields. A later tap on those fields still focuses them.
 */
export function openBookingDetailsAtSchedule(): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }

  let stopped = false;
  let userTookOver = false;
  let glideCancel = () => {};
  let attempts = 0;
  let retryTimer = 0;
  let settleTimer = 0;
  let pointerOnCustomerField = false;
  const root = document.documentElement;
  const previousOverflowAnchor = root.style.overflowAnchor;
  root.style.overflowAnchor = "none";

  const realign = () => {
    if (userTookOver) return;
    const element = bookingScheduleScrollTarget();
    if (!element) return;
    dismissAutomaticCustomerFocus();
    focusBookingAnchor(element);
    const nextTop = computeBookTransferScrollTop(measureBookTransferHeading(element));
    if (nextTop != null) window.scrollTo(0, nextTop);
  };

  const onPointerDown = (event: Event) => {
    const target = event.target;
    pointerOnCustomerField =
      target instanceof Element && target.closest(BOOKING_CUSTOMER_FIELDS) != null;
    if (
      target instanceof Element &&
      target.closest("input, textarea, select, button, a, label")
    ) {
      userTookOver = true;
    }
  };

  const onUserMove = () => {
    userTookOver = true;
  };

  const onFocusIn = (event: FocusEvent) => {
    const fromPointer = pointerOnCustomerField;
    pointerOnCustomerField = false;
    const target = event.target;
    if (!(target instanceof HTMLElement) || !target.matches(BOOKING_CUSTOMER_FIELDS)) return;
    if (fromPointer) return;
    target.blur();
    realign();
  };

  document.addEventListener("pointerdown", onPointerDown, true);
  document.addEventListener("focusin", onFocusIn, true);
  window.addEventListener("wheel", onUserMove, { passive: true });
  window.addEventListener("touchstart", onUserMove, { passive: true });
  window.addEventListener("touchmove", onUserMove, { passive: true });

  const start = () => {
    if (stopped) return;
    dismissAutomaticCustomerFocus();
    const element = bookingScheduleScrollTarget();
    if (!element) {
      if (attempts < 8) {
        attempts += 1;
        retryTimer = window.setTimeout(start, 50);
      }
      return;
    }
    glideCancel = scheduleBookTransferGlide(element);
    focusBookingAnchor(element);
    settleTimer = window.setTimeout(() => {
      if (!stopped) realign();
    }, QUOTE_REVEAL_SCROLL_MS + 250);
  };
  start();

  return () => {
    stopped = true;
    window.clearTimeout(retryTimer);
    window.clearTimeout(settleTimer);
    glideCancel();
    document.removeEventListener("pointerdown", onPointerDown, true);
    document.removeEventListener("focusin", onFocusIn, true);
    window.removeEventListener("wheel", onUserMove);
    window.removeEventListener("touchstart", onUserMove);
    window.removeEventListener("touchmove", onUserMove);
    root.style.overflowAnchor = previousOverflowAnchor;
  };
}

/** Map quote step number → stable section id. */
export function quoteStepTargetId(step: QuoteStepNavTarget): BookingNavTargetId {
  if (step === 2) return "step2-travel-details";
  if (step === 3) return "step3-customer-details";
  return "step1-journey-details";
}

/**
 * @deprecated Prefer scheduleBookingNavAfterRender — kept for existing imports/tests.
 */
export function scheduleMobileQuoteStepNavScroll(
  element: HTMLElement | null,
): () => void {
  return scheduleBookingNavAfterRender(element, { focusHeading: true });
}

/** Focus + scroll the first invalid control (validation failures). */
export function focusFirstInvalidField(
  root: ParentNode | null | undefined,
): HTMLElement | null {
  if (!root || typeof window === "undefined") return null;
  const candidate =
    root.querySelector<HTMLElement>(
      '[aria-invalid="true"], input:invalid, select:invalid, textarea:invalid',
    ) ??
    root.querySelector<HTMLElement>(".text-red-400, .text-red-300, [data-field-error]");

  let field = candidate;
  if (field && !field.matches("input,select,textarea,button,[tabindex]")) {
    const described = field.id
      ? root.querySelector<HTMLElement>(`[aria-describedby~="${field.id}"]`)
      : null;
    field = described ?? field;
  }
  if (!field) return null;

  scrollBookingTargetIntoView(field, { behavior: prefersReducedMotion() ? "auto" : "smooth" });
  try {
    field.focus({ preventScroll: true });
  } catch {
    field.focus();
  }
  return field;
}

/** Re-export for menu navigation callers that need to clear quote timers. */
export { cancelCompetingScrollJobs };
