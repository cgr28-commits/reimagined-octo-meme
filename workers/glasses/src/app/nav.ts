export type Screen = { name: string; id?: string; tab?: string; action?: string };

/**
 * The glasses' Back gesture calls history.back(), so each deeper screen needs its own history
 * entry. Meta caps pushState history at five entries; the deepest route here uses five.
 */
export interface Nav {
  readonly current: Screen;
  push(screen: Screen): void;
  replace(screen: Screen): void;
  back(): void;
  reset(): void;
  onBack(handler: () => void): void;
  dispose(): void;
}

const HOME: Screen = { name: "home" };

export class BrowserNav implements Nav {
  private handler = () => {};
  private depth = 0;
  private resetting = false;
  private listen = () => {
    this.depth = (history.state?.depth as number) ?? 0;
    if (this.resetting) this.resetting = false;
    this.handler();
  };
  constructor() {
    history.replaceState({ screen: HOME, depth: 0 }, "");
    addEventListener("popstate", this.listen);
  }
  get current(): Screen {
    return this.resetting ? HOME : ((history.state?.screen as Screen) ?? HOME);
  }
  push(screen: Screen) {
    history.pushState({ screen, depth: ++this.depth }, "");
  }
  replace(screen: Screen) {
    history.replaceState({ screen, depth: this.depth }, "");
  }
  back() {
    if (this.depth > 0) history.back();
  }
  reset() {
    if (this.depth === 0) return;
    this.resetting = true;
    history.go(-this.depth);
  }
  onBack(handler: () => void) {
    this.handler = handler;
  }
  dispose() {
    removeEventListener("popstate", this.listen);
  }
}

/** For the simulator, where the app shares a page with its controls. */
export class MemoryNav implements Nav {
  private stack: Screen[] = [HOME];
  private handler = () => {};
  get current() {
    return this.stack[this.stack.length - 1];
  }
  push(screen: Screen) {
    this.stack.push(screen);
  }
  replace(screen: Screen) {
    this.stack[this.stack.length - 1] = screen;
  }
  back() {
    if (this.stack.length < 2) return;
    this.stack.pop();
    this.handler();
  }
  reset() {
    this.stack = [HOME];
  }
  onBack(handler: () => void) {
    this.handler = handler;
  }
  dispose() {}
}
