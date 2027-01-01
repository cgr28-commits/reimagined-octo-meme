import type { AlertView, DenyReason, JourneyView, Section, Snapshot } from "../core/contract";
import { ALERT_KINDS } from "../core/contract";
import { ago, clock, countdown, dayShort } from "./format";
import { html, type Html } from "./html";
import type { Screen } from "./nav";

export type ViewState = {
  snap: Snapshot;
  now: number;
  seenAlerts: Set<string>;
  action: { phase: "ready" | "sending" | "done" | "failed"; message: string };
};
type Tab = { id: string; label: string };

/* ---------- shared pieces ---------- */
const mark = {
  urgent: html`<svg class="mark" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 23 21H1Z"/><path class="cut" d="M11 9h2v6h-2zM11 16.5h2v2h-2z"/></svg>`,
  normal: html`<svg class="mark" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8"/></svg>`,
};

const head = (title: string, aside: unknown = null) => html`<header class="head"><h1>${title}</h1>${aside && html`<span class="aside">${aside}</span>`}</header>`;

const dock = (tabs: Tab[], active: string) =>
  html`<nav class="dock" role="tablist" aria-label="Pages">${tabs.map(
    (t) => html`<button role="tab" data-key="tab-${t.id}" data-tab="${t.id}" aria-selected="${t.id === active}">${t.label}</button>`,
  )}</nav>`;

const rows = (items: [string, unknown][]) =>
  html`<dl class="rows">${items.filter(([, v]) => v !== null && v !== "").map(([k, v]) => html`<div><dt>${k}</dt><dd>${v}</dd></div>`)}</dl>`;

const spine = (from: string, to: string) =>
  html`<ol class="spine"><li><span>Collect from</span><b>${from}</b></li><li><span>Take to</span><b>${to}</b></li></ol>`;

const note = (text: string) => html`<p class="note">${text}</p>`;
const empty = (title: string, text: string) => html`<div class="empty"><h2>${title}</h2><p>${text}</p></div>`;
/** A page with nothing to select still needs one control, or the next swipe has nowhere to land. */
const page = (name: string, ...body: unknown[]) => {
  const content = html`${body}`;
  return html`<main class="screen" data-screen="${name}">${content}${!content.value.includes("<button") && html`<nav class="dock"><button data-key="close" data-back>Close</button></nav>`}</main>`;
};
const panel = (...body: unknown[]) => html`<section class="panel" data-scroll>${body}</section>`;

function sectionProblem<T>(s: Section<T>, what: string): Html | null {
  if (s.state === "off") return empty("Switched off", `${s.reason}.`);
  if (s.state === "failed") return empty(`${what} did not load`, "These figures are missing, not zero. The glasses will try again.");
  return null;
}

const count = (s: Section<unknown[]>) => (s.state === "ok" ? String(s.data.length) : s.state === "failed" ? "!" : "Off");
const unseen = (alerts: Section<AlertView[]>, seen: Set<string>) => (alerts.state === "ok" ? alerts.data.filter((a) => !seen.has(a.id)) : []);
const people = (j: JourneyView) => `${j.passengers} ${j.passengers === 1 ? "passenger" : "passengers"}, ${j.suitcases} ${j.suitcases === 1 ? "bag" : "bags"}`;
const big = (target: string, now: number) => {
  const c = countdown(Date.parse(target), now);
  return html`<strong data-countdown="${target}">${c.value}<small>${c.unit}</small></strong>`;
};
export const countdownHtml = (target: string, now: number) => {
  const c = countdown(Date.parse(target), now);
  return html`${c.value}<small>${c.unit}</small>`.value;
};

