/**
 * Terminal panel: one xterm.js instance that shows whichever session is selected. Keystrokes go to the PTY over
 * the WebSocket; the panel refits on resize and tells the daemon the new size.
 */
// Relative to /js/ in the browser, so these load the daemon's /vendor/ copies; types come from web/vendor/*.d.mts.
import { Terminal } from "../vendor/xterm.mjs";
import { FitAddon } from "../vendor/addon-fit.mjs";
import type { Live, SessionInfo } from "./api.js";

/**
 * ANSI colours tuned to reach 4.5:1 on every lens's terminal background (all are dark); xterm's defaults
 * (for example cyan #06989a) fall short of WCAG AA there.
 */
const ANSI = {
  black: "#5c6770",
  red: "#ff8a80",
  green: "#8fd694",
  yellow: "#f2e35b",
  blue: "#8ab4f8",
  magenta: "#e0a3f0",
  cyan: "#6fd6d9",
  white: "#d9e1e6",
  brightBlack: "#8a96a0",
  brightRed: "#ffaba3",
  brightGreen: "#b4e8b7",
  brightYellow: "#f7ee9a",
  brightBlue: "#b3cefa",
  brightMagenta: "#ecc4f6",
  brightCyan: "#a3e7e9",
  brightWhite: "#ffffff",
};

/** xterm palette per theme; the background comes from CSS tokens so the terminal matches the lens. */
function themeFromCss(): Record<string, string> {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string) => css.getPropertyValue(name).trim();
  return { ...ANSI, background: v("--term-bg"), foreground: "#e6edf1", cursor: "#e6edf1", selectionBackground: "#3b5566" };
}

/** Owns the xterm instance and its binding to the selected session. */
export class TerminalView {
  private readonly term: Terminal;
  private readonly fit = new FitAddon();
  private sessionId: string | null = null;

  /**
   * @param host Element the terminal renders into.
   * @param live WebSocket used for input, resize and attach.
   */
  constructor(
    private readonly host: HTMLElement,
    private readonly live: Live,
  ) {
    this.term = new Terminal({
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim() || "monospace",
      fontSize: 13,
      cursorBlink: false,
      scrollback: 5000,
      convertEol: false,
      theme: themeFromCss(),
    });
    this.term.loadAddon(this.fit);
    this.term.open(host);
    this.term.onData((data) => {
      if (this.sessionId) this.live.send({ type: "input", sessionId: this.sessionId, data });
    });
    new ResizeObserver(() => this.refit()).observe(host);
  }

  /** Session currently shown, if any. */
  get current(): string | null {
    return this.sessionId;
  }

  /** Shows `session` (or clears the panel). An exited one is read-only. Re-attaching the same session is a no-op. */
  show(session: SessionInfo | null): void {
    const id = session?.id ?? null;
    this.term.options.disableStdin = session === null || session.state === "exited";
    if (id === this.sessionId) return;
    this.sessionId = id;
    this.term.reset();
    this.live.attach(id);
    this.refit();
  }

  /** Writes output for the shown session; `replace` clears first (used for scrollback snapshots). */
  write(sessionId: string, data: string, replace = false): void {
    if (sessionId !== this.sessionId) return;
    if (replace) this.term.reset();
    this.term.write(data);
  }

  /** Re-reads colours after a lens or theme switch. */
  retheme(): void {
    this.term.options.theme = themeFromCss();
  }

  private refit(): void {
    if (this.host.offsetParent === null) return;
    try {
      this.fit.fit();
    } catch (err) {
      // fit() throws while the element has no size yet (hidden tab); the next resize retries.
      console.debug("terminal fit skipped", err);
      return;
    }
    if (this.sessionId) this.live.send({ type: "resize", sessionId: this.sessionId, cols: this.term.cols, rows: this.term.rows });
  }
}
