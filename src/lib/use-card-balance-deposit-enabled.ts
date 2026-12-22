"use client";

import { useEffect, useSyncExternalStore } from "react";
import { fetchPublicBookingNotice } from "@/lib/short-notice-api";

const RECHECK_MS = 60_000;
let enabled = false;
let checkedAt = 0;
let checking: Promise<void> | null = null;
const listeners = new Set<() => void>();

function set(value: boolean) {
  if (enabled === value) return;
  enabled = value;
  for (const listener of listeners) listener();
}

/** Asks the Worker for the owner's switch. Never throws: if it can't be read, customers simply pay in full. */
export function refreshCardBalanceDepositEnabled(): Promise<void> {
  checking ??= fetchPublicBookingNotice()
    .then((notice) => set(notice.cardBalanceDepositEnabled))
    .catch(() => set(false))
    .finally(() => {
      checkedAt = Date.now();
      checking = null;
    });
  return checking;
}

/** The Worker has just refused a deposit: stop offering it on this page straight away. */
export function cardBalanceDepositRefused(): void {
  set(false);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/**
 * The owner's 20% deposit switch (dashboard, 15 Nov 2026). False until the Worker confirms it is on, so a
 * deposit is never advertised while it is off; checked again when the customer comes back to an open page.
 * The Worker also refuses a deposit checkout while it is off.
 */
export function useCardBalanceDepositEnabled(): boolean {
  const value = useSyncExternalStore(subscribe, () => enabled, () => false);
  useEffect(() => {
    const check = () => {
      if (document.visibilityState !== "hidden" && Date.now() - checkedAt >= RECHECK_MS) void refreshCardBalanceDepositEnabled();
    };
    check();
    document.addEventListener("visibilitychange", check);
    return () => document.removeEventListener("visibilitychange", check);
  }, []);
  return value;
}
