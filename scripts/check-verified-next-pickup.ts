/** Fictional, isolated read-only availability recovery tests. */
import assert from "node:assert/strict";
import { findVerifiedLaterPickup } from "../workers/addresses/src/smart-ops-handlers";
import { defaultBookingSettings } from "../workers/addresses/src/booking-settings-store";
import { defaultSmartOpsState } from "../workers/addresses/src/smart-ops-store";
import type { ReservationsEnv } from "../workers/addresses/src/booking-reservations-wiring";
const day = "2027-01-11", now = new Date(day+"T12:00:00Z");
const generic = { pickupLabel: "Belfast City Hall", dropoffLabel:"Dublin Airport", tripDate:day, tripTime:"12:30", vehicle:"Saloon", airportCode:"DUB", isFromAirport:false,
  pickupLat:54.5964,pickupLng:-5.9302,dropoffLat:53.4264,dropoffLng:-6.2499,routeDurationMinutes:120 };
const dublin = { ...generic, pickupLabel:"Dublin, Ireland", dropoffLabel:"Belfast City Hall", tripTime:"13:30", airportCode:null, pickupLat:53.3498,pickupLng:-6.2603,dropoffLat:54.5964,dropoffLng:-5.9302 };
const airport = {...dublin, pickupLabel:"Dublin Airport", airportCode:"DUB", isFromAirport:true,pickupLat:53.4264,pickupLng:-6.2499,tripTime:"14:00"};
const fixtureSettings = {...defaultBookingSettings(),minimumShortNoticeLeadHours:1};
let settings: unknown = fixtureSettings, state: unknown = defaultSmartOpsState(), ledgerFail=false;
let reservations: Record<string, unknown>[] = [];
let writes=0;
const store = { async get(key:string) {
  if(key==="booking:settings") return settings;
  if(key==="smart-ops:state") return state;
  return null;
}, async put(){writes++;throw Error("read-only");},async list(){return {keys:[],list_complete:true};} } as unknown as KVNamespace;
const env = { BOOKING_RESERVATIONS_MODE:"enforce", BOOKING_RESERVATIONS:{idFromName:()=>({}),get:()=>({fetch:async (_:string, init:RequestInit)=>{
  assert.equal(JSON.parse(String(init.body)).op,"list");
  return ledgerFail ? new Response("unavailable",{status:503}) : Response.json({ reservations, invalidSources:[],driverVersions:{} });
}})} } as unknown as ReservationsEnv;
const check = (booking=generic, leg:"outbound"|"return"="outbound", at=now, e=env) => findVerifiedLaterPickup({booking,leg,now:at,store,env:e});
async function main() {
  assert.deepEqual(await check(),{tripDate:day,tripTime:"13:00",flightLanding:false,requiresApproval:true});
  assert.deepEqual(await check(dublin as typeof generic),{tripDate:day,tripTime:"14:00",flightLanding:false,requiresApproval:true});
  assert.deepEqual(await check(airport),{tripDate:day,tripTime:"14:30",flightLanding:true,requiresApproval:true});
  reservations=[{ id:"fictional-hold",stage:"held",live:true,driver:"owner",vehicle:"owner-car",startMs:Date.parse(day+"T12:45:00Z"),endMs:Date.parse(day+"T13:35:00Z"),conflict:null }];
  const later=await check(); assert.ok(later && later.tripTime > "13:35", "existing held time is not a free slot");
  reservations=[];
  ledgerFail=true;assert.equal(await check(),null);ledgerFail=false;
  assert.equal(await check(generic,"outbound",now,{...env,BOOKING_RESERVATIONS_MODE:"off"}),null);
  state=null;assert.equal(await check(),null);state=defaultSmartOpsState();
  settings=null;assert.equal(await check(),null);settings=fixtureSettings;
  assert.equal(await check({...generic,routeDurationMinutes:0}),null);
  const midnight=await check({...generic,tripTime:"23:55"},"outbound",new Date(day+"T23:45:00Z"));
  assert.ok(midnight && midnight.tripDate==="2027-01-12","candidate carries next date");
  const back={...generic, tripTime:"14:00", returnJourney:true,returnDate: day,returnTime:"14:15"};
  assert.ok((await check(back,"return"))?.flightLanding,"return airport arrival is informational");
  assert.equal(await check(back),null,"cannot move outward beyond fixed return");
  assert.equal(writes,0);
  console.log("PASS generic lead, Dublin city and Airport, active hold, unknown state, midnight, return leg and no writes");
}
main().catch(e=>{console.error(e);process.exitCode=1;});
