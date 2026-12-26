/** The app as the glasses load it: data from the glasses Worker, nothing invented in the page itself. */
import { GlassesApp } from "./app/app";
import { httpTransport } from "./app/http-transport";
import { BrowserNav } from "./app/nav";
import "./page.css";
import "./app/lens.css";

// Staging only: which test room these glasses belong to. It is a label, not a key; pairing is still needed.
const room = new URLSearchParams(location.search).get("room") ?? "";
new GlassesApp({
  root: document.getElementById("root")!,
  transport: httpTransport(new URL("./api/", location.href.replace(/[?#].*$/, "")).href, room),
  nav: new BrowserNav(),
  now: Date.now,
  demo: document.documentElement.dataset.env === "staging",
});
