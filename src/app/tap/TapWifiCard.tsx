"use client";

import { useEffect, useRef, useState } from "react";
import { Wifi, ChevronDown, Copy } from "lucide-react";
import { fetchPublicTapWifi } from "@/lib/tap-api";
import { TAP_WIFI_INVITE_HASH } from "../../../shared/tap-page";
import { type TapWifiSettings } from "../../../shared/tap-wifi";

export default function TapWifiCard({ onAvailable }: { onAvailable?: (available: boolean) => void } = {}) {
  const [wifi, setWifi] = useState<TapWifiSettings | null>(null);
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState("");
  const onAvailableRef = useRef(onAvailable);
  onAvailableRef.current = onAvailable;
  useEffect(() => {
    let cancelled = false;
    void fetchPublicTapWifi().then((value) => {
      if (cancelled) return;
      setWifi(value);
      onAvailableRef.current?.(Boolean(value));
    });
    return () => { cancelled = true; };
  }, []);
  // Arriving from the Wi-Fi invitation (…/tap/#wifi): open the details. No scrolling, so the
  // mid-journey welcome stays in view (heading, card and Copy button fit one iPhone screen).
  useEffect(() => {
    if (!wifi || typeof window === "undefined" || window.location.hash !== TAP_WIFI_INVITE_HASH) return;
    setOpen(true);
  }, [wifi]);
  if (!wifi) return null;
  async function copyPassword() {
    if (!wifi) return;
    try {
      await navigator.clipboard.writeText(wifi.password);
      setStatus("Password copied. Open Wi-Fi settings and paste it.");
    } catch {
      setStatus("Touch and hold the password above to copy it manually.");
    }
  }

  return (
    <div id="wifi" data-tap-wifi className="scroll-mt-4">
      <button type="button" aria-expanded={open} aria-controls="tap-wifi-details"
        className="tap-action group flex min-h-12 w-full items-center gap-3 rounded-2xl border border-white/90 bg-white px-4 py-3 text-left shadow-[0_8px_28px_rgba(0,0,0,0.22)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald"
        onClick={() => setOpen(!open)}>
        <span aria-hidden className="tap-action-icon flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#071c38]/[0.06]"><Wifi className="h-5 w-5" /></span>
        <span className="tap-action-label flex-1 text-balance text-[0.8125rem] font-bold uppercase tracking-[0.055em] sm:text-sm">Complimentary Guest Wi-Fi</span>
        <ChevronDown aria-hidden className={open ? "h-4 w-4 rotate-180" : "h-4 w-4"} />
      </button>
      {open && (
        <div id="tap-wifi-details" className="tap-tip-card mt-2 space-y-3 rounded-2xl border p-4">
          <p className="tap-support text-sm">Available in selected vehicles only. If your driver’s guest hotspot is switched on, you can connect during your journey.</p>
          <div className="space-y-1">
            <p className="tap-support text-xs">Network name</p>
            <p className="break-words text-sm font-bold">{wifi.ssid}</p>
          </div>
          <label className="block space-y-1">
            <span className="tap-support text-xs">Wi-Fi password</span>
            <input type="text" readOnly value={wifi.password} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false}
              onFocus={(event) => { const el = event.currentTarget; el.select(); el.setSelectionRange(0, el.value.length); }}
              className="tap-tip-input min-h-11 w-full rounded-xl border px-3 text-base font-semibold tracking-wide" />
          </label>
          <button type="button" className="tap-tip-pay flex min-h-12 w-full items-center justify-center gap-2 rounded-xl px-3 py-2 text-sm font-bold" onClick={() => void copyPassword()}>
            <Copy aria-hidden className="h-4 w-4" /> Copy Wi-Fi Password
          </button>
          <p className="tap-support text-xs leading-relaxed">Open your phone’s Wi-Fi settings, select the network above and paste the password.</p>
          <p role="status" className="tap-support text-xs">{status}</p>
        </div>
      )}
    </div>
  );
}
