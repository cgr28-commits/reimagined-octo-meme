/** Staging test page: real glasses Worker, real pairing and permissions, invented bookings. */
import type { OwnerState } from "../../../worker/state";
import { ALERT_KINDS } from "../../../src/core/contract";
import { CONCEAL_CHOICES, REFRESH_CHOICES } from "../../../src/core/settings";
import { SCENES } from "../../../simulator/scenes";
import "../../../simulator/simulator.css";

const $ = <T extends Element = HTMLElement>(s: string) => document.querySelector(s) as unknown as T;
const glass = $<HTMLIFrameElement>("#glass");
const world = $("#world");
const API = new URL("../api/", location.href).href;
let state: (OwnerState & { room: string }) | null = null;
const say = (text: string) => { $("#log").textContent = text; };
const esc = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

async function api<T>(path: string, body?: unknown): Promise<{ status: number; data: T }> {
  const r = await fetch(API + path, body === undefined ? { cache: "no-store" } : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, data: (await r.json().catch(() => ({}))) as T };
}

/* ---------- gestures, sent to the real app in the frame ---------- */
const doc = () => glass.contentDocument!;
function press(key: string) {
  glass.contentWindow?.focus();
  const d = doc();
  const active = d.activeElement as HTMLElement | null;
  const pick = (q: string) => d.querySelector<HTMLElement>(q);
  (active && active !== d.body ? active : (pick("[data-would-focus]") ?? pick('[aria-selected="true"]') ?? pick("button")))?.focus();
  // Focusing a page tab redraws the screen, so look again for the control that now has focus.
  const target = d.activeElement as HTMLElement | null;
  if (!target || target === d.body) return;
  if (key === "Enter") target.click();
  else target.dispatchEvent(new (glass.contentWindow as unknown as typeof globalThis).KeyboardEvent("keydown", { key: key === "Back" ? "Escape" : key, bubbles: true, cancelable: true }));
}
/** Keep the glasses' own focus while the pad is used, as a gesture would. */
function hold(el: HTMLElement, key: string) {
  el.addEventListener("mousedown", (e) => e.preventDefault());
  el.addEventListener("click", () => press(key));
}
for (const b of document.querySelectorAll<HTMLElement>("[data-key-press]")) hold(b, b.dataset.keyPress!);
hold($("#pinch"), "Enter");
hold($("#back"), "Back");
let start: { x: number; y: number } | null = null;
const touch = $("#touch");
touch.addEventListener("pointerdown", (e) => { start = { x: (e as PointerEvent).clientX, y: (e as PointerEvent).clientY }; });
touch.addEventListener("pointerup", (ev) => {
  const e = ev as PointerEvent;
  if (!start) return;
  const dx = e.clientX - start.x, dy = e.clientY - start.y;
  start = null;
  if (Math.max(Math.abs(dx), Math.abs(dy)) >= 28) return press(Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? "ArrowRight" : "ArrowLeft") : dy > 0 ? "ArrowDown" : "ArrowUp");
  const box = world.getBoundingClientRect(), k = 600 / box.width;
  const button = (doc().elementFromPoint((e.clientX - box.left) * k, (e.clientY - box.top) * k) as HTMLElement | null)?.closest("button");
  if (button) { glass.contentWindow?.focus(); button.focus(); button.click(); }
});
addEventListener("keydown", (e) => {
  if ((e.target as HTMLElement).closest("input,select,button")) return;
  if (e.key.startsWith("Arrow") || e.key === "Enter") { e.preventDefault(); press(e.key); } else if (e.key === "Escape") press("Back");
});
new ResizeObserver(() => { glass.style.transform = `scale(${world.clientWidth / 600})`; }).observe(world);
$("#scene").innerHTML = SCENES.arrivals.svg;

/* ---------- owner controls ---------- */
const toggle = (key: string, label: string, on: boolean, hint = "") => `<label class="switch"><span>${esc(label)}${hint && `<small>${esc(hint)}</small>`}</span><input type="checkbox" role="switch" id="t-${key}" data-toggle="${key}" ${on ? "checked" : ""}></label>`;
const secs = (n: number) => (n < 60 ? `${n} seconds` : `${n / 60} ${n === 60 ? "minute" : "minutes"}`);
const select = (key: string, label: string, options: readonly number[], now: number) => `<div class="field"><label for="s-${key}">${label}</label><select id="s-${key}" data-select="${key}">${options.map((o) => `<option value="${o}" ${o === now ? "selected" : ""}>${secs(o)}</option>`).join("")}</select></div>`;
const when = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit" }).format(ms);

