// Terminal styling on Bun's native ANSI functions. Greys, one blue for orbit's own glyphs,
// plus red, green and orange for errors, diffs and warnings. NO_COLOR turns every style
// into plain text.

const enabled = !process.env.NO_COLOR && process.env.TERM !== "dumb";

// Bun.color picks 16, 256 or 24-bit codes from what the terminal supports.
const fg = (hex: string) => (enabled ? (Bun.color(hex, "ansi") ?? "") : "");
const FG_RESET = "\x1b[39m";

const wrap = (open: string, close: string) => (text: string) => (enabled && open ? `${open}${text}${close}` : text);

// Light terminals set COLORFGBG to "fg;bg" with a bg of 7 or 15. Bun.markdown reads it the same way.
export const lightBackground = /;(7|15)$/.test(process.env.COLORFGBG ?? "");

const color = (hex: string) => wrap(fg(hex), FG_RESET);

export const style = {
  // Text that should stand out from the default foreground: names, paths, code.
  accent: color(lightBackground ? "#000000" : "#EEEEEE"),
  // The prompt bar, the tool dot and the spinner.
  brand: color(lightBackground ? "#3B6FD4" : "#82AAFF"),
  muted: color("#8A8A8A"),
  faint: color(lightBackground ? "#A8A8A8" : "#626262"),
  green: color("#8BD49C"),
  red: color("#F07178"),
  blue: color("#82AAFF"),
  violet: color("#C3A6FF"),
  orange: color("#FFB86C"),
  bold: wrap("\x1b[1m", "\x1b[22m"),
  italic: wrap("\x1b[3m", "\x1b[23m"),
  underline: wrap("\x1b[4m", "\x1b[24m"),
  inverse: wrap("\x1b[7m", "\x1b[27m"),
};

export const colorsEnabled = enabled;

export const stripAnsi = (text: string) => Bun.stripANSI(text);

// Display width, ignoring escape codes and counting wide characters as two columns.
export const width = (text: string) => Bun.stringWidth(text);

export const columns = () => Math.max(process.stdout.columns || 80, 20);
export const rows = () => Math.max(process.stdout.rows || 24, 8);

// Cuts a styled string to a display width, keeping escape codes and links intact.
export const truncate = (text: string, max: number, ellipsis = "…") =>
  width(text) <= max ? text : Bun.sliceAnsi(text, 0, max, ellipsis);

// Word-wraps a styled line to `max` columns. Long words break mid-word.
export const wrapLine = (text: string, max: number): string[] =>
  max < 4 || width(text) <= max ? [text] : Bun.wrapAnsi(text, max, { hard: true }).split("\n");

// Pads a styled string with spaces to a display width.
export const pad = (text: string, size: number) => text + " ".repeat(Math.max(0, size - width(text)));

// Places `right` at the end of a line that starts with `left`.
export function spread(left: string, right: string, size = columns() - 1) {
  const gap = size - width(left) - width(right);
  return gap >= 2 ? left + " ".repeat(gap) + right : left;
}

// OSC 133 prompt marks. A terminal uses them to jump between prompts. NO_COLOR keeps them,
// since they draw nothing. A dumb terminal gets none.
const marks = process.env.TERM !== "dumb";

export const term = {
  promptStart: marks ? "\x1b]133;A\x1b\\" : "",
  outputStart: marks ? "\x1b]133;C\x1b\\" : "",
  // An OSC 8 link around text that keeps its own style. NO_COLOR keeps it, since it draws nothing.
  link: (text: string, url: string) => (marks ? `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\` : text),
  // Synchronized output (mode 2026): the terminal shows a redraw only once it's whole, so
  // erasing and drawing the live area never flickers. Terminals without it ignore both.
  syncStart: marks ? "\x1b[?2026h" : "",
  syncEnd: marks ? "\x1b[?2026l" : "",
  hideCursor: "\x1b[?25l",
  showCursor: "\x1b[?25h",
  clearDown: "\x1b[J",
  up: (n: number) => (n > 0 ? `\x1b[${n}A` : ""),
  column: (n: number) => `\x1b[${n + 1}G`,
  bracketedPasteOn: "\x1b[?2004h",
  bracketedPasteOff: "\x1b[?2004l",
  // Terminals send shift+enter as plain enter unless asked to report modifiers.
  kittyKeysOn: "\x1b[>1u",
  kittyKeysOff: "\x1b[<u",
  modifyKeysOn: "\x1b[>4;2m",
  modifyKeysOff: "\x1b[>4;0m",
};

export const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
export const spinnerFrame = () => SPINNER[Math.floor(Date.now() / 80) % SPINNER.length];

export function duration(ms: number) {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 10) return `${seconds.toFixed(1)}s`;
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m${Math.round(seconds % 60)}s`;
}

// "$0.12", or "$0.12+" when the real cost is at least that.
export function money(usd: number | null, minimum = false) {
  if (usd === null) return "–";
  return `$${usd.toFixed(2)}${minimum ? "+" : ""}`;
}

export function tokens(count: number) {
  if (count < 1000) return String(count);
  if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

export function homePath(path: string) {
  const home = process.env.HOME;
  return home && path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}
