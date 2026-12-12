"use client";

import { useEffect, useState } from "react";
import { DEFAULT_TAP_WIFI, parseTapWifiSettings } from "../../shared/tap-wifi";
import { fetchOwnerTapWifi, saveOwnerTapWifi } from "@/lib/tap-api";

export default function OwnerTapWifiSettings({ ownerKey }: { ownerKey: string }) {
  const [settings, setSettings] = useState(DEFAULT_TAP_WIFI);
  const [ready, setReady] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState("");

  useEffect(() => {
    let cancelled = false;
    setReady(false);
    setStatus("");
    void fetchOwnerTapWifi(ownerKey).then((value) => {
      if (!cancelled) { setSettings(value); setReady(true); }
    }).catch(() => { if (!cancelled) setStatus("Could not load guest Wi-Fi settings. Reopen this panel to retry."); });
    return () => { cancelled = true; };
  }, [ownerKey]);

  async function save() {
    if (!ready || saving) return;
    if (!parseTapWifiSettings(settings)) {
      setStatus("Enter a network name of up to 32 bytes and an 8–63 character hotspot password.");
      return;
    }
    setSaving(true);
    setStatus("");
    try {
      setSettings(await saveOwnerTapWifi(ownerKey, settings));
      setStatus("Guest Wi-Fi settings saved. These do not change your phone’s hotspot settings.");
    } catch {
      setStatus("Could not save guest Wi-Fi settings. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form data-owner-tap-wifi className="space-y-3 rounded-xl border border-white/15 p-4" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <p className="text-sm font-bold text-white">Complimentary Guest Wi-Fi</p>
      <p className="text-xs text-white/65">This shares your hotspot details on the public TAP page. Use a unique guest-only password. The switch controls the website, not your phone’s hotspot.</p>
      <fieldset disabled={!ready || saving} className="space-y-3 disabled:opacity-60">
        <label className="flex items-center gap-2 text-sm text-white">
          <input type="checkbox" checked={settings.enabled} onChange={(event) => setSettings({ ...settings, enabled: event.target.checked })} /> Show guest Wi-Fi on TAP
        </label>
        <label className="block space-y-1 text-sm text-white">
          <span>Network name</span>
          <input type="text" autoComplete="off" value={settings.ssid} onChange={(event) => setSettings({ ...settings, ssid: event.target.value })} className="min-h-11 w-full rounded-lg border border-white/20 bg-[#071c38] px-3 text-base text-white" />
        </label>
        <label className="block space-y-1 text-sm text-white">
          <span>Guest password</span>
          <input type="password" autoComplete="new-password" value={settings.password} onChange={(event) => setSettings({ ...settings, password: event.target.value })} className="min-h-11 w-full rounded-lg border border-white/20 bg-[#071c38] px-3 text-base text-white" />
        </label>
        <button type="submit" className="min-h-11 w-full rounded-xl bg-[#2fbf4a] px-3 font-bold text-[#071c38]">{saving ? "Saving…" : "Save Wi-Fi settings"}</button>
      </fieldset>
      <p className="text-xs text-white/70" role="status">{status || (!ready ? "Loading Wi-Fi settings…" : "")}</p>
    </form>
  );
}
