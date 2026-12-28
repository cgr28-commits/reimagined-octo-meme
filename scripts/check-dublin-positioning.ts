/** Fictional, read-only checks for Colin's two-hour Belfast→Dublin physical lead. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { nearDublinPositioningLegs, dublinPriorCandidate, dublinLocalConnectionFits, isDublinPosition } from "../shared/dublin-positioning";
import { DEFAULT_SMART_OPS_CONFIG } from "../shared/smart-ops-config";
import { DUBLIN_POSITIONING_REASON, DUBLIN_POSITIONING_MESSAGE, toPublicCustomerSmartAvailability,
  isCustomerSmartAvailabilityUnavailableMessage } from "../shared/customer-smart-availability";
import { newDublinPositioningGate, enforceCustomerSmartAvailabilityGate } from "../workers/addresses/src/smart-ops-handlers";
import { defaultSmartOpsState } from "../workers/addresses/src/smart-ops-store";
import { defaultBookingSettings } from "../workers/addresses/src/booking-settings-store";
import type { SmartOccupiedJob } from "../shared/smart-conflict";
import type { ReservationsEnv } from "../workers/addresses/src/booking-reservations-wiring";

const day = "2027-01-11", now = new Date(day+"T12:00:00Z");
const airport = { pickupLabel: "Dublin Airport", dropoffLabel: "Belfast City Hall",
  tripDate: day, tripTime: "14:29", vehicle: "Saloon", airportCode: "DUB", isFromAirport: true,
  pickupLat: 53.4264, pickupLng: -6.2499, dropoffLat: 54.5964, dropoffLng: -5.9302, routeDurationMinutes: 120 };
const city = { ...airport, pickupLabel: "Dublin, Ireland", pickupLat: 53.3498, pickupLng: -6.2603,
  isFromAirport: false, airportCode: null, tripTime: "13:59" };
assert.equal(nearDublinPositioningLegs(airport, now, 30).length, 1, "149 minutes refused");
assert.equal(nearDublinPositioningLegs({ ...airport, tripTime: "14:30" }, now, 30).length, 0, "150 minutes allowed");
assert.equal(nearDublinPositioningLegs(city, now, 30).length, 1, "119 minutes refused");
assert.equal(nearDublinPositioningLegs({ ...city, tripTime: "14:00" }, now, 30).length, 0, "120 minutes allowed");
assert.equal(nearDublinPositioningLegs({ ...airport, vehicle: "7 Seater Minibus" }, now, 30).length, 0);
assert.equal(nearDublinPositioningLegs({ ...airport, vehicle: "Business Class" }, now, 30).length, 0);
assert.equal(nearDublinPositioningLegs({ ...airport, pickupLabel: "Dublin Road, Belfast", pickupLat: 54.5964, pickupLng: -5.9302, isFromAirport: false }, now, 30).length, 0);
assert.equal(isDublinPosition(undefined, "Dublin Road, Belfast"), false);
assert.equal(nearDublinPositioningLegs({...city,pickupLat:54.5964,pickupLng:-5.9302},now,30).length,1,"Dublin locality protects even if request coordinates disagree");
assert.equal(isDublinPosition({lat:54.5964,lng:-5.9302},"Dublin Airport"),false,"contradictory prior location is not proof");
assert.equal(isDublinPosition(undefined, "Dublin Airport (DUB)"), true);
assert.equal(isDublinPosition(undefined, "Example Hotel, Dublin 2, Ireland"), true);
assert.equal(nearDublinPositioningLegs({ ...airport, tripDate: "2027-07-05", tripTime: "15:30" }, new Date("2027-07-05T12:00:00Z"), 30).length, 0, "BST 150 min");
const reverse = { ...airport, pickupLabel: "Belfast City Hall", dropoffLabel: "Dublin Airport", pickupLat: 54.5964, pickupLng: -5.9302, dropoffLat: 53.4264, dropoffLng: -6.2499, isFromAirport: false, tripTime: "12:15", returnJourney: true, returnDate: day, returnTime: "14:29" };
assert.equal(nearDublinPositioningLegs(reverse, now, 30)[0]?.leg, "return");
assert.equal(nearDublinPositioningLegs({ ...reverse, returnJourney: false }, now, 30).length, 0, "Dublin drop-off alone unchanged");
console.log("PASS exact 120/150 minute boundary, BST, geography, return-only leg, other vehicles and local routes");

const clock = new Date(day+"T11:45:00Z"), prior: SmartOccupiedJob = {
  id: "position-fictional-job", pickupLabel: "Belfast City Hall", dropoffLabel: "Dublin Airport",
  pickup: {lat:54.5964,lng:-5.9302}, dropoff:{lat:53.4264,lng:-6.2499},
  tripDate: day, tripTime: "10:00", durationMinutes:120, routeDurationMinutes:120,
  airportCode:"DUB", isFromAirport:false, vehicle:"Saloon", paymentStatus:"paid",
};
const local = { ...airport, tripTime: "12:15" };
const leg = nearDublinPositioningLegs(local, clock, 30)[0]!;
const candidate = dublinPriorCandidate(leg, [prior])!;
assert.ok(candidate);
const fit = (l = leg, c = candidate, priorVerified = true) => dublinLocalConnectionFits({
  leg:l,previous:c,occupied:[prior],config:DEFAULT_SMART_OPS_CONFIG,now:clock,priorVerified,
});
assert.equal(fit(), true, "confirmed same-airport 15 minute gap, no second buffer");
assert.equal(fit(nearDublinPositioningLegs({...local,tripTime:"12:14"},clock,30)[0]!), false);
assert.equal(fit(leg,candidate,false), false, "unknown owner location never qualifies");
assert.equal(dublinPriorCandidate(leg,[{...prior,tripDate:"2027-01-10"}]),null, "yesterday not proof");
assert.equal(dublinPriorCandidate(leg,[{...prior,dropoffLabel:"Belfast City Hall",dropoff:prior.pickup}]),null);
assert.equal(dublinPriorCandidate(leg,[prior,{...prior,id:"position-later",tripTime:"10:30",dropoffLabel:"Belfast City Hall",dropoff:prior.pickup}]),null);
const data = new Map<string, unknown>([
  [`track:day:${day}`, ["fictional-token"]],
  ["track:job:fictional-token", { token:"fictional-token", paymentReference:prior.id, journeyLeg:"outbound", pickupAt:day+"T10:00", assignmentStatus:"unassigned" }],
]);
const store = { async get(key:string, type?:string) { const v=data.get(key); return v == null ? null : type==="json" ? v : JSON.stringify(v); },
  async put() { throw new Error("read-only fixture"); }, async list() { return {keys:[],list_complete:true}; } } as unknown as KVNamespace;
const reservation = { id:"position-fake-reservation",live:true,stage:"confirmed",driver:"owner",vehicle:"owner-car",
  paymentReference:prior.id,startMs:candidate.startMs-30*60000,endMs:candidate.endMs+30*60000,conflict:null };
let entries: Record<string,unknown>[]=[reservation], ledgerUnavailable=false, invalidSources: Record<string,unknown>[]=[];
const env = { BOOKING_RESERVATIONS_MODE:"enforce", BOOKING_RESERVATIONS:{
  idFromName:()=>({}),get:()=>({fetch:async (_u:string, init:RequestInit)=>{
    assert.equal(JSON.parse(String(init.body)).op,"list","read-only ledger query");
    return ledgerUnavailable ? new Response("unavailable",{status:503}) : Response.json({reservations:entries,invalidSources,driverVersions:{}});
  }})
} } as unknown as ReservationsEnv;
async function main() {
  const check = (booking=local, at=clock, withEnv:ReservationsEnv | undefined=env) =>
    newDublinPositioningGate({store,booking,now:at,positioningEnv:withEnv,state:defaultSmartOpsState(),settings:defaultBookingSettings(),occupied:[prior]});
  assert.equal(await check(),null,"confirmed owner job and ledger allow a valid local connection");
  assert.equal((await check({...local,tripTime:"12:14"}))?.reason,DUBLIN_POSITIONING_REASON);
  ledgerUnavailable=true; assert.equal((await check())?.reason,DUBLIN_POSITIONING_REASON); ledgerUnavailable=false;
  invalidSources=[{sourceRef:prior.id,reason:"rescheduled"}]; assert.equal((await check())?.reason,DUBLIN_POSITIONING_REASON); invalidSources=[];
  entries=[{...reservation,driver:"other"}]; assert.equal((await check())?.reason,DUBLIN_POSITIONING_REASON);
  entries=[reservation,{id:"manual-fixture",live:true,stage:"confirmed",driver:"owner",startMs:candidate.endMs,endMs:leg.pickupMs}];
  assert.equal((await check())?.reason,DUBLIN_POSITIONING_REASON,"intervening commitment invalidates proof");
  entries=[reservation];
  data.set("smart-journey:choices:v1",{items:{[prior.id+">end"]:{choice:"return_home",setAt:"2027-01-10T12:00:00Z"}}});
  assert.equal((await check())?.reason,DUBLIN_POSITIONING_REASON,"return home invalidates proof");
  data.delete("smart-journey:choices:v1");
  data.set("track:job:fictional-token",{token:"fictional-token",paymentReference:prior.id,journeyLeg:"outbound",pickupAt:day+"T10:00",assignmentStatus:"pending"});
  assert.equal((await check())?.reason,DUBLIN_POSITIONING_REASON);
  const completedClock = new Date(day+"T12:02:00Z");
  data.set("track:job:fictional-token",{token:"fictional-token",paymentReference:prior.id,journeyLeg:"outbound",pickupAt:day+"T10:00",assignmentStatus:"unassigned",journeyStatus:"completed",journeyCompletedAt:day+"T12:01:00Z"});
  assert.equal((await check(local,completedClock))?.reason,DUBLIN_POSITIONING_REASON,"a completed job without a stay plan is not current location");
  data.set("smart-journey:choices:v1",{items:{[prior.id+">end"]:{choice:"stay",setAt:"2027-01-11T10:00:00Z"}}});
  assert.equal((await check(local,completedClock))?.reason,DUBLIN_POSITIONING_REASON,"actual 12:01 completion needs 15 minutes, not scheduled 12:00");
  assert.equal(await check({...local,tripTime:"12:16"},completedClock),null,"recent actual completion with stay and full gap");
  // Exercise the existing central customer gate, not just the pure helper; ordinary
  // under-minimum-notice review still works for a local journey.
  const actualGate = await enforceCustomerSmartAvailabilityGate({store,positioningEnv:{},booking:airport,now});
  assert.equal(actualGate.reason,DUBLIN_POSITIONING_REASON);
  assert.equal(actualGate.blocked,true);
  const normal = await enforceCustomerSmartAvailabilityGate({store,positioningEnv:{},booking:{...airport,pickupLabel:"Belfast City Hall",pickupLat:54.5964,pickupLng:-5.9302,airportCode:null,isFromAirport:false},now});
  assert.equal(normal.blocked,false);
  const blocked=await newDublinPositioningGate({booking:airport,now});
  assert.equal(blocked?.reason,DUBLIN_POSITIONING_REASON);
  assert.equal(toPublicCustomerSmartAvailability(blocked!).positioningBlocked,true);
  assert.equal(toPublicCustomerSmartAvailability(blocked!).customerMessage,DUBLIN_POSITIONING_MESSAGE);
  assert.equal(isCustomerSmartAvailabilityUnavailableMessage(DUBLIN_POSITIONING_MESSAGE),true);
  assert.equal(toPublicCustomerSmartAvailability(blocked!).alternativeTimes.length,0,"never moves flight landing");
  assert.equal(await newDublinPositioningGate({booking:{...airport,tripTime:"14:30"},now}),null);
  const worker=readFileSync("workers/addresses/src/index.ts","utf8"), card=readFileSync("src/components/QuoteCard.tsx","utf8");
  assert.match(worker,/availabilityGate.reason !== "dublin_positioning" &&/);
  assert.match(worker,/positioningEnv: reuseExistingApprovedPage \? undefined : env/);
  const approvalCheckout = worker.slice(worker.indexOf("const shortNoticeBlocked ="), worker.indexOf("if (shortNoticeBlocked)"));
  assert.match(approvalCheckout,/blockedCustomerSmartAvailabilityResponse/);
  assert.match(approvalCheckout,/Boolean\(record.checkoutId && record.paymentUrl\)/);
  assert.doesNotMatch(approvalCheckout,/booking,\s*true/);
  assert.match(worker,/const availabilityBlocked = await blockedCustomerSmartAvailabilityResponse\([\s\S]{0,150}?booking,\s*\);/,"final fresh checkout always checks physical lead");
  assert.match(card,/result\.blocked && \(!isMinimumNoticeRequest \|\| result\.positioningBlocked\)/);
  assert.match(card,/!availabilityBlock\.positioningBlocked/);
  console.log("PASS confirmed owner + ledger proof; pending/other/unavailable/intervening/go-home refused; hard public flag, no suggested flight time, no new-checkout bypass for an owner-approved payment link");
}
main().catch(e=>{console.error(e);process.exitCode=1});
