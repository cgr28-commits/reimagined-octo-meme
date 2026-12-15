import { GlassesApp } from "../src/app/app";
import "../src/app/lens.css";
import { MemoryNav, type Screen } from "../src/app/nav";
import type { Transport } from "../src/app/transport";
import { ALERT_KINDS, type AlertKind } from "../src/core/contract";
import { CONCEAL_CHOICES, DEFAULT_GLASSES_SETTINGS, REFRESH_CHOICES, type GlassesSettings } from "../src/core/settings";
import { DEMO_WEARERS, FakeServer, type Connection } from "../src/demo/fake-server";
import "./simulator.css";

const $ = <T extends HTMLElement>(s: string) => document.querySelector<T>(s)!;
const lens = $("#lens");
const server = new FakeServer();
let app: GlassesApp | null = null;
let wearer = "owner";
let driving = false;
let closed = false;
let tab = "screens";
let scene = "arrivals";

/* ---------- glasses ---------- */
type Device = Transport & { deviceId: () => string | null };
let device: Device | null = null;
function open() {
  app?.destroy();
  app = device && !closed ? new GlassesApp({ root: lens, transport: device, nav: new MemoryNav(), now: server.now, demo: true }) : null;
  $("#closed").hidden = !closed;
  if (driving) app?.setDriving(true);
}
async function wear(key: string) {
  wearer = key;
  device = key === "new" ? server.connect() : await server.connectAs(key);
  open();
  draw();
}

const focusables = () => [...lens.querySelectorAll<HTMLElement>("button:not([disabled])")];
function press(key: string) {
  if (!app) return say("Open the app first (What if).");
  const target = lens.querySelector<HTMLElement>("[data-would-focus]") ?? (lens.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null) ?? focusables()[0];
  target?.focus({ preventScroll: true });
  if (key === "Enter") (document.activeElement as HTMLElement)?.click();
  else if (key === "Back") app.back();
  else document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
}
for (const b of document.querySelectorAll<HTMLElement>("[data-key-press]")) hold(b, b.dataset.keyPress!);
hold($("#pinch"), "Enter");
hold($("#back"), "Back");
/** Keep the lens focused while the on-screen pad is used, as a gesture would. */
function hold(el: HTMLElement, key: string) {
  el.addEventListener("pointerdown", (e) => e.preventDefault());
  el.addEventListener("click", () => press(key));
}
let start: { x: number; y: number } | null = null;
let swiped = false;
const world = $("#world");
world.addEventListener("pointerdown", (e) => { start = { x: e.clientX, y: e.clientY }; swiped = false; });
world.addEventListener("pointerup", (e) => {
  if (!start) return;
  const dx = e.clientX - start.x, dy = e.clientY - start.y;
  start = null;
  if (Math.max(Math.abs(dx), Math.abs(dy)) < 28) return;
  swiped = true;
  // A swipe moves the way the thumb goes: right goes right, down goes down.
  press(Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? "ArrowRight" : "ArrowLeft") : dy > 0 ? "ArrowDown" : "ArrowUp");
});
world.addEventListener("click", (e) => { if (swiped) { e.stopPropagation(); e.preventDefault(); swiped = false; } }, true);
addEventListener("keydown", (e) => {
  if (lens.contains(e.target as Node) || (e.target as HTMLElement).closest("input,select,button")) return;
  if (e.key.startsWith("Arrow") || e.key === "Enter") { e.preventDefault(); press(e.key); }
  else if (e.key === "Escape") press("Back");
});
new ResizeObserver(() => { lens.style.transform = `scale(${world.clientWidth / 600})`; }).observe(world);

