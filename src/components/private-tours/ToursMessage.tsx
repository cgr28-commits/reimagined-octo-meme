"use client";
import { useEffect, useRef, type ReactNode } from "react";

/** The folded message form on /tours/. Any link to #message opens it, also from another page or when tapped twice. */
export default function ToursMessage({ summary, children }: { summary: string; children: ReactNode }) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const show = () => {
      if (!ref.current) return;
      ref.current.open = true;
      ref.current.scrollIntoView({ block: "start" });
    };
    const fromAddress = () => { if (window.location.hash === "#message") show(); };
    const onClick = (e: MouseEvent) => {
      const link = e.target instanceof Element ? e.target.closest('a[href="#message"]') : null;
      if (link && !e.metaKey && !e.ctrlKey && !e.shiftKey) window.setTimeout(show, 0);
    };
    fromAddress();
    window.addEventListener("hashchange", fromAddress);
    document.addEventListener("click", onClick);
    return () => { window.removeEventListener("hashchange", fromAddress); document.removeEventListener("click", onClick); };
  }, []);
  return <details ref={ref} id="message" className="th-message"><summary>{summary}</summary>{children}</details>;
}
