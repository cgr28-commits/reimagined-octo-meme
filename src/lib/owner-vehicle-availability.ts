/**
 * Owner Dashboard: live availability by vehicle. Display only.
 *
 * The Availability page used to show one status for everything, and counted a block on the
 * 7-Seater alone as if nobody could book (26 Dec 2026: "UNAVAILABLE UNTIL TOMORROW 00:00" while
 * Saloon and Estate were open). This works the status out once for each vehicle, with the same
 * split the booking engine uses (`evaluateSmartAvailability` in shared/smart-conflict.ts):
 *
 *   - Saloon and Estate share the owner's diary: his availability rules (the quick controls
 *     included) and the unavailable periods that name no vehicle.
 *   - The 7-Seater and Business Class each have their own diary: only the periods saved for
 *     that vehicle ("Block 7-Seater only", "Block Executive only" in Fares & pricing).
 *   - Business Class has no request path through a block: `shouldForceShortNotice` (the Worker's
 *     short-notice-handlers.ts) refuses it inside a period of either kind, so either kind shows
 *     here as unavailable.
 *
 * How each vehicle is sold (the switches in Fares & pricing) is a label beside its status: "On
 * request" or "Not offered online". It is never treated as a block. A vehicle that is not offered
 * online is left out of the headline, because no customer can pick it whatever its diary says.
 *
 * Nothing here decides a booking, a price or a payment. It reads the saved rules and periods
 * and describes them; the engine's own functions do the working out.
 */
import {
  availabilityResourceForVehicle,
  filterUnavailablePeriodsForResource,
  type AvailabilityResource,
} from "../../shared/availability-resource";
import { classifyPickupLeadWindow, normalizeUnavailablePeriodMode, parseLondonLocalStored, type UnavailablePeriod } from "../../shared/booking-notice";
import {
  describeUnavailableDate,
  formatLondonLocalFromInstant,
  resolveCurrentAvailabilityStatus,
  type CurrentAvailabilityState,
  type SmartAvailabilityException,
  type SmartAvailabilityRule,
} from "../../shared/smart-availability";
import { businessClassInstantFromMiles, type OwnerPricingSettings } from "../../shared/owner-pricing-config";
import { ownerMorningStartMinutes, setOwnerMorningStart } from "../../shared/owner-morning-start";
import { addDaysYmd } from "../../shared/upcoming-jobs";

export type OwnerVehicleKey = "saloon" | "estate" | "minibus" | "executive";

/**
 * The four vehicles on the website, in the order they are shown. `vehicleType` is the name the
 * booking engine is given, so each row follows the diary the engine puts that vehicle on.
 */
export const OWNER_AVAILABILITY_VEHICLES: ReadonlyArray<{
  key: OwnerVehicleKey;
  label: string;
  vehicleType: string;
}> = [
  { key: "saloon", label: "Saloon", vehicleType: "Standard Saloon (1–4 passengers)" },
  { key: "estate", label: "Estate", vehicleType: "Estate Car (1–4 passengers)" },
  { key: "minibus", label: "7-Seater", vehicleType: "Minibus (5–7 passengers)" },
  { key: "executive", label: "Business Class", vehicleType: "Executive Saloon (1–4 passengers)" },
];

/** A saved unavailable period, as the dashboard holds it. No `resource` means the owner's diary. */
export type OwnerAvailabilityPeriod = Pick<UnavailablePeriod, "id" | "startLocal" | "endLocal"> & {
  mode?: unknown;
  resource?: string | null;
};

/** How a vehicle is sold on the website. `label` is null when it is simply booked online. */
export type OwnerVehicleSelling = { offered: boolean; label: string | null };
export type OwnerVehiclesSelling = Record<OwnerVehicleKey, OwnerVehicleSelling>;

export const OWNER_VEHICLE_ON_REQUEST_LABEL = "On request";
export const OWNER_VEHICLE_NOT_OFFERED_LABEL = "Not offered online";

const BOOKED_ONLINE: OwnerVehicleSelling = { offered: true, label: null };

