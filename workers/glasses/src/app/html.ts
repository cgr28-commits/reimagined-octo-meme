export class Html {
  constructor(readonly value: string) {}
}
const escape = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const part = (v: unknown): string =>
  v instanceof Html ? v.value : Array.isArray(v) ? v.map(part).join("") : v === null || v === undefined || v === false ? "" : escape(String(v));
/** Every value is escaped unless it is already Html, so booking text can never become markup. */
export const html = (strings: TemplateStringsArray, ...values: unknown[]) =>
  new Html(strings.reduce((out, s, i) => out + s + (i < values.length ? part(values[i]) : ""), ""));
