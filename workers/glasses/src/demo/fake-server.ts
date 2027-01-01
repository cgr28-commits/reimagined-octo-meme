/**
 * A pretend server that lives in the browser tab. It runs the real permission, pairing, alert and
 * write-lock code from src/core against invented bookings. It makes no network requests.
 */
import { TransportError, type Transport } from "../app/transport";
import { decideAction, type ActionLedger } from "../core/actions";
import type { ActionRequest, AlertKind } from "../core/contract";
import { approvePairing, authenticate, completePairing, memoryStore, revokeDevice, startPairing, type Wearer } from "../core/sessions";
import { DEMO_GLASSES_SETTINGS, normalizeGlassesSettings, type GlassesSettings } from "../core/settings";
import { buildSnapshot, type SnapshotContext, type SourceData } from "../core/snapshot";
import { bookingsFor, DEMO_ALERTS, DEMO_START, demoData } from "./data";

export type Connection = "good" | "slow" | "offline" | "server_error" | "partial";
export const DEMO_WEARERS: Record<string, Wearer> = {
  owner: { role: "owner", driverKey: "owner", name: "Owner" },
  sam: { role: "driver", driverKey: "sam", name: "Sam" },
  alex: { role: "driver", driverKey: "alex", name: "Alex" },
};

export class FakeServer {
  readonly store = memoryStore();
  settings: GlassesSettings = DEMO_GLASSES_SETTINGS;
  data: SourceData = demoData();
  connection: Connection = "good";
  /** Simulator only. Lets Colin practise driver steps on invented jobs; nothing is sent anywhere. */
  practiceMode = false;
  /** What the existing workflow would do after a step, for the simulator to show. */
  wouldHaveSent: string[] = [];
  private skew = DEMO_START - Date.now();
  private ledger: ActionLedger = new Map();
  private serial = 0;

  now = () => Date.now() + this.skew;
  advance(minutes: number) {
    this.skew += minutes * 60_000;
  }
  updateSettings(patch: Partial<GlassesSettings>) {
    this.settings = normalizeGlassesSettings({ ...this.settings, ...patch });
  }

  addAlert(kind: Exclude<AlertKind, "unassigned">) {
    this.data.alerts?.unshift({ ...DEMO_ALERTS[kind], id: `demo-${++this.serial}`, at: new Date(this.now()).toISOString() });
    if (kind === "cancellation") {
      const job = this.data.journeys.find((j) => j.id === "j4");
      if (job) job.cancelled = true;
      this.data.bookings = bookingsFor(this.data.journeys);
    }
  }

  context(wearer: Wearer): SnapshotContext {
    return { wearer, settings: this.settings, now: new Date(this.now()), writesReleased: this.practiceMode };
  }

  private async network(signal: AbortSignal) {
    const wait = this.connection === "slow" ? 2500 : 120;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, wait);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new TransportError("offline"));
      });
    });
    if (this.connection === "offline") throw new TransportError("offline");
    if (this.connection === "server_error") throw new TransportError("server");
  }

  /** One pair of glasses. The session token stays in here, as an HttpOnly cookie would. */
  connect(): Transport & { deviceId: () => string | null } {
    let cookie: string | null = null;
    let deviceId: string | null = null;
    let pairing: { code: string; deviceSecret: string } | null = null;
    const signedIn = async () => {
      const auth = await authenticate(this.store, this.settings, cookie, this.now());
      if (!auth.ok) throw new TransportError("denied", auth.reason);
      return auth.device.wearer;
    };
    return {
      deviceId: () => deviceId,
      startPairing: async (signal) => {
        await this.network(signal);
        const started = await startPairing(this.store, this.now());
        pairing = started;
        return { code: started.code, expiresAt: started.expiresAt };
      },
      checkPairing: async (signal) => {
        await this.network(signal);
        if (!pairing) return "expired";
        const result = await completePairing(this.store, pairing, this.now());
        if (result.state === "paired") {
          cookie = result.sessionToken;
          deviceId = result.deviceId;
          pairing = null;
        }
        return result.state;
      },
      snapshot: async (signal) => {
        await this.network(signal);
        const wearer = await signedIn();
        const data = this.connection === "partial" ? { ...this.data, bookings: null, smartJourney: { ...this.data.smartJourney, matches: null } } : this.data;
        // Through JSON, as over a real connection, so the app cannot reach back into server objects.
        return JSON.parse(JSON.stringify(buildSnapshot(data, this.context(wearer))));
      },
      act: async (request: ActionRequest, signal) => {
        await this.network(signal);
        const wearer = await signedIn();
        const journey = this.data.journeys.find((j) => j.id === request.journeyId);
        const { apply, ...result } = decideAction(request, journey, this.context(wearer), this.data.wifi, this.ledger) as ReturnType<typeof decideAction>;
        if (apply && journey) {
          journey.journeyStatus = apply;
          this.wouldHaveSent.unshift(`${result.ok ? result.statusLabel : ""} (${journey.customerReference}): the live system would send its usual customer message once.`);
          this.data.bookings = bookingsFor(this.data.journeys);
        }
        return result as never;
      },
    };
  }

  /** Skip the code screen in the simulator by pairing as this wearer straight away. */
  async connectAs(key: string) {
    const transport = this.connect();
    const quiet = new AbortController().signal;
    const before = { connection: this.connection, settings: this.settings };
    this.connection = "good";
    this.settings = { ...this.settings, enabled: true, eligibleDriverKeys: ["sam", "alex"] };
    const { code } = await transport.startPairing(quiet);
    approvePairing(this.store, this.settings, { code, wearer: DEMO_WEARERS[key] }, this.now());
    await transport.checkPairing(quiet);
    this.connection = before.connection;
    this.settings = before.settings;
    return transport;
  }

  approve(code: string, key: string) {
    return approvePairing(this.store, this.settings, { code, wearer: DEMO_WEARERS[key] }, this.now());
  }
  revoke(deviceId: string) {
    return revokeDevice(this.store, deviceId, this.now());
  }
}