/* ---------- what the wearer is looking at ---------- */
const person = (x: number, y: number, s: number, c: string) => `<g transform="translate(${x} ${y}) scale(${s})" fill="${c}"><circle cx="0" cy="-92" r="15"/><path d="M-22-70q22-12 44 0l6 60h-12l2 70H4l-4-60-4 60h-14l2-70h-12z"/></g>`;
const SCENES: Record<string, { label: string; svg: string }> = {
  arrivals: { label: "Arrivals hall", svg: `<defs><linearGradient id="g" y2="1" x2="0"><stop stop-color="#3f5a6d"/><stop offset="1" stop-color="#5f7a8a"/></linearGradient></defs><rect width="600" height="600" fill="#3a4a57"/><path d="M0 0h600v90L0 60z" fill="#2b3944"/><path d="M40 110 250 126v200L40 350z" fill="url(#g)"/><path d="M350 126l210-16v240l-210-24z" fill="url(#g)"/><path d="M110 115v227M180 121v212M420 121v213M490 116v226" stroke="#3a4a57" stroke-width="8"/><path d="M262 190h76v140h-76z" fill="#1f2a33"/><path d="M300 190v140" stroke="#51626f" stroke-width="3"/><path d="M0 356 262 330h76l262 26v244H0z" fill="#56646e"/><path d="M262 330h76l90 270H170z" fill="#65747e"/>${person(230, 380, 0.75, "#27333c")}${person(372, 388, 0.8, "#2f3c46")}${person(500, 452, 1.2, "#222d35")}${person(82, 470, 1.3, "#26323b")}` },
  daylight: { label: "Bright daylight", svg: `<defs><linearGradient id="g" y2="1" x2="0"><stop stop-color="#7fb2dc"/><stop offset="1" stop-color="#d5e6f0"/></linearGradient></defs><rect width="600" height="600" fill="url(#g)"/><path d="M0 330q120-70 260-34t340-30v334H0z" fill="#8aa58d"/><path d="M0 382h600v218H0z" fill="#9a9fa3"/><path d="M0 470h600" stroke="#e6e8ea" stroke-width="10" stroke-dasharray="70 50"/><path d="M60 290h240v96H60z" fill="#c3cbd0"/><path d="M80 310h200v34H80z" fill="#7c93a3"/>` },
  night: { label: "Night car park", svg: `<rect width="600" height="600" fill="#0a0f18"/><path d="M0 330h600v270H0z" fill="#161c26"/><path d="M60 600 190 350M220 600l60-250M380 600l-60-250M540 600 410 350" stroke="#3a4454" stroke-width="5"/><path d="M120 120v230M480 120v230" stroke="#2b3443" stroke-width="8"/><circle cx="120" cy="116" r="50" fill="#594a2c"/><circle cx="120" cy="116" r="18" fill="#ffe2a0"/><circle cx="480" cy="116" r="50" fill="#594a2c"/><circle cx="480" cy="116" r="18" fill="#ffe2a0"/><path d="M230 420q8-44 44-46h60q34 2 44 46l6 54H224z" fill="#232c3a"/>` },
  black: { label: "No background", svg: `<rect width="600" height="600"/>` },
};

/* ---------- controls ---------- */
const TABS: [string, string][] = [["screens", "Screens"], ["alerts", "Send an alert"], ["whatif", "What if"], ["wearer", "Who is wearing"], ["settings", "Dashboard settings"]];
const JUMPS: [string, Screen[]][] = [
  ["Home", []],
  ["Next journey", [{ name: "journey", id: "j2" }]],
  ["Journey details", [{ name: "journey", id: "j2", tab: "details" }]],
  ["Special instructions", [{ name: "journey", id: "j2", tab: "notes" }]],
  ["Today’s list", [{ name: "today" }]],
  ["Airport collections", [{ name: "airports" }]],
  ["Flight for Flighty", [{ name: "airports" }, { name: "airport", id: "j2" }]],
  ["Alerts", [{ name: "alerts" }]],
  ["Smart Journey", [{ name: "smart" }]],
  ["Smart Journey fare", [{ name: "smart" }, { name: "match", id: "m1", tab: "fare" }]],
  ["Money", [{ name: "money" }]],
];
const esc = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const choice = (act: string, value: string, label: string, on?: boolean) => `<button data-act="${act}" data-value="${value}"${on === undefined ? "" : ` aria-pressed="${on}"`}>${esc(label)}</button>`;
const toggle = (key: string, label: string, on: boolean, hint = "") => `<label class="switch"><span>${esc(label)}${hint && `<small>${esc(hint)}</small>`}</span><input type="checkbox" role="switch" id="t-${key}" data-toggle="${key}" ${on ? "checked" : ""}></label>`;
const select = (key: string, label: string, options: readonly number[], now: number, unit: (n: number) => string) =>
  `<div class="field"><label for="s-${key}">${label}</label><select id="s-${key}" data-select="${key}">${options.map((o) => `<option value="${o}" ${o === now ? "selected" : ""}>${unit(o)}</option>`).join("")}</select></div>`;
const secs = (n: number) => (n < 60 ? `${n} seconds` : `${n / 60} ${n === 60 ? "minute" : "minutes"}`);

const CONNECTIONS: [Connection, string][] = [["good", "Good signal"], ["slow", "Slow signal"], ["offline", "No signal"], ["server_error", "Booking system down"], ["partial", "Money and Smart Journey fail to load"]];

