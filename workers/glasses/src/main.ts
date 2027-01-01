/** Phase 1 entry: the glasses app with invented bookings. There is no live connection in this build. */
import { GlassesApp } from "./app/app";
import { BrowserNav } from "./app/nav";
import "./page.css";
import "./app/lens.css";
import { FakeServer } from "./demo/fake-server";

const server = new FakeServer();
void server.connectAs("owner").then((transport) => {
  new GlassesApp({ root: document.getElementById("root")!, transport, nav: new BrowserNav(), now: server.now, demo: true });
});