/**
 * The switches in Fares & pricing, read as the website reads them: the 7-Seater is offered only when
 * switched on, Business Class unless switched off, and Business Class can be on request below a
 * distance. Saloon and Estate are always booked online.
 */
export function ownerVehiclesSelling(settings: Pick<OwnerPricingSettings, "minibus" | "executive">): OwnerVehiclesSelling {
  const notOffered: OwnerVehicleSelling = { offered: false, label: OWNER_VEHICLE_NOT_OFFERED_LABEL };
  const onRequest: OwnerVehicleSelling = { offered: true, label: OWNER_VEHICLE_ON_REQUEST_LABEL };
  const miles = businessClassInstantFromMiles(settings);
  return {
    saloon: BOOKED_ONLINE,
    estate: BOOKED_ONLINE,
    minibus: settings.minibus.publicEnabled !== true ? notOffered : settings.minibus.requestQuote === true ? onRequest : BOOKED_ONLINE,
    executive:
      settings.executive.publicEnabled === false
        ? notOffered
        : settings.executive.requestQuote === true
          ? onRequest
          : miles > 0
            ? { offered: true, label: `${OWNER_VEHICLE_ON_REQUEST_LABEL} under ${miles} miles` }
            : BOOKED_ONLINE,
  };
}

export type OwnerVehicleAvailability = {
  key: OwnerVehicleKey;
  label: string;
  /** False when the vehicle is switched off in Fares & pricing: it is left out of the headline. */
  offered: boolean;
  /** "On request", "On request under 50 miles" or "Not offered online". Null when booked online. */
  sellingLabel: string | null;
  /** The diary this vehicle is booked against. */
  resource: AvailabilityResource;
  state: CurrentAvailabilityState;
  /** Europe/London `YYYY-MM-DDTHH:mm` when the current restriction ends. Null when available. */
  untilLocal: string | null;
  /** "Available", "Request only" or "Unavailable". */
  stateLabel: string;
  /** "until 15:00", "until tomorrow 00:00", "until Fri 12 Feb 08:00". Null when available. */
  untilText: string | null;
  /** The two together: "Available", "Request only until 15:00", "Unavailable until tomorrow 00:00". */
  statusText: string;
};

/**
 * checking: not loaded yet. unknown: could not be loaded, so nothing is claimed either way.
 * unconfirmed: the diaries are known, but not which vehicles are offered online.
 */
export type OwnerAvailabilityOverall = "available" | "partial" | "unavailable" | "unconfirmed" | "checking" | "unknown";

export type OwnerAvailabilityOverview = {
  /**
   * Vehicles not offered online are not counted.
   * available: every vehicle is available.
   * unavailable: every vehicle is blocked. Nothing can be booked for a pickup now.
   * partial: anything in between, a request-only vehicle included.
   */
  overall: OwnerAvailabilityOverall;
  headline: string;
  detail: string;
  vehicles: OwnerVehicleAvailability[];
  /** Saloon and Estate: the diary the quick controls and "Available now" act on. */
  ownerDiaryState: CurrentAvailabilityState;
  /** Saloon and Estate pickups the website still takes as a request while they are blocked. Null when there are none. */
  requestNote?: string | null;
  /** A block or request-only period saved for the 7-Seater or Business Class alone is running. */
  vehicleOnlyRestriction: boolean;
};

export const OWNER_AVAILABILITY_ALL_AVAILABLE_HEADLINE = "AVAILABLE NOW";
export const OWNER_AVAILABILITY_PARTIAL_HEADLINE = "PARTIALLY AVAILABLE";

/** Shown under the rows: what the status covers. */
export const OWNER_AVAILABILITY_SCOPE_NOTE =
  "For pickups from now. Later dates and times can still be booked unless a rule or block covers them.";

/** Shown while a 7-Seater or Business Class restriction is running: where it was set. */
export const OWNER_AVAILABILITY_VEHICLE_BLOCKS_NOTE =
  "7-Seater and Business Class blocks are set in Fares & pricing.";

export const OWNER_AVAILABILITY_CHECKING_HEADLINE = "CHECKING…";
export const OWNER_AVAILABILITY_UNKNOWN_HEADLINE = "STATUS NOT LOADED";