const PANELS: Record<string, () => string> = {
  screens: () => `<h2>Jump to a screen</h2><p>Or start from Home and use the swipe and pinch controls, as you would wearing them.</p><div class="choices">${JUMPS.map(([l], i) => choice("jump", String(i), l)).join("")}</div>
    <h2>What you are looking at</h2><p>Black is see-through on the real display, so check the text against different places.</p><div class="choices">${Object.entries(SCENES).map(([k, s]) => choice("scene", k, s.label, scene === k)).join("")}</div>`,
  alerts: () => `<h2>Send an invented alert</h2><p>It appears across the top while the app is open, then waits in Alerts. Only the owner gets these.</p><div class="choices">${(Object.keys(ALERT_KINDS) as AlertKind[]).map((k) => choice("alert", k, ALERT_KINDS[k])).join("")}</div>
    <h2>With the app closed</h2><p>Meta’s glasses do not let this kind of app send notifications. Close the app, send an alert, then open it again to see what you would get.</p><div class="choices">${choice("closed", closed ? "open" : "close", closed ? "Open the app" : "Close the app")}</div>`,
  whatif: () => `<h2>Connection</h2><div class="choices">${CONNECTIONS.map(([k, l]) => choice("net", k, l, server.connection === k)).join("")}</div>
    <h2>Time</h2><p>The demo day starts at 09:18. Move it on to watch the countdown, or to see details go out of date while there is no signal.</p><div class="choices">${choice("time", "10", "10 minutes later")}${choice("time", "60", "1 hour later")}</div>
    <h2>The car and the app</h2>${toggle("driving", "Car is moving", driving, "Details pause until you are parked")}${toggle("closed", "App closed on the glasses", closed)}`,
  wearer: () => `<h2>Who is wearing the glasses</h2><p>Each driver receives only their own jobs. Fares, money, alerts and Smart Journey are never sent to a driver.</p><div class="choices">${choice("wear", "owner", "Owner", wearer === "owner")}${choice("wear", "sam", "Sam, driver", wearer === "sam")}${choice("wear", "alex", "Alex, driver", wearer === "alex")}${choice("wear", "new", "New glasses, not paired", wearer === "new")}</div>
    ${wearer === "new" ? `<h2>Pair them, as you would in the dashboard</h2><p>Type the code shown on the glasses and choose who they are for.</p><div class="code-entry"><input id="code" maxlength="9" autocomplete="off" autocapitalize="characters" aria-label="Code from the glasses" placeholder="Code"><select id="code-for" aria-label="Who they are for"><option value="owner">Owner</option><option value="sam">Sam</option><option value="alex">Alex</option></select><button class="act" data-act="pair" data-value="">Pair</button></div>` : ""}
    <h2>Practise driver steps</h2><p>The real build keeps these locked. Switched on here, they change invented jobs only and contact nobody.</p>${toggle("practice", "Let the glasses update invented jobs", server.practiceMode, "Open a job, go to Steps, then confirm")}
    ${server.wouldHaveSent.length ? `<p style="margin-top:12px">${server.wouldHaveSent.map(esc).join("<br>")}</p>` : ""}`,
  settings: () => {
    const s = server.settings;
    const list = [...server.store.devices.values()].filter((d) => d.id === device?.deviceId());
    return `<h2>Proposed Glasses section</h2><p>This is how it could look in your Owner Dashboard. It controls the simulator only. Everything would start switched off.</p><div class="choices" style="margin-bottom:10px">${choice("defaults", "", "Show the switched-off defaults")}${choice("demo", "", "Back to the demo settings")}</div>
    <div class="cols"><div>${toggle("enabled", "Glasses access", s.enabled, "Master switch. Off blocks every pair at once")}${toggle("readOnly", "Read only", s.readOnly, "Stops any change to a job from the glasses")}${toggle("showCustomerDetails", "Show passenger names and addresses", s.showCustomerDetails)}${toggle("showFinancials", "Show fares and money", s.showFinancials, "Owner’s glasses only")}</div>
    <div>${toggle("driver-sam", "Sam can use glasses", s.eligibleDriverKeys.includes("sam"))}${toggle("driver-alex", "Alex can use glasses", s.eligibleDriverKeys.includes("alex"))}${select("refreshSeconds", "Check for updates every", REFRESH_CHOICES, s.refreshSeconds, secs)}${select("concealAfterSeconds", "Hide details after", CONCEAL_CHOICES, s.concealAfterSeconds, secs)}</div></div>
    <h2>Paired glasses</h2>${list.map((d) => `<div class="device"><span><b>${esc(d.label)}</b><small>${esc(d.wearer.name)}${d.revokedAt ? ", removed" : ""}</small></span>${d.revokedAt ? "" : `<button class="act" data-act="revoke" data-value="${d.id}">Remove lost glasses</button>`}</div>`).join("") || "<p>None paired.</p>"}
    <h2>Alerts to show</h2><div class="cols">${(Object.keys(ALERT_KINDS) as AlertKind[]).map((k) => toggle(`alert-${k}`, ALERT_KINDS[k], s.alerts[k])).join("")}</div>`;
  },
};