function draw() {
  if (!state) return;
  const s = state.settings, c = state.counters;
  const people = [{ key: "owner", name: "Owner" }, ...state.drivers];
  $("#panel").innerHTML = `
    <h2>Who is wearing the glasses</h2>
    <p>Each choice pairs the glasses again through the server, using a fresh code.</p>
    <div class="choices">${people.map((p) => `<button data-act="wear" data-value="${esc(p.key)}">${esc(p.name)}${p.key === "owner" ? "" : ", driver"}</button>`).join("")}<button data-act="unpair" data-value="">Pair by hand</button></div>
    <div class="code-entry"><input id="code" maxlength="9" autocomplete="off" autocapitalize="characters" aria-label="Code from the glasses" placeholder="Code"><select id="code-for" aria-label="Who they are for">${people.map((p) => `<option value="${esc(p.key)}">${esc(p.name)}</option>`).join("")}</select><button class="act" data-act="pair">Pair</button></div>
    <h2>Paired glasses</h2>
    ${state.devices.slice(0, 5).map((d) => `<div class="device"><span><b>${esc(d.wearer)}</b><small>${d.revoked ? "Removed" : `Paired ${when(d.pairedAt)}`}</small></span>${d.revoked ? "" : `<button class="act" data-act="remove" data-value="${esc(d.id)}">Remove</button>`}</div>`).join("") || "<p>None yet.</p>"}
    <h2>Server reads</h2>
    <p>The glasses can ask as often as they like. The booking store is read at most every 2 minutes for journeys and every 30 for money.</p>
    <dl class="facts"><div><dt>Times the glasses asked</dt><dd>${c.refreshes}</dd></div><div><dt>Journey reads</dt><dd>${c.journeyReads}</dd></div><div><dt>Money reads</dt><dd>${c.moneyReads}</dd></div></dl>
    <div class="choices"><button data-act="hammer">Refresh 20 times</button></div>
    <h2>Glasses settings</h2>
    <p>In the real dashboard these all start switched off. Your test room starts with them on.</p>
    <div class="cols"><div>${toggle("enabled", "Glasses access", s.enabled, "Off blocks every pair on its next request")}${toggle("showCustomerDetails", "Show passenger names and addresses", s.showCustomerDetails)}${toggle("showFinancials", "Show fares and money", s.showFinancials, "Owner’s glasses only")}${toggle("alert-unassigned", ALERT_KINDS.unassigned, s.alerts.unassigned, "The other alerts arrive in Stage 5")}</div>
    <div>${state.drivers.map((d) => toggle(`driver-${d.key}`, `${d.name} can use glasses`, s.eligibleDriverKeys.includes(d.key))).join("")}${select("refreshSeconds", "Check for updates every", REFRESH_CHOICES, s.refreshSeconds)}${select("concealAfterSeconds", "Hide details after", CONCEAL_CHOICES, s.concealAfterSeconds)}</div></div>
    <h2>Activity</h2>${state.audit.map((a) => `<div class="device"><span>${esc(a.what)}</span><small>${when(a.at)}</small></div>`).join("")}`;
}
async function load(): Promise<boolean> {
  const r = await api<OwnerState & { room: string }>("owner/state");
  if (r.status !== 200) return false;
  state = r.data;
  draw();
  return true;
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(find: () => T | null | undefined | false, ms = 15_000): Promise<T | null> {
  for (const end = Date.now() + ms; Date.now() < end; await pause(150)) { const v = find(); if (v) return v; }
  return null;
}
const loadGlasses = () => { glass.src = `../?room=${state!.room}&t=${Date.now()}`; };
const screenNow = () => glass.contentDocument?.querySelector("[data-screen]")?.getAttribute("data-screen");

/** Does what the owner would do by hand: read the code off the glasses and approve it. */
async function wear(key: string) {
  $("#pairing").hidden = false;
  try { await pairAs(key); } finally { $("#pairing").hidden = true; }
}
async function pairAs(key: string) {
  say("Pairing…");
  if (!(await until(() => ["denied", "pairing", "home"].includes(screenNow() ?? "")))) return say("The glasses did not load. Reload this page.");
  for (const d of state!.devices.filter((x) => !x.revoked)) await api("owner/remove", { device: d.id });
  loadGlasses();
  await pause(300);
  const ask = await until(() => screenNow() === "denied" && doc().querySelector<HTMLElement>("[data-newcode]"));
  ask?.click();
  const code = await until(() => doc().querySelector(".code")?.textContent);
  if (!code) return say("No code appeared. Reload this page.");
  const r = await api<{ ok: boolean; error?: string }>("owner/approve", { code, wearer: key });
  if (!r.data.ok) { say(r.data.error ?? "Not paired."); return void load(); }
  await until(() => screenNow() === "home");
  await load();
  say(`Paired for ${key === "owner" ? "the owner" : state!.drivers.find((d) => d.key === key)?.name ?? key}.`);
}

$("#panel").addEventListener("click", async (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>("[data-act]");
  if (!b) return;
  const v = b.dataset.value ?? "";
  if (b.dataset.act === "wear") return void wear(v);
  if (b.dataset.act === "unpair") {
    for (const d of state!.devices.filter((x) => !x.revoked)) await api("owner/remove", { device: d.id });
    loadGlasses();
    await load();
    return say("Pinch “Pair these glasses” above, then type the code here.");
  }
  if (b.dataset.act === "pair") {
    const r = await api<{ ok: boolean; error?: string }>("owner/approve", { code: $<HTMLInputElement>("#code").value, wearer: $<HTMLSelectElement>("#code-for").value });
    say(r.data.ok ? "Approved. The glasses sign in within a few seconds." : (r.data.error ?? "Not paired."));
    if (r.data.ok) { await until(() => screenNow() === "home"); await load(); }
    return;
  }
  if (b.dataset.act === "remove") {
    await api("owner/remove", { device: v });
    await load();
    return say("Removed. Those glasses are locked out on their next request, within a minute at most here.");
  }
  if (b.dataset.act === "hammer") {
    const before = state!.counters.journeyReads;
    const codes = await Promise.all(Array.from({ length: 20 }, () => api("snapshot").then((r) => r.status)));
    await load();
    const ok = codes.filter((c) => c === 200).length;
    say(ok ? `${ok} refreshes answered. Extra booking reads: ${state!.counters.journeyReads - before}.` : "Pair the glasses first.");
  }
});
$("#panel").addEventListener("change", async (e) => {
  const t = e.target as HTMLInputElement | HTMLSelectElement;
  const key = t.dataset.toggle, sel = t.dataset.select;
  if (!state || (!key && !sel)) return;
  const on = (t as HTMLInputElement).checked;
  const keys = state.settings.eligibleDriverKeys;
  const patch = sel ? { [sel]: Number(t.value) } : key!.startsWith("driver-") ? { eligibleDriverKeys: on ? [...keys, key!.slice(7)] : keys.filter((k) => k !== key!.slice(7)) } : key!.startsWith("alert-") ? { alerts: { [key!.slice(6)]: on } } : { [key!]: on };
  await api("owner/settings", patch);
  await load();
  loadGlasses();
  say("Saved. The glasses have reloaded with the new setting.");
});

/* ---------- start ---------- */
void (async () => {
  try {
    const fresh = !(await load());
    if (fresh) {
      const r = await api<{ error?: string }>("staging/room", {});
      if (r.status !== 201) { $("#pairing").hidden = true; $("#panel").innerHTML = `<p>${esc(r.data.error ?? "The staging server did not answer.")}</p>`; return; }
      await load();
    }
    loadGlasses();
    await until(() => screenNow() && screenNow() !== "loading");
    if (screenNow() === "denied" || fresh) await wear("owner");
    $("#pairing").hidden = true;
    Object.assign(window, { ready: true });
  } catch {
    $("#pairing").hidden = true;
    $("#panel").innerHTML = "<p>The staging server did not answer. Check your signal and reload.</p>";
  }
})();
