/**
 * Towns that share a name with a better-known place in Great Britain (Newcastle upon Tyne; Bangor, Wales). Their
 * page headings name the county (owner, 30 Dec 2026). Headings only: links, breadcrumbs, structured data and the
 * quote tool keep the town's own name.
 */
const HEADING_NAMES: Readonly<Record<string, string>> = {
  newcastle: "Newcastle, Co. Down",
  bangor: "Bangor, Co. Down",
};

export function townHeadingName(town: { slug: string; name: string }): string {
  return HEADING_NAMES[town.slug] ?? town.name;
}
