/** Executes the real Durable Object with isolated strongly-consistent in-memory storage. */
import {QuoteLeadCoordinator} from "../../workers/addresses/src/quote-lead-coordinator";
import {normalizeBookingSettings} from "../../workers/addresses/src/booking-settings-store";
import {normalizeSmartOpsState} from "../../workers/addresses/src/smart-ops-store";

type Stub={fetch:(input:string|Request,init?:RequestInit)=>Promise<Response>};

/**
 * The owner's availability for scripts about something else: they put his settings straight into the ordinary
 * store, so this answers with whatever is there, as an installation that was set up long ago would.
 * The real record is run in check-availability-settings-failsafe.ts.
 */
export const settledAvailability:Stub={fetch:async(input,init)=>{
  const request=new Request(input,init);
  const body=await request.json() as {record:string;mirror?:unknown;value?:unknown};
  if(request.url.endsWith("/availability-save")) return Response.json({state:"saved",value:body.value});
  const raw=(body.mirror as {value?:never}|undefined)?.value ?? null;
  return Response.json({state:"current",value:body.record==="booking:settings"?normalizeBookingSettings(raw):normalizeSmartOpsState(raw)});
}};

/** Lets a script's own stand-in coordinator answer for his availability too. */
export const withSettledAvailability=(ns:object):DurableObjectNamespace=>{
  const own=ns as {idFromName:(name:string)=>unknown;get:(id:unknown)=>unknown};
  return {...own,idFromName:(name:string)=>name==="availability-settings"?name:own.idFromName(name),get:(id:unknown)=>id==="availability-settings"?settledAvailability:own.get(id)} as unknown as DurableObjectNamespace;
};

/** `realAvailability`: run the real record too, starting with nothing saved. */
export function isolatedPaymentCoordinator({realAvailability=false}:{realAvailability?:boolean}={}): DurableObjectNamespace {
  const objects=new Map<string, QuoteLeadCoordinator>();
  return {
    idFromName:(name:string)=>name,
    get:(id:string)=>{
      if(id==="availability-settings" && !realAvailability) return settledAvailability;
      if(!objects.has(id)) {
        const data=new Map<string,unknown>(); let queue=Promise.resolve();
        const state={storage:{get:async(k:string)=>data.get(k),put:async(k:string,v:unknown)=>{data.set(k,structuredClone(v));},delete:async(k:string)=>data.delete(k),deleteAll:async()=>data.clear(),setAlarm:async()=>{}},blockConcurrencyWhile:<T>(fn:()=>Promise<T>):Promise<T>=>{const next=queue.then(fn);queue=next.then(()=>{},()=>{});return next;}};
        objects.set(id,new QuoteLeadCoordinator(state as unknown as DurableObjectState));
      }
      return {fetch:(input:string|Request,init?:RequestInit)=>objects.get(id)!.fetch(new Request(input,init))};
    },
  } as unknown as DurableObjectNamespace;
}
