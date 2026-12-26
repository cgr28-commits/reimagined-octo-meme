import type { ActionRequest, DenyReason, DriverAction, Snapshot } from "../core/contract";
import { ALERT_KINDS } from "../core/contract";
import { clock } from "./format";
import { isDirection, moveFocus } from "./focus";
import { Html, html } from "./html";
import type { Nav, Screen } from "./nav";
import { countdownHtml, deniedScreen, loadingScreen, pairingScreen, quietScreen, renderScreen, type ViewState } from "./screens";
import { TransportError, type Transport } from "./transport";
import logoSvg from "../../../../public/logo-wide.svg?raw";

const LOGO = new Html(`<span class="logo">${logoSvg}</span>`);
const REQUEST_TIMEOUT_MS = 12_000;
const TOAST_MS = 10_000;
/** "Yes" ignores a pinch that arrives as the confirm page opens. */
const CONFIRM_GUARD_MS = 800;

export type AppOptions = { root: HTMLElement; transport: Transport; nav: Nav; now: () => number; demo: boolean };
type Mode = { name: "loading" } | { name: "pairing"; code: string | null } | { name: "denied"; reason: DenyReason } | { name: "ready" };

export class GlassesApp {
  private mode: Mode = { name: "loading" };
  private snap: Snapshot | null = null;
  private problem: "offline" | "server" | null = null;
  private quiet: "idle" | "driving" | null = null;
  private seen = new Set<string>();
  private toast: { text: string; urgent: boolean } | null = null;
  private action: ViewState["action"] = { phase: "ready", message: "" };
  private pending: ActionRequest | null = null;
  private confirmOpenedAt = 0;
  private failures = 0;
  private focusMemory: string[] = [];
  private lastInput = Date.now();
  private request: AbortController | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private toastTimer: ReturnType<typeof setTimeout> | undefined;
  private tick: ReturnType<typeof setInterval> | undefined;
  private stopped = false;
  private screenEl = document.createElement("div");
  private statusEl = document.createElement("div");
  private toastEl = document.createElement("div");

  constructor(private o: AppOptions) {
    o.root.classList.add("lens");
    this.screenEl.className = "stage";
    this.statusEl.className = "status";
    this.statusEl.setAttribute("role", "status");
    this.toastEl.className = "toast";
    this.toastEl.setAttribute("role", "alert");
    o.root.replaceChildren(this.screenEl, this.statusEl, this.toastEl);
    o.root.addEventListener("keydown", this.onKey);
    o.root.addEventListener("click", this.onClick);
    o.root.addEventListener("focusin", this.onFocus);
    o.root.addEventListener("focusout", this.onBlur);
    document.addEventListener("visibilitychange", this.onVisibility);
    o.nav.onBack(() => {
      this.touch();
      this.render(this.focusMemory.pop());
    });
    this.resume();
  }

  /* ---------- lifecycle ---------- */
  private resume() {
    this.stopped = false;
    this.tick ??= setInterval(this.onTick, 1000);
    this.render();
    void this.refresh();
  }
  private pause() {
    clearInterval(this.tick);
    clearTimeout(this.refreshTimer);
    this.tick = undefined;
    this.request?.abort();
    this.request = null;
  }
  private onVisibility = () => {
    if (document.hidden) {
      this.pause();
      // Whoever looks next starts from the page without personal details.
      if (this.snap && !this.quiet) this.quiet = "idle";
      this.render();
    } else if (!this.stopped) this.resume();
  };
  destroy() {
    this.stopped = true;
    this.pause();
    clearTimeout(this.toastTimer);
    document.removeEventListener("visibilitychange", this.onVisibility);
    this.o.root.removeEventListener("keydown", this.onKey);
    this.o.root.removeEventListener("click", this.onClick);
    this.o.root.removeEventListener("focusin", this.onFocus);
    this.o.root.removeEventListener("focusout", this.onBlur);
    this.o.nav.dispose();
    this.clearData();
    this.o.root.replaceChildren();
  }
  private clearData() {
    this.snap = null;
    this.seen.clear();
    this.toast = null;
    this.pending = null;
    this.focusMemory = [];
    this.o.nav.reset();
  }