/** The switches in Fares & pricing could not be read: the diaries are shown, what customers can book is not claimed. */
export const OWNER_AVAILABILITY_UNCONFIRMED_HEADLINE = "ONLINE STATUS NOT CONFIRMED";
export const OWNER_AVAILABILITY_SELLING_UNKNOWN_NOTE =
  "Could not load which vehicles are on request or not offered online, so this does not say what customers can book.";

const RESOURCES: AvailabilityResource[] = ["owner", "minibus", "executive"];

function untilLabel(untilLocal: string, todayYmd: string): string {
  const ymd = untilLocal.slice(0, 10);
  const time = untilLocal.slice(11, 16);
  if (ymd === todayYmd) return time;
  if (ymd === addDaysYmd(todayYmd, 1)) return `tomorrow ${time}`;
  return `${describeUnavailableDate(ymd, todayYmd)} ${time}`;
}

function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

/** "available", "available on request" or "available, on request under 50 miles". */
function openText(vehicle: OwnerVehicleAvailability): string {
  if (!vehicle.sellingLabel) return "available";
  const joiner = vehicle.sellingLabel === OWNER_VEHICLE_ON_REQUEST_LABEL ? " " : ", ";
  return `available${joiner}${lowerFirst(vehicle.sellingLabel)}`;
}

/** Vehicles that share the same words are named together, in the order they are shown. */
function groupNames(vehicles: OwnerVehicleAvailability[], textOf: (vehicle: OwnerVehicleAvailability) => string) {
  const groups: Array<{ text: string; names: string[] }> = [];
  for (const vehicle of vehicles) {
    const text = textOf(vehicle);
    const existing = groups.find((group) => group.text === text);
    if (existing) existing.names.push(vehicle.label);
    else groups.push({ text, names: [vehicle.label] });
  }
  return groups;
}

const STATE_LABEL: Record<CurrentAvailabilityState, string> = {
  available: "Available",
  request_only: "Request only",
  unavailable: "Unavailable",
};

function instantOf(local: string): number {
  return parseLondonLocalStored(local)?.getTime() ?? Number.POSITIVE_INFINITY;
}

/**
 * The live status of each vehicle and the one line above them.
 *
 * Built on `resolveCurrentAvailabilityStatus`, asked once per diary with only that diary's rules
 * and periods. That is the split `evaluateSmartAvailability` makes for a customer's booking, so a
 * vehicle shown here as unavailable is one the website refuses for an ordinary booking, and no other.
 * The one exception, a short-notice request, is worked out by `shortNoticeRequestsDuringBlock`.
 */