/* ---------- screens ---------- */
function home(v: ViewState): Html {
  const { snap, now } = v;
  const next = snap.journeys.find((j) => j.id === snap.nextJourneyId);
  const open = unseen(snap.alerts, v.seenAlerts);
  const urgent = open.filter((a) => a.urgent).length;
  const tile = (key: string, go: string, label: string, value: unknown, cls = "") =>
    html`<button class="tile ${cls}" data-key="${key}" data-go="${go}"><span>${label}</span><b>${value}</b></button>`;
  const underway = next && next.status !== "idle";
  return page(
    "home",
    html`<h1 class="sr">My Airport Taxi NI</h1>`,
    html`<div class="clock"><time data-clock>${clock(now)}</time><span>${dayShort(now)}</span></div>`,
    next
      ? html`<button class="hero" data-key="next" data-go="journey" data-id="${next.id}">
          <span class="eyebrow">${underway ? next.statusLabel : next.collection ? "Next collection, booked arrival" : "Next collection"}</span>
          ${big(next.collectAt, now)}
          <span class="hero-line"><b>${clock(Date.parse(next.collectAt))}</b> ${next.collectArea}</span>
        </button>`
      : html`<div class="hero quiet"><span class="eyebrow">Next collection</span><strong>None</strong><span class="hero-line">No confirmed journeys ahead</span></div>`,
    html`<button class="today" data-key="today" data-go="today"><span><b>${snap.todayConfirmed}</b> confirmed today</span><span><b>${snap.todayRemaining}</b> remaining</span></button>`,
    html`<div class="tiles">
      ${tile("airports", "airports", "Airport collections", snap.collectionIds.length)}
      ${
        snap.role === "owner"
          ? [
              tile("alerts", "alerts", urgent ? "Urgent alerts" : "Alerts", snap.alerts.state === "ok" ? html`${urgent ? mark.urgent : ""}${urgent || open.length}` : count(snap.alerts), urgent ? "is-urgent" : ""),
              tile("smart", "smart", "Smart Journey", count(snap.smartJourney)),
              tile("money", "money", "Money", snap.money.state === "ok" ? snap.money.data.today.replace(/\.00$/, "") : snap.money.state === "failed" ? "!" : "Off"),
            ]
          : ""
      }
    </div>`,
  );
}

function journeyRow(j: JourneyView, go: string, sub: string, aside: string, first = false) {
  return html`<button class="row ${j.status === "completed" ? "is-done" : ""}" data-key="${go}-${j.id}" data-go="${go}" data-id="${j.id}" ${first ? html`data-first` : ""}>
    <time>${clock(Date.parse(j.collectAt))}</time><span class="row-main"><b>${j.collectArea}</b><span>${sub}</span></span><span class="row-aside">${aside}</span></button>`;
}

function today(v: ViewState): Html {
  const list = v.snap.todayJourneyIds.map((id) => v.snap.journeys.find((j) => j.id === id)!).filter(Boolean);
  const upNext = list.find((j) => j.status !== "completed");
  return page(
    "today",
    head("Today", `${v.snap.todayRemaining} of ${v.snap.todayConfirmed} remaining`),
    list.length
      ? html`<div class="list" data-scroll>${list.map((j) =>
          journeyRow(j, "journey", v.snap.role === "owner" ? (j.driverName ? `Driver: ${j.driverName}` : "No driver assigned") : (j.passengerName ?? j.reference), j.status === "completed" ? "Done" : j.status === "idle" ? "" : j.statusLabel, j === upNext),
        )}</div>`
      : empty("Nothing today", "No confirmed journeys for today."),
  );
}

function journey(v: ViewState, s: Screen): Html {
  const j = v.snap.journeys.find((x) => x.id === s.id);
  if (!j) return page("journey", head("Journey"), empty("No longer listed", "This journey was changed, cancelled or reassigned."));
  const tabs: Tab[] = [
    { id: "route", label: "Route" },
    { id: "details", label: "Details" },
    { id: "notes", label: "Notes" },
    ...(j.controls.length || (v.snap.role === "driver" && j.status !== "completed") ? [{ id: "steps", label: "Steps" }] : []),
  ];
  const tab = tabs.some((t) => t.id === s.tab) ? s.tab! : "route";
  const when = Date.parse(j.collectAt);
  const body: Record<string, () => Html> = {
    route: () => panel(html`<div class="when"><time>${clock(when)}</time>${j.status === "completed" ? html`<strong>Done</strong>` : big(j.collectAt, v.now)}</div>`, html`<p class="name">${j.passengerName ?? j.reference}</p>`, spine(j.collectFrom, j.destination)),
    details: () =>
      panel(
        rows([
          ["Booking", j.reference],
          ["Passengers", people(j)],
          ["Vehicle", j.vehicle],
          ["Status", j.statusLabel],
          ["Driver", v.snap.role === "owner" ? (j.driverName ?? "Not assigned") : null],
          ["Fare", j.fare && html`${j.fare.amount}<small>${j.fare.payment}</small>`],
          ["Your pay", j.driverPay],
        ]),
      ),
    notes: () => panel(j.instructions ? html`<p class="prose">${j.instructions}</p>` : empty("No special instructions", "Nothing was added to this booking.")),
    steps: () =>
      panel(
        html`<p class="eyebrow">Now</p><p class="name">${j.statusLabel}</p>`,
        v.snap.writeEnabled && j.controls.length
          ? j.controls.map((c) => html`<button class="primary" data-key="step" data-go="confirm" data-id="${j.id}" data-action="${c.action}">${c.label}</button>`)
          : html`<p class="lock">${j.controls.length ? html`Next step: <b>${j.controls[0].label}</b>. The glasses are read only, so update this on your phone.` : "Accept this job on your phone first."}</p>`,
        j.wifiNote && note(j.wifiNote),
      ),
  };
  return page("journey", head(dayShort(when) === dayShort(v.now) ? "Journey" : `Journey, ${dayShort(when)}`, j.collectArea), body[tab](), dock(tabs, tab));
}

