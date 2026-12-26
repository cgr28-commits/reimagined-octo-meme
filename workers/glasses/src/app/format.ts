const fmt = (options: Intl.DateTimeFormatOptions) => {
  const f = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", ...options });
  return (ms: number) => f.format(new Date(ms));
};
export const clock = fmt({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
export const dayShort = fmt({ weekday: "short", day: "numeric", month: "short" });

export function countdown(targetMs: number, nowMs: number): { value: string; unit: string } {
  const min = Math.ceil((targetMs - nowMs) / 60_000);
  if (min <= -60) return { value: `${Math.floor(-min / 60)} h ${-min % 60}`, unit: "min past collection time" };
  if (min < 0) return { value: `${-min}`, unit: "min past collection time" };
  if (min === 0) return { value: "Now", unit: "" };
  if (min < 60) return { value: `${min}`, unit: "min" };
  const h = Math.floor(min / 60);
  if (h >= 24) return { value: `${Math.floor(h / 24)}`, unit: h >= 48 ? "days" : "day" };
  return { value: `${h} h ${String(min % 60).padStart(2, "0")}`, unit: "min" };
}

export function ago(thenMs: number, nowMs: number): string {
  const min = Math.max(0, Math.floor((nowMs - thenMs) / 60_000));
  if (min < 1) return "Just now";
  return min < 60 ? `${min} min ago` : clock(thenMs);
}