export function resolveCurrentAvailabilityStatusByVehicle(input: {
  rules: SmartAvailabilityRule[];
  exceptions?: SmartAvailabilityException[];
  legacyPeriods?: OwnerAvailabilityPeriod[] | null;
  /** From `ownerVehiclesSelling`. Null: could not be read, so only the diaries are described. Left out: every vehicle counts. */
  selling?: OwnerVehiclesSelling | null;
  now?: Date;
}): OwnerAvailabilityOverview {
  const now = input.now ?? new Date();
  const todayYmd = formatLondonLocalFromInstant(now).slice(0, 10);

  const byResource = new Map<AvailabilityResource, { state: CurrentAvailabilityState; untilLocal: string | null }>();
  for (const resource of RESOURCES) {
    const ownerDiary = resource === "owner";
    const periods = filterUnavailablePeriodsForResource(input.legacyPeriods, resource);
    const status = resolveCurrentAvailabilityStatus({
      rules: ownerDiary ? input.rules : [],
      exceptions: ownerDiary ? input.exceptions : [],
      legacyPeriods:
        resource === "executive" ? periods.map((period) => ({ ...period, mode: "no_availability" })) : periods,
      now,
    });
    byResource.set(resource, { state: status.state, untilLocal: status.untilLocal });
  }

  const vehicles: OwnerVehicleAvailability[] = OWNER_AVAILABILITY_VEHICLES.map((vehicle) => {
    const resource = availabilityResourceForVehicle(vehicle.vehicleType);
    const status = byResource.get(resource) ?? { state: "available" as const, untilLocal: null };
    const untilLocal = status.state === "available" ? null : status.untilLocal;
    const stateLabel = input.selling === null && status.state === "available" ? "Not blocked" : STATE_LABEL[status.state];
    const untilText = untilLocal ? `until ${untilLabel(untilLocal, todayYmd)}` : null;
    const selling = input.selling?.[vehicle.key] ?? BOOKED_ONLINE;
    return {
      key: vehicle.key,
      label: vehicle.label,
      offered: selling.offered,
      sellingLabel: selling.label,
      resource,
      state: status.state,
      untilLocal,
      stateLabel,
      untilText,
      statusText: untilText ? `${stateLabel} ${untilText}` : stateLabel,
    };
  });

  const ownerDiaryState = byResource.get("owner")?.state ?? "available";
  const vehicleOnlyRestriction = vehicles.some(
    (vehicle) => vehicle.offered && vehicle.resource !== "owner" && vehicle.state !== "available",
  );
  const offered = vehicles.filter((vehicle) => vehicle.offered);
  const notOffered = vehicles.filter((vehicle) => !vehicle.offered).map((vehicle) => vehicle.label);
  const notOfferedText = notOffered.length ? ` ${joinNames(notOffered)} not offered online.` : "";
  const shared = { vehicles, ownerDiaryState, vehicleOnlyRestriction };

  if (input.selling === null) {
    // Every vehicle's diary is closed: nothing can be booked, whatever is offered. No time is given,
    // because the first to come back may be one that is not offered.
    const allBlocked = vehicles.every((vehicle) => vehicle.state === "unavailable");
    const diaries = groupNames(vehicles.filter((vehicle) => vehicle.state !== "available"), (vehicle) => lowerFirst(vehicle.statusText))
      .map((group) => `${joinNames(group.names)} ${group.text}.`);
    const open = vehicles.filter((vehicle) => vehicle.state === "available").map((vehicle) => vehicle.label);
    if (open.length) diaries.push(`${joinNames(open)} not blocked.`);
    return {
      overall: allBlocked ? "unavailable" : "unconfirmed",
      headline: allBlocked ? "UNAVAILABLE" : OWNER_AVAILABILITY_UNCONFIRMED_HEADLINE,
      detail: [...diaries, allBlocked ? "Customers cannot book any vehicle now." : OWNER_AVAILABILITY_SELLING_UNKNOWN_NOTE].join(" "),
      ...shared,
    };
  }

  if (offered.every((vehicle) => vehicle.state === "available")) {
    const labelled = groupNames(offered.filter((vehicle) => vehicle.sellingLabel), (vehicle) => lowerFirst(vehicle.sellingLabel ?? ""));
    const everything = notOffered.length ? "All vehicles you offer online are available." : "All vehicles available.";
    const sold = labelled.map((group) => ` ${joinNames(group.names)} ${group.text}.`).join("");
    return {
      overall: "available",
      headline: OWNER_AVAILABILITY_ALL_AVAILABLE_HEADLINE,
      detail: sold || notOfferedText ? `${everything}${sold}${notOfferedText}` : `${everything} Customers can book normally.`,
      ...shared,
    };
  }

  if (offered.every((vehicle) => vehicle.state === "unavailable")) {
    // Red lasts until the first vehicle comes back, not until the last one does.
    const firstBack = offered
      .map((vehicle) => vehicle.untilLocal)
      .filter((value): value is string => Boolean(value))
      .sort((a, b) => instantOf(a) - instantOf(b) || a.localeCompare(b))[0];
    const until = firstBack ? untilLabel(firstBack, todayYmd) : "";
    return {
      overall: "unavailable",
      headline: until ? `UNAVAILABLE UNTIL ${until.toUpperCase()}` : "UNAVAILABLE",
      detail: `Customers cannot book any vehicle${until ? ` until ${until}` : ""}.${notOfferedText}`,
      ...shared,
    };
  }

  // Partly available: name what is restricted and until when, then what is still open.
  const groups = groupNames(offered.filter((vehicle) => vehicle.state !== "available"), (vehicle) => lowerFirst(vehicle.statusText));
  const open = groupNames(offered.filter((vehicle) => vehicle.state === "available"), openText);
  const sentences = [...groups, ...open].map((group) => `${joinNames(group.names)} ${group.text}.`);
  return {
    overall: "partial",
    headline: OWNER_AVAILABILITY_PARTIAL_HEADLINE,
    detail: `${sentences.join(" ")}${notOfferedText}`,
    ...shared,
  };
}