function airports(v: ViewState): Html {
  const list = v.snap.collectionIds.map((id) => v.snap.journeys.find((j) => j.id === id)!).filter((j) => j?.collection);
  const day = (j: JourneyView) => (dayShort(Date.parse(j.collectAt)) === dayShort(v.now) ? "" : "Tomorrow");
  return page(
    "airports",
    head("Airport collections", list.length || null),
    list.length
      ? html`<div class="list" data-scroll>${list.map((j) => journeyRow(j, "airport", j.collection!.flightNumber || "No flight number", day(j) || (j.collection!.meetAndGreet ? "Meet & Greet" : "")))}</div>`
      : empty("No airport collections", "None left today or tomorrow."),
  );
}

function airport(v: ViewState, s: Screen): Html {
  const j = v.snap.journeys.find((x) => x.id === s.id);
  if (!j?.collection) return page("airport", head("Airport collection"), empty("No longer listed", "This collection was changed, cancelled or reassigned."));
  const c = j.collection;
  const tabs = [{ id: "flight", label: "Flight" }, { id: "passenger", label: "Passenger" }, { id: "meet", label: "Where to meet" }];
  const tab = tabs.some((t) => t.id === s.tab) ? s.tab! : "flight";
  const body: Record<string, () => Html> = {
    flight: () =>
      panel(
        html`<p class="eyebrow">Flight</p><p class="flight">${c.flightNumber || "Not given"}</p>`,
        rows([["Booked arrival", c.bookedArrival ? clock(Date.parse(c.bookedArrival)) : "Not given"], ["Collect at", c.bookedArrival === j.collectAt ? null : clock(Date.parse(j.collectAt))], ["Passenger", j.passengerName]]),
        note("Booked time only. Check the live flight in Flighty."),
      ),
    passenger: () => panel(html`<p class="name">${j.passengerName ?? j.reference}</p>`, rows([["Going to", j.destination], ["Party", people(j)], ["Meet & Greet", c.meetAndGreet ? "Yes, inside arrivals" : "No"]])),
    meet: () => panel(html`<p class="eyebrow">${c.meetAndGreet ? "Meet & Greet" : "Standard collection"}</p><p class="prose">${c.instructions}</p>`),
  };
  return page("airport", head(c.airport), body[tab](), dock(tabs, tab));
}

function alerts(v: ViewState): Html {
  const problem = sectionProblem(v.snap.alerts, "Alerts");
  const list = unseen(v.snap.alerts, v.seenAlerts);
  return page(
    "alerts",
    head("Alerts", problem ? null : `${list.length} open`),
    problem ??
      (list.length
        ? html`<div class="list" data-scroll>${list.map(
            (a) => html`<button class="row alert ${a.urgent ? "is-urgent" : ""}" data-key="alert-${a.id}" data-go="alert" data-id="${a.id}">${a.urgent ? mark.urgent : mark.normal}<span class="row-main"><span>${ALERT_KINDS[a.kind]}</span><b>${a.title}</b></span></button>`,
          )}</div>`
        : empty("No alerts", "Nothing needs you right now.")),
  );
}

function alert(v: ViewState, s: Screen): Html {
  const a = v.snap.alerts.state === "ok" ? v.snap.alerts.data.find((x) => x.id === s.id) : undefined;
  if (!a) return page("alert", head("Alert"), empty("Already dealt with", "This alert has been cleared."));
  const linked = a.journeyId && v.snap.journeys.some((j) => j.id === a.journeyId);
  return page(
    "alert",
    head(ALERT_KINDS[a.kind], ago(Date.parse(a.at), v.now)),
    panel(html`<p class="name alert-title ${a.urgent ? "is-urgent" : ""}">${a.urgent ? mark.urgent : ""}${a.title}</p>`, html`<p class="prose">${a.detail}</p>`),
    html`<nav class="dock">${linked && html`<button data-key="open" data-go="journey" data-id="${a.journeyId}">See journey</button>`}<button data-key="seen" data-seen="${a.id}">Hide on glasses</button></nav>`,
  );
}