  private onTick = () => {
    const now = this.o.now();
    for (const el of this.screenEl.querySelectorAll("[data-clock]")) {
      const t = clock(now);
      if (el.textContent !== t) el.textContent = t;
    }
    for (const el of this.screenEl.querySelectorAll<HTMLElement>("[data-countdown]")) {
      const next = countdownHtml(el.dataset.countdown!, now);
      if (el.innerHTML !== next) el.innerHTML = next;
    }
    this.renderStatus();
    if (this.snap && !this.quiet && this.mode.name === "ready" && Date.now() - this.lastInput > this.snap.concealAfterSeconds * 1000) {
      this.quiet = "idle";
      this.render();
    }
  };

  /* ---------- data ---------- */
  private schedule(seconds: number) {
    clearTimeout(this.refreshTimer);
    if (!this.stopped && !document.hidden) this.refreshTimer = setTimeout(() => void this.refresh(), seconds * 1000);
  }

  private async call<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.request?.abort();
    const request = (this.request = new AbortController());
    const timer = setTimeout(() => request.abort(), REQUEST_TIMEOUT_MS);
    try {
      return await run(request.signal);
    } finally {
      clearTimeout(timer);
    }
  }

  async refresh(): Promise<void> {
    if (this.stopped) return;
    if (this.mode.name === "pairing") return this.pollPairing();
    let mine: AbortController | null = null;
    try {
      const next = await this.call((s) => {
        mine = this.request;
        return this.o.transport.snapshot(s);
      });
      if (this.stopped || mine !== this.request) return;
      this.failures = 0;
      this.problem = null;
      const first = !this.snap;
      this.announce(next);
      this.snap = next;
      this.mode = { name: "ready" };
      if (first) this.touch();
      this.render();
      this.schedule(next.refreshSeconds);
    } catch (error) {
      // A newer request, or pausing, replaced this one: it says nothing about the connection.
      if (this.stopped || mine !== this.request) return;
      const e = error instanceof TransportError ? error : new TransportError("server");
      if (e.kind === "denied") {
        this.clearData();
        this.quiet = null;
        this.mode = { name: "denied", reason: e.reason ?? "unknown_device" };
        this.render();
        if (e.reason === "glasses_off" || e.reason === "driver_not_eligible") this.schedule(60);
        return;
      }
      this.problem = e.kind;
      this.failures++;
      this.render();
      // 15 s, 30 s, 1 min … at most 5 min apart, to spare the battery while out of signal.
      this.schedule(Math.min(300, 15 * 2 ** (this.failures - 1)));
    }
  }

  private announce(next: Snapshot) {
    if (next.alerts.state !== "ok") return;
    if (!this.snap || this.snap.alerts.state !== "ok") return;
    const known = new Set(this.snap.alerts.data.map((a) => a.id));
    const fresh = next.alerts.data.filter((a) => !known.has(a.id) && !this.seen.has(a.id));
    if (!fresh.length) return;
    const top = fresh[0];
    this.toast = { text: this.quiet ? ALERT_KINDS[top.kind] : `${ALERT_KINDS[top.kind]}: ${top.title}`, urgent: top.urgent };
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      this.toast = null;
      this.renderStatus();
    }, TOAST_MS);
  }

  private async newCode() {
    this.mode = { name: "pairing", code: null };
    this.problem = null;
    this.render();
    try {
      const started = await this.call((s) => this.o.transport.startPairing(s));
      this.mode = { name: "pairing", code: started.code };
    } catch {
      this.problem = "offline";
    }
    this.render();
    this.schedule(3);
  }
  private async pollPairing() {
    if (this.mode.name !== "pairing" || !this.mode.code) return;
    try {
      const state = await this.call((s) => this.o.transport.checkPairing(s));
      if (state === "paired") {
        this.mode = { name: "loading" };
        this.render();
        return this.refresh();
      }
      if (state === "expired") return this.newCode();
    } catch {
      /* keep the code on screen and try again */
    }
    this.schedule(3);
  }

  private async confirmAction() {
    const s = this.o.nav.current;
    const j = this.snap?.journeys.find((x) => x.id === s.id);
    if (!j || !s.action || this.action.phase === "sending" || Date.now() - this.confirmOpenedAt < CONFIRM_GUARD_MS) return;
    // The same key is kept for a retry, so a lost reply cannot apply the step twice.
    if (this.pending?.journeyId !== j.id || this.pending.action !== s.action || this.pending.expectedStatus !== j.status) {
      this.pending = { journeyId: j.id, action: s.action as DriverAction, expectedStatus: j.status, idempotencyKey: crypto.randomUUID(), confirmed: true };
    }
    this.action = { phase: "sending", message: "" };
    clearTimeout(this.refreshTimer);
    this.render();
    try {
      const request = this.pending;
      const result = await this.call((signal) => this.o.transport.act(request, signal));
      this.action = result.ok ? { phase: "done", message: result.statusLabel } : { phase: "failed", message: result.message };
      this.pending = null;
    } catch (error) {
      if (error instanceof TransportError && error.kind === "denied") return this.refresh();
      this.action = { phase: "ready", message: "No reply, so this is not confirmed. Pinch Yes to try again; it will only count once." };
    }
    this.render("yes");
    this.schedule(1);
  }

  /* ---------- input ---------- */
  private touch() {
    this.lastInput = Date.now();
  }
  private onKey = (event: KeyboardEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    this.touch();
    if (isDirection(event.key)) {
      event.preventDefault();
      moveFocus(this.screenEl, event.key);
    } else if (event.key === "Enter" && event.repeat) event.preventDefault(); // a held pinch counts once
    else if (event.key === "Escape") this.back(); // desktop preview only; never sent by the glasses
  };
  /** Pages change as the swipe lands on their tab, so reading on needs no pinch. */
  private onFocus = (event: FocusEvent) => {
    for (const el of this.screenEl.querySelectorAll("[data-would-focus]")) el.removeAttribute("data-would-focus");
    const tab = (event.target as HTMLElement).dataset.tab;
    const s = this.o.nav.current;
    if (!tab || (event.target as HTMLElement).getAttribute("aria-selected") === "true") return;
    this.o.nav.replace({ ...s, tab });
    this.render(`tab-${tab}`);
  };
  /** Keep the selected control marked while the simulator's own buttons have focus. */
  private onBlur = (event: FocusEvent) => {
    const el = event.target as HTMLElement;
    if (el.isConnected && !this.o.root.contains(event.relatedTarget as Node | null)) el.setAttribute("data-would-focus", "");
  };
  private onClick = (event: MouseEvent) => {
    const el = (event.target as HTMLElement).closest<HTMLElement>("button");
    if (!el || !this.o.root.contains(el)) return;
    this.touch();
    const d = el.dataset;
    if (d.go) return this.open({ name: d.go, id: d.id, action: d.action }, d.key);
    if (d.tab) return el.focus();
    if ("back" in d) return this.back();
    if ("confirm" in d) return void this.confirmAction();
    if ("newcode" in d) return void this.newCode();
    if ("retry" in d) {
      this.mode = this.snap ? this.mode : { name: "loading" };
      this.problem = null;
      this.render();
      return void this.refresh();
    }
    if (d.seen) {
      this.seen.add(d.seen);
      return this.back();
    }
    if ("reveal" in d || "parked" in d) {
      this.quiet = null;
      this.render();
    }
  };
  back() {
    if (!this.quiet) this.o.nav.back();
  }
  open(screen: Screen, fromKey = "") {
    this.focusMemory.push(fromKey);
    this.o.nav.push(screen);
    if (screen.name === "confirm") {
      this.action = { phase: "ready", message: "" };
      this.confirmOpenedAt = Date.now();
    }
    this.render();
  }
  /** Simulator, or later a speed reading from the phone if the owner approves using location. */
  setDriving(on: boolean) {
    if (on) this.quiet = "driving";
    else if (this.quiet === "driving") this.quiet = "idle";
    this.render();
  }
  jumpTo(stack: Screen[]) {
    this.quiet = null;
    this.focusMemory = [];
    this.o.nav.reset();
    for (const s of stack) {
      this.focusMemory.push("");
      this.o.nav.push(s);
    }
    this.touch();
    this.render();
  }

  /* ---------- drawing ---------- */
  private render(focusKey?: string) {
    const held = this.screenEl.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.key : undefined;
    const before = this.screenEl.firstElementChild?.getAttribute("data-screen");
    const scroll = this.screenEl.querySelector("[data-scroll]")?.scrollTop ?? 0;
    const trouble = this.problem === "offline" ? "No connection" : this.problem === "server" ? "The booking system did not answer" : null;
    const v: ViewState | null = this.snap && { snap: this.snap, now: this.o.now(), seenAlerts: this.seen, action: this.action };
    const view =
      this.mode.name === "pairing"
        ? pairingScreen(LOGO, this.mode.code && `${this.mode.code.slice(0, 4)} ${this.mode.code.slice(4)}`, trouble)
        : this.mode.name === "denied"
          ? deniedScreen(LOGO, this.mode.reason)
          : !v
            ? loadingScreen(LOGO, trouble)
            : this.quiet
              ? quietScreen(v, this.quiet)
              : renderScreen(v, this.o.nav.current);
    this.screenEl.innerHTML = view.value;
    const same = this.screenEl.firstElementChild?.getAttribute("data-screen") === before;
    const find = (key?: string) => (key ? this.screenEl.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]:not([disabled])`) : null);
    const target =
      find(focusKey) ??
      // Never re-focus an old tab: landing on a tab opens it, which would undo a page change.
      (same && !held?.startsWith("tab-") ? find(held) : null) ??
      this.screenEl.querySelector<HTMLElement>('[aria-selected="true"]') ??
      this.screenEl.querySelector<HTMLElement>("[data-first]") ??
      this.screenEl.querySelector<HTMLElement>("button:not([disabled])");
    const scroller = this.screenEl.querySelector("[data-scroll]");
    if (same && scroller) scroller.scrollTop = scroll;
    // In the simulator the page has its own controls: only take focus if the lens had it, or nothing did.
    if (held !== undefined || document.activeElement === document.body || document.activeElement === null || focusKey) {
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: "nearest" });
    } else target?.setAttribute("data-would-focus", "");
    this.renderStatus();
  }

  private renderStatus() {
    const s = this.snap;
    const age = s ? this.o.now() - Date.parse(s.generatedAt) : 0;
    const old = !!s && age > Math.max(s.refreshSeconds * 3, 300) * 1000;
    const label =
      !s || this.mode.name !== "ready"
        ? ""
        : this.problem
          ? `${this.problem === "offline" ? "No connection" : "Not updating"}, showing ${clock(Date.parse(s.generatedAt))}`
          : old
            ? `Out of date, from ${clock(Date.parse(s.generatedAt))}`
            : `Updated ${clock(Date.parse(s.generatedAt))}`;
    const next = html`${this.o.demo && html`<b class="demo">Demo</b>`}${label && html`<span class="${this.problem || old ? "warn" : "ok"}">${label}</span>`}`.value;
    if (this.statusEl.innerHTML !== next) this.statusEl.innerHTML = next;
    const toast = this.toast && this.mode.name === "ready" ? html`<p class="${this.toast.urgent ? "is-urgent" : ""}">${this.toast.text}</p>`.value : "";
    if (this.toastEl.innerHTML !== toast) this.toastEl.innerHTML = toast;
  }

  get state() {
    return { mode: this.mode, quiet: this.quiet, screen: this.o.nav.current };
  }
}