const MINUTE_MS = 60_000;

/** Longer than any journey offered online: a saved block starting later than this cannot affect one. */
const LONGEST_JOURNEY_MS = 6 * 60 * MINUTE_MS;

/** Pickups from `from` (included) to `to` (not). `finishBy`: when the next saved block starts, if a journey could run into it. */
export type OwnerRequestWindow = { from: string; to: string; finishBy: string | null };

/**
 * A quick block or rule does not stop a short-notice Saloon or Estate request: inside the owner's
 * minimum notice the website sends it to him to approve (`decideCustomerSmartAvailabilityGate`). A
 * saved "no availability" period does stop it, and so does a pickup that is too soon. Returns the
 * pickup times that get through the block now running.
 *
 * Worked out with the website's own rule, to the minute, because customers can choose any minute.
 * Asking about every minute is slow on a phone, so the block is cut at every moment the answer can
 * change: each whole hour from now (the lead time, the notice and the steps in how long the owner has
 * to answer are all whole hours), midnight, and the start and end of each saved period. Inside a piece
 * only one thing can still change it, once: the overnight rule, which turns pickups away until the
 * owner has had time to answer in the morning. So the first and last minute of a piece say whether it
 * changes, and halving finds the minute. A window of any length is found, however short.
 * Reads only; nothing here changes what is allowed.
 */
export function shortNoticeRequestsDuringBlock(input: {
  rules: SmartAvailabilityRule[];
  exceptions?: SmartAvailabilityException[];
  legacyPeriods?: OwnerAvailabilityPeriod[] | null;
  noticeHours: number;
  leadHours: number;
  /** When the owner starts approving in the morning, "HH:MM". Missing: 07:00, as on the website. */
  morningStart?: string | null;
  now: Date;
}): OwnerRequestWindow[] {
  const periods = filterUnavailablePeriodsForResource(input.legacyPeriods, "owner");
  const ownerRules = { rules: input.rules, exceptions: input.exceptions ?? [], legacyPeriods: [] };
  const block = resolveCurrentAvailabilityStatus({ ...ownerRules, now: input.now });
  if (block.state !== "unavailable") return [];
  const nowMs = input.now.getTime();
  const start = Math.ceil(nowMs / MINUTE_MS) * MINUTE_MS;
  // Nothing later than the notice (48 hours at most) is a short-notice request.
  const end = Math.min(block.untilLocal ? instantOf(block.untilLocal) : Infinity, start + 49 * 60 * MINUTE_MS);

  const requested = (at: number): boolean => {
    const pickup = new Date(at);
    const local = formatLondonLocalFromInstant(pickup);
    return (
      classifyPickupLeadWindow(local.slice(0, 10), local.slice(11, 16), input.now, input.noticeHours, input.leadHours) === "short_notice" &&
      resolveCurrentAvailabilityStatus({ rules: [], exceptions: [], legacyPeriods: periods, now: pickup }).state !== "unavailable"
    );
  };

  const cuts = new Set<number>([start, end]);
  for (let at = start; at < end; at += 60 * MINUTE_MS) cuts.add(at);
  const today = formatLondonLocalFromInstant(input.now).slice(0, 10);
  for (let day = 1; day <= 3; day += 1) cuts.add(instantOf(`${addDaysYmd(today, day)}T00:00`));
  for (const period of periods) for (const local of [period.startLocal, period.endLocal]) cuts.add(instantOf(local));
  const ordered = [...cuts].filter((at) => at >= start && at <= end).sort((a, b) => a - b);

  // The morning start is one shared setting for every overnight rule: use his, then put it back.
  const previousMorningStart = ownerMorningStartMinutes();
  setOwnerMorningStart(input.morningStart);
  const open: Array<{ from: number; to: number }> = [];
  try {
    const add = (from: number, to: number) => {
      const last = open[open.length - 1];
      if (last && last.to === from) last.to = to;
      else open.push({ from, to });
    };
    for (let i = 0; i + 1 < ordered.length; i += 1) {
      const from = ordered[i]!;
      const to = ordered[i + 1]!;
      const atFirst = requested(from);
      const atLast = requested(to - MINUTE_MS);
      if (atFirst && atLast) add(from, to);
      if (atFirst === atLast) continue;
      let same = from;
      let changed = to - MINUTE_MS;
      while (changed - same > MINUTE_MS) {
        const middle = same + Math.floor((changed - same) / (2 * MINUTE_MS)) * MINUTE_MS;
        if (requested(middle) === atFirst) same = middle;
        else changed = middle;
      }
      if (atFirst) add(from, changed);
      else add(changed, to);
    }
  } finally {
    setOwnerMorningStart(previousMorningStart);
  }

  // The website refuses a journey that would still be running when a saved block starts.
  const savedStarts = periods
    .filter((period) => normalizeUnavailablePeriodMode(period.mode) === "no_availability")
    .map((period) => period.startLocal);
  return open.map((run) => ({
    from: formatLondonLocalFromInstant(new Date(run.from)),
    to: formatLondonLocalFromInstant(new Date(run.to)),
    finishBy: savedStarts.filter((local) => instantOf(local) > run.from && instantOf(local) < run.to - MINUTE_MS + LONGEST_JOURNEY_MS).sort()[0] ?? null,
  }));
}