function smart(v: ViewState): Html {
  const s = v.snap.smartJourney;
  const problem = sectionProblem(s, "Smart Journey");
  const list = s.state === "ok" ? s.data : [];
  return page(
    "smart",
    head("Smart Journey", problem ? null : "Planning only"),
    problem ??
      (list.length
        ? html`<div class="list" data-scroll>${list.map(
            (m) => html`<button class="row" data-key="match-${m.id}" data-go="match" data-id="${m.id}"><time>${m.pickupAt ? clock(Date.parse(m.pickupAt)) : "–"}</time><span class="row-main"><b>${m.collectFrom} to ${m.destination}</b><span>${m.provisional ? "Provisional" : m.rating === "good" ? "Good fit" : "Possible fit"}</span></span></button>`,
          )}</div>`
        : empty("No matches", "No empty drives can be filled at the moment.")),
  );
}

function match(v: ViewState, s: Screen): Html {
  const m = v.snap.smartJourney.state === "ok" ? v.snap.smartJourney.data.find((x) => x.id === s.id) : undefined;
  if (!m) return page("match", head("Smart Journey"), empty("No longer available", "The journey it depended on has changed."));
  const tabs = [{ id: "journey", label: "Journey" }, { id: "miles", label: "Miles" }, { id: "fare", label: "Fare" }];
  const tab = tabs.some((t) => t.id === s.tab) ? s.tab! : "journey";
  const unknown = (n: number | null, unit: string) => (n === null ? "Not known" : `${n} ${unit}`);
  const body: Record<string, () => Html> = {
    journey: () => panel(html`<div class="when"><time>${m.pickupAt ? clock(Date.parse(m.pickupAt)) : "–"}</time><strong>${m.pickupAt ? dayShort(Date.parse(m.pickupAt)) : ""}</strong></div>`, spine(m.collectFrom, m.destination), m.provisional && note("Provisional: depends on a booking that is not confirmed.")),
    miles: () => panel(html`<p class="eyebrow">Empty miles avoided, estimated</p><p class="flight">${unknown(m.emptyMilesSaved, "mi")}</p>`, rows([["Extra miles", unknown(m.extraMiles, "mi")], ["Extra time", unknown(m.extraMinutes, "min")]])),
    fare: () =>
      m.fare
        ? panel(html`<p class="eyebrow">Potential fare</p><p class="flight">${m.fare.offer.replace(/\.00$/, "")}</p>`, rows([["Normal fare", m.fare.normal], ["Discount", `${m.fare.saving} (${m.fare.percent}%)`]]), note("No offer has been made to anyone."))
        : empty("No discounted fare", `Reason: ${m.noFareReason}.`),
  };
  return page("match", head(m.provisional ? "Provisional fit" : m.rating === "good" ? "Good fit" : "Possible fit", "Planning only"), body[tab](), dock(tabs, tab));
}

function money(v: ViewState, s: Screen): Html {
  const problem = sectionProblem(v.snap.money, "Money");
  if (problem || v.snap.money.state !== "ok") return page("money", head("Money"), problem);
  const m = v.snap.money.data;
  const tabs = [{ id: "today", label: "Today" }, { id: "period", label: "Week, month" }, { id: "owed", label: "Owed" }];
  const tab = tabs.some((t) => t.id === s.tab) ? s.tab! : "today";
  const jobs = (n: number) => `${n} completed`;
  const body: Record<string, () => Html> = {
    today: () => panel(html`<p class="eyebrow">Revenue today</p><p class="flight">${m.today}</p>`, rows([["Journeys", jobs(m.completed.today)], ["Tomorrow, confirmed", m.tomorrowConfirmed]])),
    period: () => panel(rows([["This week", html`${m.week}<small>${jobs(m.completed.week)}</small>`], ["This month", html`${m.month}<small>${jobs(m.completed.month)}</small>`]]), note("Revenue from completed journeys, before costs.")),
    owed: () => panel(html`<p class="eyebrow">Outstanding payments</p><p class="flight">${m.outstandingTotal ?? "Not known"}</p>`, rows([["Bookings", m.outstandingCount]])),
  };
  return page("money", head("Money", "Owner only"), body[tab](), dock(tabs, tab));
}

