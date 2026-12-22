"use client";

import { useEffect, useState } from "react";
import { fetchInstantQuote, isInstantEventId } from "@/lib/event-instant-api";

/** "Subject to availability", or the owner's 7-Seater block for the day when he has set one. */
export default function RaceSevenSeaterNote({ eventId }: { eventId: string }) {
  const [full, setFull] = useState<string | null>(null);
  useEffect(() => {
    if (!isInstantEventId(eventId)) return;
    const c = new AbortController();
    void fetchInstantQuote({ eventId }, c.signal).then((s) => setFull(s?.sevenSeater ?? null));
    return () => c.abort();
  }, [eventId]);
  return <>{full ? full.replace(/^7-Seater: /, "") : "Subject to availability"}</>;
}
