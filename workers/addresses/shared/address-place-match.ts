/**
 * Does the address sent with a place id belong to that place? (#1451)
 *
 * A caller can put any address beside a real local id. The lookup that places the id returns the place's own address
 * too, at no extra charge, so the two are compared. Labels come from the same service, so a genuine pair always has a
 * street, town or postcode in common. A bare name ("Example Hall Hotel") often isn't in the place's address, so it
 * can't be judged and is let through.
 */
const COMMON = new Set(
  "street road avenue lane drive park place terrace court close gardens garden crescent way hill house square grove row mews walk the and unit flat apartment apt floor suite block hotel airport united kingdom ireland northern republic county north south east west upper lower main high church old new".split(" "),
);
const COUNTRY = /^(?:uk|gb|united kingdom|(?:northern |republic of )?ireland)$/i;

function words(value: string): Set<string> {
  const text = value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const found = new Set(text.split(/[^a-z0-9]+/).filter((word) => word.length > 2 && !/^\d+$/.test(word) && !COMMON.has(word)));
  for (const code of text.match(/\bbt\d{1,2}\s?\d[a-z]{2}\b/g) ?? []) found.add(code.replace(/\s/g, ""));
  return found;
}

/** False only when the address is specific enough to judge and has nothing in common with the place's own. */
export function addressFitsPlace(address: string, placeAddress: string | null | undefined): boolean {
  const parts = address.split(",").map((part) => part.trim()).filter((part) => part && !COUNTRY.test(part));
  if (parts.length < 2 && !/^\d/.test(parts[0] ?? "")) return true;
  const sent = words(address), found = words(placeAddress ?? "");
  if (!sent.size || !found.size) return true;
  return [...sent].some((word) => found.has(word));
}