/**
 * What the Availability page and the Jobs card both show. Until the rules AND the saved periods are
 * loaded nothing is claimed: a failed load used to read as "AVAILABLE NOW" with nothing behind it.
 */
export function resolveOwnerAvailabilityView(input: {
  rules: SmartAvailabilityRule[] | null;
  exceptions?: SmartAvailabilityException[];
  periods: OwnerAvailabilityPeriod[] | null;
  selling: OwnerVehiclesSelling | null;
  /** The owner's short-notice settings, from the same saved settings as the periods. */
  notice?: { noticeHours: number; leadHours: number; morningStart?: string | null } | null;
  /** The first load has finished, whether it worked or not. */
  settled: boolean;
  now: Date;
}): OwnerAvailabilityOverview {
  if (!input.rules || !input.periods) {
    const base = { vehicles: [], ownerDiaryState: "available" as const, vehicleOnlyRestriction: false };
    return input.settled
      ? {
          overall: "unknown",
          headline: OWNER_AVAILABILITY_UNKNOWN_HEADLINE,
          detail: "Your availability could not be loaded, so nothing is shown. This does not mean bookings are blocked. It will try again by itself.",
          ...base,
        }
      : { overall: "checking", headline: OWNER_AVAILABILITY_CHECKING_HEADLINE, detail: "Loading your availability.", ...base };
  }
  const overview = resolveCurrentAvailabilityStatusByVehicle({
    rules: input.rules,
    exceptions: input.exceptions,
    legacyPeriods: input.periods,
    selling: input.selling,
    now: input.now,
  });
  const requests = input.notice
    ? shortNoticeRequestsDuringBlock({ rules: input.rules, exceptions: input.exceptions, legacyPeriods: input.periods, ...input.notice, now: input.now })
    : [];
  if (!requests.length) return overview;
  const today = formatLondonLocalFromInstant(input.now).slice(0, 10);
  const times = joinNames(
    requests.map((run) => {
      const finish = run.finishBy ? ` (if the journey ends by ${untilLabel(run.finishBy, today)})` : "";
      return `from ${untilLabel(run.from, today)} until ${untilLabel(run.to, today)}${finish}`;
    }),
  );
  return {
    ...overview,
    requestNote: `Exception: Saloon and Estate pickups ${times} can still be requested, for you to approve.`,
  };
}
