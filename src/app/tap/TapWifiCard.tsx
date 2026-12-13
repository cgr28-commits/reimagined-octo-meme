"use client";

import { useEffect, useState } from "react";
import { Wifi, ChevronDown, Copy, QrCode } from "lucide-react";
import QRCode from "qrcode";
import { fetchPublicTapWifi } from "@/lib/tap-api";
import { tapWifiQrPayload, type TapWifiSettings } from "../../../shared/tap-wifi";

export default function TapWifiCard() {
  const [wifi, setWifi] = useState<TapWifiSettings | null>(null);
  const [open, setOpen] = useState(false);
  const [qr, setQr] = useState("");
  const [qrOpen, setQrOpen] = useState(false);
  const [status, setStatus] = useState("");
  useEffect(() => {
    let cancelled = false;
    void fetchPublicTapWifi().then((value) => { if (!cancelled) setWifi(value); });
    return () => { cancelled = true; };
  }, []);
  useEffect(() => {
    if (!wifi || !qrOpen) return;
    let cancelled = false;
    void QRCode.toDataURL(tapWifiQrPayload(wifi), { width: 320, margin: 4, errorCorrectionLevel: "M" })
      .then((url) => { if (!cancelled) setQr(url); })
      .catch(() => { if (!cancelled) setStatus("QR code unavailable. Use the password above."); });
    return () => { cancelled = true; };
  }, [wifi, qrOpen]);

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
    <div data-tap-wifi>
      <button type="button" aria-expanded={open} aria-controls="tap-wifi-details"
        className="tap-action group flex min-h-12 w-full items-center gap-3 rounded-2xl border border-white/90 bg-white px-4 py-3 text-left shadow-[0_8px_28px_rgba(0,0,0,0.22)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald"
        onClick={() => setOpen(!open)}>
        <span aria-hidden className="tap-action-icon flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#071c38]/[0.06]"><Wifi className="h-5 w-5" /></span>
        <span className="tap-action-label flex-1 text-balance text-[0.8125rem] font-bold uppercase tracking-[0.055em] sm:text-sm">Complimentary Guest Wi-Fi</span>
        <ChevronDown aria-hidden className={open ? "h-4 w-4 rotate-180" : "h-4 w-4"} />
      </button>
      {open && (
        <div id="tap-wifi-details" className="tap-tip-card mt-2 space-y-3 rounded-2xl border p-4">
          <p className="tap-support text-sm">Stay connected during your journey, when the driver’s hotspot is available.</p>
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
          <p className="tap-support text-xs leading-relaxed">Open your phone’s Wi-Fi settings, select the network above and paste the password. Return to this page afterwards.</p>
          <button type="button" aria-expanded={qrOpen} className="tap-tip-confirm flex min-h-11 w-full items-center justify-center gap-2 rounded-xl px-3 py-2 text-sm font-semibold" onClick={() => setQrOpen(!qrOpen)}>
            <QrCode aria-hidden className="h-4 w-4" /> {qrOpen ? "Hide Wi-Fi QR code" : "Show Wi-Fi QR code"}
          </button>
          {qrOpen && <div className="space-y-2 text-center">
            {qr ? <img src={qr} alt="QR code to join the guest Wi-Fi network" width={200} height={200} className="mx-auto h-auto max-w-full rounded-lg bg-white" /> : <p className="tap-support text-xs">Preparing QR code…</p>}
            <p className="tap-support text-xs">Scan with another device, or use your phone’s saved-image QR recognition if supported. Confirm the connection when prompted.</p>
          </div>}
          <p role="status" className="tap-support text-xs">{status}</p>
        </div>
      )}
    </div>
  );
}