function draw() {
  $("#tabs").innerHTML = TABS.map(([k, l]) => `<button role="tab" data-tab-to="${k}" aria-selected="${tab === k}">${l}</button>`).join("");
  $("#panel").innerHTML = PANELS[tab]();
  $("#scene").innerHTML = SCENES[scene].svg;
}
const say = (text: string) => { $("#log").textContent = text; };
const refresh = () => void app?.refresh();
function change(patch: Partial<GlassesSettings>) {
  server.updateSettings(patch);
  refresh();
}

$("#tabs").addEventListener("click", (e) => {
  const to = (e.target as HTMLElement).closest<HTMLElement>("[data-tab-to]")?.dataset.tabTo;
  if (to) { tab = to; say(""); draw(); }
});
$("#panel").addEventListener("click", async (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>("[data-act]");
  if (!b) return;
  const v = b.dataset.value ?? "";
  say("");
  switch (b.dataset.act) {
    case "jump":
      if (!app || wearer !== "owner") { closed = false; await wear("owner"); await new Promise((r) => setTimeout(r, 350)); }
      driving = false;
      app?.jumpTo(JUMPS[Number(v)][1]);
      world.scrollIntoView({ block: "nearest", behavior: "smooth" });
      break;
    case "scene": scene = v; break;
    case "alert":
      if (v === "unassigned") {
        const j = server.data.journeys.find((x) => x.id === "j8")!;
        if (j.assignmentStatus === "unassigned") { say("That journey already has no driver."); break; }
        Object.assign(j, { assignmentStatus: "unassigned", assignedDriverName: undefined, assignedDriverProfileKey: undefined });
      } else server.addAlert(v as Exclude<AlertKind, "unassigned">);
      refresh();
      say(closed ? "Nothing on the glasses: the app is closed. Your iPhone’s dashboard notification is unaffected." : wearer === "owner" ? `Sent: ${ALERT_KINDS[v as AlertKind]}.` : "Sent to the owner. This driver does not receive it.");
      break;
    case "closed": closed = v === "close"; open(); break;
    case "net": server.connection = v as Connection; refresh(); break;
    case "time": server.advance(Number(v)); refresh(); break;
    case "wear": await wear(v); break;
    case "pair": {
      const r = server.approve($<HTMLInputElement>("#code").value, $<HTMLSelectElement>("#code-for").value);
      say(r.ok ? "Paired. The glasses will sign in within a few seconds." : r.error);
      if (r.ok) wearer = $<HTMLSelectElement>("#code-for").value;
      if (!r.ok) return;
      break;
    }
    case "revoke": server.revoke(v); refresh(); say(`Removed ${DEMO_WEARERS[wearer]?.name ?? "these"} glasses. They are locked out on their next request.`); break;
    case "defaults": change(DEFAULT_GLASSES_SETTINGS); break;
    case "demo": change({ enabled: true, readOnly: true, eligibleDriverKeys: ["sam", "alex"], showFinancials: true, showCustomerDetails: true, alerts: Object.fromEntries(Object.keys(ALERT_KINDS).map((k) => [k, true])) as GlassesSettings["alerts"] }); break;
  }
  draw();
});
$("#panel").addEventListener("change", (e) => {
  const t = e.target as HTMLInputElement | HTMLSelectElement;
  if (t instanceof HTMLSelectElement) {
    if (t.dataset.select) change({ [t.dataset.select]: Number(t.value) });
    return;
  }
  const key = t.dataset.toggle;
  if (!key) return;
  const on = t.checked;
  if (key === "driving") { driving = on; app?.setDriving(on); }
  else if (key === "closed") { closed = on; open(); }
  else if (key === "practice") { server.practiceMode = on; change({ readOnly: !on }); }
  else if (key.startsWith("driver-")) {
    const d = key.slice(7);
    change({ eligibleDriverKeys: on ? [...server.settings.eligibleDriverKeys, d] : server.settings.eligibleDriverKeys.filter((k) => k !== d) });
  } else if (key.startsWith("alert-")) change({ alerts: { ...server.settings.alerts, [key.slice(6)]: on } });
  else change({ [key]: on });
});

server.updateSettings({ eligibleDriverKeys: ["sam", "alex"] });
draw();
void wear("owner");
/** For the automated screenshots. */
Object.assign(window, { glassesDemo: { server, jump: (s: Screen[]) => app?.jumpTo(s), wear, press, refresh, state: () => app?.state } });