function confirm(v: ViewState, s: Screen): Html {
  const j = v.snap.journeys.find((x) => x.id === s.id);
  const label = j?.controls.find((c) => c.action === s.action)?.label;
  const a = v.action;
  if (a.phase === "done" || a.phase === "failed" || !j || !label) {
    const done = a.phase === "done";
    return page("confirm", head(done ? "Updated" : "Not updated"), panel(html`<p class="name">${a.message || "This step has already been taken."}</p>`, html`<p class="prose">${done ? "The customer is told once, in the usual way." : "Nothing was changed."}</p>`), html`<nav class="dock"><button data-key="close" data-back>${done ? "Done" : "Close"}</button></nav>`);
  }
  return page(
    "confirm",
    head("Confirm step", clock(Date.parse(j.collectAt))),
    panel(html`<p class="eyebrow">${j.passengerName ?? j.reference}</p><p class="name">Mark as “${label}”?</p>`, html`<p class="prose">${a.phase === "sending" ? "Updating…" : a.message || "Swipe to Yes, then pinch. The customer gets the usual message."}</p>`),
    html`<nav class="dock"><button data-key="no" data-back data-first>No, not yet</button><button class="yes" data-key="yes" data-confirm ${a.phase === "sending" ? html`disabled` : ""}>Yes</button></nav>`,
  );
}

export function renderScreen(v: ViewState, s: Screen): Html {
  const ownerOnly = new Set(["alerts", "alert", "smart", "match", "money"]);
  if (ownerOnly.has(s.name) && v.snap.role !== "owner") return page("denied", head("Owner only"), empty("Not available", "This page is for the owner."));
  const screens: Record<string, (v: ViewState, s: Screen) => Html> = { home, today, journey, airports, airport, alerts, alert, smart, match, money, confirm };
  return (screens[s.name] ?? home)(v, s);
}

/* ---------- states outside the normal screens ---------- */
export const pairingScreen = (logo: Html, code: string | null, problem: string | null) =>
  page(
    "pairing",
    html`<div class="pair">${logo}${
      code
        ? html`<p>In your Owner Dashboard, open Settings, then Glasses, and enter this code</p><p class="code" aria-label="Pairing code">${code}</p><p class="note">The code lasts 5 minutes and works once.</p>`
        : html`<p class="name">${problem ?? "Getting a code…"}</p>`
    }</div>`,
    html`<nav class="dock"><button data-key="newcode" data-newcode>Get a new code</button></nav>`,
  );

const DENIED: Record<DenyReason, [string, string]> = {
  glasses_off: ["Glasses are switched off", "The owner can switch them on in the dashboard."],
  revoked: ["These glasses were removed", "Access has ended and the details here have been cleared."],
  expired: ["Please pair again", "This sign-in has ended. Pair the glasses to carry on."],
  driver_not_eligible: ["Not on the glasses list", "Ask the owner to add you in the dashboard."],
  unknown_device: ["Please pair these glasses", "This device is not signed in."],
};
export const deniedScreen = (logo: Html, reason: DenyReason) =>
  page("denied", html`<div class="pair">${logo}<p class="name">${DENIED[reason][0]}</p><p>${DENIED[reason][1]}</p></div>`, html`<nav class="dock">${reason === "glasses_off" || reason === "driver_not_eligible" ? html`<button data-key="retry" data-retry>Try again</button>` : html`<button data-key="newcode" data-newcode>Pair these glasses</button>`}</nav>`);

export const loadingScreen = (logo: Html, problem: string | null) =>
  page("loading", html`<div class="pair">${logo}<p class="name">${problem ?? "Loading your journeys…"}</p>${problem && html`<p>No details are kept on the glasses, so nothing can be shown until it reconnects.</p>`}</div>`, html`<nav class="dock"><button data-key="retry" data-retry>Try again</button></nav>`);

/** Shows no names, addresses or money. Also used while the vehicle is moving. */
export function quietScreen(v: ViewState, why: "idle" | "driving"): Html {
  const next = v.snap.journeys.find((j) => j.id === v.snap.nextJourneyId);
  const urgent = unseen(v.snap.alerts, v.seenAlerts).filter((a) => a.urgent).length;
  return page(
    why === "driving" ? "driving" : "quiet",
    html`<div class="quiet-face"><time data-clock>${clock(v.now)}</time>
      ${next && why === "idle" && html`<p class="quiet-next"><span>Next collection</span>${big(next.collectAt, v.now)}</p>`}
      ${why === "driving" && html`<p class="name">Paused while driving</p>`}
      ${urgent > 0 && html`<p class="quiet-urgent">${mark.urgent}${urgent} urgent</p>`}</div>`,
    html`<nav class="dock">${why === "idle" ? html`<button data-key="reveal" data-reveal>Show details</button>` : html`<button data-key="parked" data-parked>I am parked</button>`}</nav>`,
  );
}
