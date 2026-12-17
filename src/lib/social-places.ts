import { SERVED_AIRPORTS, type ServedAirportCode } from "../../shared/served-airports";

/** Well-known start and end points for advertised fares. Each is a fixed, findable place, so the fare is repeatable. */
export type SocialPlace = { id: string; label: string; address: string; airport?: ServedAirportCode };

export const SOCIAL_PLACES: SocialPlace[] = [
  ...(["BFS", "BHD", "DUB", "LDY"] as const).map((code) => {
    const a = SERVED_AIRPORTS.find((x) => x.code === code)!;
    return { id: code, label: code === "BFS" ? "Belfast International Airport" : code === "BHD" ? "Belfast City Airport" : a.name, address: a.formattedAddress, airport: code };
  }),
  { id: "belfast", label: "Belfast city centre", address: "Belfast City Hall, Donegall Square, Belfast, UK" },
  { id: "lisburn", label: "Lisburn city centre", address: "Bow Street, Lisburn, UK" },
  { id: "bangor", label: "Bangor city centre", address: "Main Street, Bangor, County Down, UK" },
  { id: "newtownabbey", label: "Glengormley", address: "Antrim Road, Glengormley, Newtownabbey, UK" },
  { id: "carrickfergus", label: "Carrickfergus", address: "Market Place, Carrickfergus, UK" },
  { id: "holywood", label: "Holywood", address: "High Street, Holywood, County Down, UK" },
  { id: "newtownards", label: "Newtownards", address: "High Street, Newtownards, UK" },
  { id: "antrim", label: "Antrim", address: "High Street, Antrim, UK" },
  { id: "ballymena", label: "Ballymena", address: "Church Street, Ballymena, UK" },
  { id: "larne", label: "Larne", address: "Main Street, Larne, UK" },
  { id: "newry", label: "Newry city centre", address: "Hill Street, Newry, UK" },
  { id: "armagh", label: "Armagh city centre", address: "Market Street, Armagh, UK" },
  { id: "derry", label: "Derry city centre", address: "Guildhall Street, Derry, UK" },
  { id: "coleraine", label: "Coleraine", address: "The Diamond, Coleraine, UK" },
  { id: "portrush", label: "Portrush", address: "Main Street, Portrush, UK" },
  { id: "newcastle", label: "Newcastle, Co. Down", address: "Main Street, Newcastle, County Down, UK" },
  { id: "dublin", label: "Dublin city centre", address: "O'Connell Street, Dublin 1, Ireland" },
];
