"use client";

import { useEffect, useState } from "react";
import { fetchPublicPricingConfig } from "@/lib/owner-pricing-api";
import { parseTerminalAccessFeesGbp, type TerminalAccessFeesGbp } from "../../shared/express-drop-off";

/**
 * Owner dashboard Terminal Access amounts (owner, 19 Dec 2026: the dashboard is the single source
 * for every quotation channel). Null until loaded; callers then fall back to the built-in amounts,
 * and the server always prices with the dashboard amounts anyway.
 */
export function useDashboardTerminalAccessFees(): TerminalAccessFeesGbp | null {
  const [fees, setFees] = useState<TerminalAccessFeesGbp | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    fetchPublicPricingConfig({ signal: controller.signal })
      .then((config) => setFees(parseTerminalAccessFeesGbp(config.terminalAccess)))
      .catch(() => {});
    return () => controller.abort();
  }, []);
  return fees;
}
