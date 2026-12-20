/**
 * Phone Address Search against REAL address results (no phone calls, no Google calls).
 *
 * scripts/fixtures/voice-address-live.json holds what the booking server's own address search
 * returned on 14 Dec 2026 for each query. This check replays them through the real
 * /voice/address-search handler, exactly as fonio would call it, and checks the general rules:
 *   - the caller's house number is kept, never swapped;
 *   - a postcode / Eircode / town the caller gave must match (spelling slips allowed);
 *   - misheard streets match by sound only inside the caller's postcode or town;
 *   - nothing is accepted without a question; nothing is read out from another town;
 *   - hotels, landmarks and airports still work as before.
 *
 * RECORD=1 lists any look-up the handler wanted that is not in the fixture file.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { handleVoiceAddressSearch, setVoiceAddressSuggestionSourceForTests } from "../workers/addresses/src/voice-address";
import type { AddressSuggestion } from "../shared/google-places";
import { collapseSpokenPostcode, parseSpokenAddress } from "../shared/voice-address-resolve";

type Row = [string, string, string, string];
const fixture = JSON.parse(readFileSync("scripts/fixtures/voice-address-live.json", "utf8")) as {
  queries: Record<string, Row[]>;
};
const missing = new Set<string>();

function suggestionsFor(query: string): AddressSuggestion[] {
  // Commas, spacing and letter case don't change what Google returns for a query.
  const norm = (v: string) => v.toLowerCase().replace(/,/g, " ").replace(/\s+/g, " ").trim();
  const key = Object.keys(fixture.queries).find((k) => norm(k) === norm(query));
  if (!key) {
    missing.add(query);
    return [];
  }
  return fixture.queries[key]!.map(([id, mainText, secondaryText, label]) => ({
    id: `ChIJ${id}`,
    label,
    address: label,
    mainText,
    secondaryText,
  }));
}

function memoryStore() {
  const kv = new Map<string, string>();
  return {
    async get(key: string) {
      return kv.get(key) ?? null;
    },
    async put(key: string, value: string) {
      kv.set(key, value);
    },
  } as unknown as KVNamespace;
}

async function addressSearch(placeQuery: string, role = "pickup") {
  const res = await handleVoiceAddressSearch(
    new Request("https://w/voice/address-search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ place_query: placeQuery, place_role: role }),
    }),
    { TRACKING_STORE: memoryStore(), GOOGLE_PLACES_API_KEY: "recorded-results-not-a-key" } as never,
  );
  return (await res.json()) as Record<string, any>;
}

type Case = {
  name: string;
  query: string;
  role?: "pickup" | "dropoff";
  status: "confirm" | "clarify" | "not_found" | "need_more";
  say?: RegExp;
  never?: RegExp;
  houseNumberCarried?: boolean;
};

const CASES: Case[] = [
  // ——— Housing developments, misheard street names, postcodes ———
  { name: "misheard street + town + postcode (live call 14 Dec)", query: "26 Brookdown Manor, Aghalee, BT67 9ZZ", status: "confirm", say: /^Is that 26 Brookvale Manor, Aghalee\?$/, never: /Manor Court|BT67 9ZY|Brookdown/ },
  { name: "misheard street + postcode, no town (live call 07:35)", query: "26 Brookdown Manor, BT67 9ZZ", status: "confirm", say: /^Is that 26 Brookvale Manor, Aghalee\?$/, never: /Manor Court|Moira|BT67 9ZY/ },
  { name: "misheard street + town, no postcode", query: "26 Brookdown Manor, Aghalee", status: "not_found", never: /Waterford|Cork|Monaghan|Kerry|Dublin/ },
  { name: "correct street + town", query: "26 Brookvale Manor, Aghalee", status: "confirm", say: /^Is that 26 Brookvale Manor, Aghalee\?$/ },
  { name: "correct street + postcode", query: "26 Brookvale Manor, BT67 9ZZ", status: "confirm", say: /^Is that 26 Brookvale Manor, Aghalee\?$/ },
  { name: "spoken postcode letter by letter", query: "26 Brookvale Manor, B T 6 7, 9 Z Z", status: "confirm", say: /^Is that 26 Brookvale Manor, Aghalee\?$/ },
  { name: "full address with postcode", query: "382 Exampleview Drive, Antrim BT41 1JJ", status: "confirm", say: /^Is that 382 Exampleview Drive, Antrim\?$/ },
  { name: "Park vs Road: a different street is never accepted", query: "14 Ashgrove Park, Glengormley", status: "not_found", never: /Ashgrove Road/ },
  { name: "postcode matches house, others in postcode not read out", query: "9 Church Road, Holywood BT18 9BU", status: "confirm", say: /^Is that 9 Church Road, Holywood\?$/, never: /\b(5|27|22|33|18) Church/ },
  { name: "wrong postcode given: town wins, other postcode never offered", query: "12 Station Road, Moira BT29 4AB", status: "confirm", say: /Station Road, Moira/, never: /Crumlin|BT29 4DA/ },
  // ——— Rural roads and towns (Google uses post towns) ———
  { name: "rural road, Portadown shown by Google as Craigavon", query: "45 Drumnagoon Road, Portadown", status: "confirm", say: /^Is that 45 Drumnagoon Road, Craigavon\?$/ },
  { name: "Road vs Drive on the same name", query: "112 Ballymacash Road, Lisburn", status: "confirm", say: /^Is that 112 Ballymacash Road, Lisburn\?$/, never: /Drive/ },
  { name: "road with North", query: "3 Carnmoney Road North, Newtownabbey", status: "confirm", say: /^Is that 3 Carnmoney Road North, Newtownabbey\?$/ },
  { name: "Main Street in Crumlin, not Glenavy", query: "8 Main Street, Crumlin", status: "confirm", say: /^Is that 8 Main Street, Crumlin\?$/, never: /Glenavy/ },
  { name: "Belfast Road in Antrim town, not Crumlin or Ballyclare", query: "21 Belfast Road, Antrim", status: "confirm", say: /^Is that 21 Belfast Road, Antrim\?$/, never: /Crumlin|Ballyclare/ },
  { name: "coast road village", query: "6 Coast Road, Ballygally", status: "confirm", say: /^Is that 6 Coast Road, Ballygally\?$/ },
  { name: "rural road", query: "17 Seacon Road, Ballymoney", status: "confirm", say: /^Is that 17 Seacon Road, Ballymoney\?$/ },
  { name: "misspelt town (Glengormly)", query: "10 Antrim Road, Glengormly", status: "confirm", say: /^Is that 10 Antrim Road, Glengormley\?$/ },
  { name: "misspelt town (Carrickfergas): other towns and streets dropped", query: "25 Victoria Road, Carrickfergas", status: "confirm", say: /^Is that 25 Victoria Road, Carrickfergus\?$/, never: /Sydenham|Ballyhalbert|Gardens|Crescent/ },
  { name: "Road vs Street", query: "40 Killinchy Road, Comber", status: "confirm", say: /^Is that 40 Killinchy Road, Comber\?$/, never: /Street/ },
  { name: "village under a post town", query: "4 Glenavy Road, Moira", status: "confirm", say: /^Is that 4 Glenavy Road, Moira\?$/ },
  { name: "Bangor, not Groomsport", query: "33 Donaghadee Road, Bangor", status: "confirm", say: /^Is that 33 Donaghadee Road, Bangor\?$/, never: /Groomsport/ },
  { name: "Larne Road, not Larne Road Link or Larne Street", query: "7 Larne Road, Ballymena", status: "confirm", say: /^Is that 7 Larne Road, Ballymena\?$/, never: /Link|Street/ },
  { name: "number on a side street is not the caller's house; street found, caller's number kept", query: "2 Shore Road, Greenisland", status: "confirm", say: /^Is that 2 Shore Road, Greenisland\?$/, never: /Lonsdale/, houseNumberCarried: true },
  { name: "rural road", query: "12 Ballymena Road, Ballymoney", status: "confirm", say: /^Is that 12 Ballymena Road, Ballymoney\?$/ },
  { name: "housing development, not the Grove", query: "7 Fernhill Heights, Belfast", status: "confirm", say: /^Is that 7 Fernhill Heights, Belfast\?$/, never: /Grove/ },
  { name: "city street", query: "1 Ormeau Embankment, Belfast", status: "confirm", say: /^Is that 1 Ormeau Embankment, Belfast\?$/ },
  { name: "Malone Road, not Upper / Avenue / Meadows", query: "50 Malone Road, Belfast", status: "confirm", say: /^Is that 50 Malone Road, Belfast\?$/, never: /Upper|Avenue|Meadows|Gardens/ },
  { name: "Upper ... Road", query: "15 Upper Newtownards Road, Belfast", status: "confirm", say: /^Is that 15 Upper Newtownards Road, Belfast\?$/ },
  { name: "town Google files elsewhere: not guessed", query: "2 Thornhill Crescent, Newtownabbey", status: "not_found", never: /Cork|Wicklow|Sligo|Kildare|The Crescent/ },
  { name: "street name not in that town: other streets never read out", query: "6 Moyola Drive, Magherafelt", status: "not_found", never: /Court|Gardens|Avenue|Moyola Road/ },
  { name: "village under a town", query: "3 Mullaghmore Road, Dungannon", status: "confirm", say: /^Is that 3 Mullaghmore Road, Dungannon\?$/ },
  { name: "only Republic results for a Portadown street: none offered", query: "20 Station Road, Portadown", status: "not_found", never: /Cork|Clondalkin|Portmarnock|Lusk/ },
  { name: "Enniskillen, not Irvinestown or Rosslea", query: "8 Church Street, Enniskillen", status: "confirm", say: /^Is that 8 Church Street, Enniskillen\?$/, never: /Irvinestown|Rosslea|Church Lane|Church Hill/ },
  { name: "Derry / Londonderry", query: "100 Strand Road, Derry", status: "confirm", say: /^Is that 100 Strand Road, (Londonderry|Derry)/ },
  { name: "Street, not Court / Terrace / Crescent", query: "4 Kilmorey Street, Newry", status: "confirm", say: /^Is that 4 Kilmorey Street, Newry\?$/, never: /Court|Terrace|Crescent|Kilkeel/ },
  { name: "hotel chain: the one asked for", query: "Hilton Belfast", status: "confirm", say: /Hilton Belfast/, never: /"say":"[^"]*(DoubleTree|Hampton)/ },
  { name: "airport hotel, not the terminal", query: "Radisson Blu Hotel Dublin Airport", role: "dropoff", status: "confirm", say: /Radisson Blu Hotel/ },
  { name: "airport car park is asked about, not swapped for the terminal", query: "Dublin Airport car park", status: "clarify", never: /"say":"Certainly. Is that Dublin Airport, Co\. Dublin\?"/ },
  { name: "university", query: "Queen's University Belfast", status: "confirm", say: /Queen's University Belfast/ },
  { name: "rural road", query: "12 Ballyrobert Road, Ballyclare", status: "confirm", say: /^Is that 12 Ballyrobert Road, Ballyclare\?$/ },
  { name: "flat number kept", query: "Flat 2, 15 University Street, Belfast", status: "confirm", say: /^Is that Flat 2, 15 University Street, Belfast\?$/, never: /Avenue|University Road|Square/ },
  { name: "University Street, not Avenue / Road / Square", query: "15 University Street, Belfast", status: "confirm", say: /^Is that 15 University Street, Belfast\?$/, never: /Avenue|University Road|Square/ },
  { name: "postcode without a space", query: "26 Brookvale Manor BT679ZZ", status: "confirm", say: /^Is that 26 Brookvale Manor, Aghalee\?$/ },
  { name: "postcode that doesn't exist: only the house with no conflicting postcode", query: "9 Church Road, Holywood BT18 9ZZ", status: "confirm", say: /^Is that 9 Church Road, Holywood\?$/, never: /Church (Green|heights|Avenue|Court)/ },
  { name: "Road, not Court", query: "12 Ballynahinch Road, Carryduff", status: "confirm", say: /^Is that 12 Ballynahinch Road, Carryduff\?$/, never: /Court/ },
  { name: "rural road", query: "5 Glenavy Road, Crumlin", status: "confirm", say: /^Is that 5 Glenavy Road, Crumlin\?$/ },
  { name: "rural road", query: "12 Lisnevenagh Road, Antrim", status: "confirm", say: /^Is that 12 Lisnevenagh Road, Antrim\?$/ },
  { name: "rural road Google can't find: nothing else read out", query: "8 Moneyrea Road, Comber", status: "not_found", never: /Moneyrea Street|Killyleagh|Coalisland|Morecambe|Telford/ },
  { name: "misspelt street (Stranmillas)", query: "22 Stranmillas Road, Belfast", status: "confirm", say: /^Is that 22 Stranmillis Road, Belfast\?$/, never: /Street|Court|Gardens|Kildare/ },
  { name: "airport hotel at Belfast International", query: "Maldron Hotel Belfast International Airport", status: "confirm", say: /Maldron Hotel/ },
  { name: "airport car park is asked about", query: "Belfast International Airport car park", status: "clarify", never: /"say":"Certainly\. Is that Belfast International Airport, Airport Rd/ },
  // ——— Republic of Ireland (Eircodes, towns) ———
  { name: "Dublin street with Eircode", query: "27 St Stephen's Green, Dublin 2, D02 K224", status: "confirm", say: /27 St Stephen's Green, Dublin/ },
  { name: "Dublin street", query: "15 Grafton Street, Dublin", status: "confirm", say: /^Is that 15 Grafton Street, Dublin\?$/ },
  { name: "ROI town", query: "5 Main Street, Swords", status: "confirm", say: /^Is that 5 Main Street, Swords\?$/ },
  { name: "Main Street in another village is not Dundalk", query: "10 Main Street, Dundalk", status: "not_found", never: /Haggardstown|Blackrock/ },
  { name: "venue with Eircode", query: "Croke Park D03 P6K7", status: "confirm", say: /Croke Park/ },
  { name: "Eircode that doesn't exist: the house with no conflicting Eircode", query: "27 St Stephen's Green, Dublin 2, D02 X999", status: "confirm", say: /27 Saint Stephen's Green, Dublin 2/ },
  { name: "ROI town street, not Close", query: "14 Barrack Street, Dundalk", status: "confirm", say: /^Is that 14 Barrack Street, Dundalk\?$/, never: /Close/ },
  { name: "Upper O'Connell Street (Google writes it the other way round)", query: "1 Upper O'Connell Street, Dublin 1", status: "confirm", say: /^Is that 1 O'Connell Street Upper, Dublin 1\?$/ },

  { name: "hotel with Eircode", query: "The Shelbourne D02 K224", role: "dropoff", status: "clarify", say: /Shelbourne/ },
  { name: "landmark with Eircode", query: "Guinness Storehouse D08 VF8H", role: "dropoff", status: "confirm", say: /Is that Guinness Storehouse/ },
  // ——— Hotels, landmarks, airports (unchanged behaviour) ———
  { name: "hotel", query: "Europa Hotel Belfast", status: "confirm", say: /Europa Hotel/ },
  { name: "hotel", query: "Culloden Estate Holywood", status: "clarify", say: /Culloden Estate/ },
  { name: "resort", query: "Galgorm Resort Ballymena", status: "confirm", say: /Galgorm/ },
  { name: "hotel", query: "Slieve Donard Hotel Newcastle", status: "confirm", say: /Slieve Donard/ },
  { name: "hotel", query: "Titanic Hotel Belfast", status: "confirm", say: /Titanic Hotel Belfast/ },
  { name: "hotel", query: "Shelbourne Hotel Dublin", role: "dropoff", status: "confirm", say: /Shelbourne Hotel/ },
  { name: "airport hotel is the hotel, not the airport (two Clayton hotels there: asks which)", query: "Clayton Hotel Dublin Airport", status: "clarify", say: /Clayton Hotel Dublin Airport/, never: /"say":"Certainly. Is that Dublin Airport/ },
  { name: "station", query: "Belfast Grand Central Station", status: "confirm", say: /Grand Central/ },
  { name: "arena", query: "SSE Arena Belfast", status: "confirm", say: /SSE Arena/ },
  { name: "airport (catalogue)", query: "Belfast International Airport", status: "confirm", say: /Belfast International/ },
  { name: "airport (catalogue)", query: "George Best Belfast City Airport", status: "confirm", say: /Belfast City/ },
  { name: "airport (catalogue)", query: "Dublin Airport", role: "dropoff", status: "confirm", say: /Dublin Airport/ },
  { name: "airport via Google: the airport itself, never the Viewpoint", query: "City of Derry Airport", status: "confirm", say: /^Certainly. Is that City of Derry Airport\?$/, never: /Viewpoint/ },
  { name: "bare Dublin", query: "Dublin", role: "dropoff", status: "clarify", say: /^Is that Dublin Airport or Dublin city centre\?$/ },
];

async function main() {
  // Spoken postcode helper
  assert.equal(collapseSpokenPostcode("26 Brookvale Manor, B T 6 7, 9 Z Z"), "26 Brookvale Manor, BT67 9ZZ");
  assert.equal(collapseSpokenPostcode("bt67 9 z z"), "BT67 9ZZ");
  assert.equal(collapseSpokenPostcode("BT41 1JJ Antrim"), "BT41 1JJ Antrim");
  assert.equal(parseSpokenAddress("number 26 Brookvale Manor, Aghalee").houseNumber, "26");
  assert.equal(parseSpokenAddress("27 St Stephen's Green, Dublin 2, D02 K224").code?.kind, "eircode");

  setVoiceAddressSuggestionSourceForTests(async (q) => suggestionsFor(q));
  let pass = 0;
  const failures: string[] = [];
  const rows: string[] = [];
  try {
    for (const c of CASES) {
      const body = await addressSearch(c.query, c.role);
      const said = String(body.say ?? "");
      const { query: _query, ...offered } = body;
      const everything = JSON.stringify(offered);
      const problems: string[] = [];
      if (body.status !== c.status) problems.push(`status ${body.status} (wanted ${c.status})`);
      if (c.say && !c.say.test(said)) problems.push(`say "${said}"`);
      if (c.never && c.never.test(everything)) problems.push(`offered something it must not: ${c.never}`);
      // House numbers: anything offered for a numbered address carries the caller's number.
      const spoken = parseSpokenAddress(c.query);
      if (spoken.houseNumber && (body.status === "confirm" || body.status === "clarify")) {
        for (const o of body.options ?? []) {
          const main = String(o.mainText ?? "").replace(/^(flat|apartment|apt|unit)\s*\w+,\s*/i, "");
          if (!main.startsWith(`${spoken.houseNumber} `)) problems.push(`option without caller's number: ${o.mainText}`);
        }
      }
      // Nothing is ever accepted without the caller's yes.
      if (body.status === "confirmed") problems.push("accepted without asking");
      rows.push(`${problems.length ? "FAIL" : "OK  "}  ${c.name}: "${c.query}" → ${body.status}${said ? ` "${said}"` : ""}`);
      if (problems.length) failures.push(`${c.name} — ${c.query}: ${problems.join("; ")}`);
      else pass += 1;
    }
  } finally {
    setVoiceAddressSuggestionSourceForTests(null);
  }
  console.log(rows.join("\n"));
  if (missing.size) {
    console.log(`\nLook-ups not in the fixture file (${missing.size}):\n${[...missing].map((q) => `  ${JSON.stringify(q)}`).join("\n")}`);
  }
  console.log(`\n${pass}/${CASES.length} address cases pass`);
  if (process.env.RECORD === "1") return;
  assert.equal(failures.length, 0, failures.join("\n"));
  console.log("check-voice-address-corpus: OK");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
