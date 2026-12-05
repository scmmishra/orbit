import { hostname } from "node:os";
import { isAbsolute, join } from "node:path";
import { VERSION } from "../version";
import {
  modelLabel,
  msSince,
  now,
  type AgentEvents,
  type ConfirmAnswer,
  type ToolRecord,
  type TurnRecord,
} from "../core";
import { columns, duration, homePath, money, spinnerFrame, spread, style, term, tokens, width, wrapLine } from "./ansi";
import { MarkdownStream } from "./markdown";
import type { Key, LiveFrame, Screen } from "./screen";

// ---------------------------------------------------------------------------
// Pieces shared by the live view and by replaying a saved session.

export function header() {
  return style.muted(`orbit ${VERSION} · /help for commands`);
}

// The line under the input: permission mode, model, effort and what the session
// has cost, then the folder. A folder too long for the line loses its start: "…/mentioninator/orbit (main)".
export function statusLine({
  mode,
  model,
  effort,
  cwd,
  branch,
  spent = 0,
}: {
  mode: string;
  model: string;
  effort: string;
  cwd: string;
  branch: string | null;
  spent?: number;
}) {
  const left = `${mode === "full-access" ? style.orange(mode) : style.muted(mode)}${style.muted(` · ${modelLabel(model)} · ${effort}`)}${spent ? style.muted(` · ${money(spent)}`) : ""}`;
  const room = columns() - 1 - width(left) - 4;
  let place = `${homePath(cwd)}${branch ? ` (${branch})` : ""}`;
  if (width(place) > room) place = room > 12 ? `…${Bun.sliceAnsi(place, -(room - 1))}` : "";
  return spread(left, style.muted(place));
}

export const BAR = "┃ ";

// A prompt as it goes to the scrollback, with the bar on every row, wrapped rows included.
// orbit wraps it at the current width, so it does not reflow when the window resizes, and
// copying it includes the bars.
export function promptLines(prompt: string) {
  return markPrompt(wrappedPromptLines(prompt));
}

// Marks a prompt for the terminal's jump-to-prompt keys (OSC 133): A where it starts, C where
// the reply starts. Only prompts printed once into the scrollback get marks. The live input
// is redrawn, so a mark there would point at erased rows.
export function markPrompt(lines: string[]) {
  if (lines.length === 0) return lines;
  const marked = [...lines];
  marked[0] = term.promptStart + marked[0];
  marked[marked.length - 1] += term.outputStart;
  return marked;
}

// A prompt for the pager, which draws its own rows and can't leave wrapping to the terminal.
export function wrappedPromptLines(prompt: string) {
  const max = columns() - 3;
  return prompt.split("\n").flatMap((line) => wrapLine(line, max).map((piece) => `${style.brand(BAR)}${piece}`));
}

const KIND_NAMES: Record<string, [string, string]> = {
  edit: ["edit", "edits"],
  command: ["command", "commands"],
  web: ["web search", "web searches"],
  advisor: ["advisor call", "advisor calls"],
};

// A tool run shows at most this many calls. ctrl+o shows the rest.
const MAX_TREE_ROWS = 8;

type Row = {
  id: string;
  label: string;
  kind: string;
  done: boolean;
  isError?: boolean;
  note?: string;
  review?: string;
  reviewing?: boolean;
  added?: number;
  removed?: number;
  startedAt: number;
  ms?: number;
  // The file an edit worked on. Its row links to it.
  path?: string;
};

// The file a tool record worked on, as the tool was given it.
export function toolFile(record: Pick<ToolRecord, "name" | "input">) {
  const path = (record.input as { path?: unknown } | null)?.path;
  return record.name === "edit" && typeof path === "string" && path ? path : undefined;
}

// A file:// URL with the host, as ls --hyperlink writes them, so a terminal can tell a file
// on this machine from one on a server. orbit runs in the session's folder, so a relative
// path joins it, in a resumed session too.
let host: string | undefined;
// Most paths need neither normalizing nor escaping, and resume links every row.
const PLAIN_PATH = /^[\w./-]+$/;
function fileUrl(path: string, cwd: string) {
  const file = isAbsolute(path) ? path : path.includes("./") || cwd === "/" ? join(cwd, path) : `${cwd}/${path}`;
  const encoded = PLAIN_PATH.test(file) ? file : encodeURI(file).replace(/[?#]/g, encodeURIComponent);
  return `file://${(host ??= hostname())}${encoded}`;
}

// Links the path at the end of a label, such as "Read src/app.ts", and leaves its look alone.
function linkPath(label: string, path: string | undefined, cwd: () => string) {
  if (!path || !label.endsWith(path)) return label;
  return label.slice(0, -path.length) + term.link(path, fileUrl(path, cwd()));
}

const isHeld = (row: Pick<Row, "review">) =>
  row.review?.startsWith("held") || row.review === "declined" || row.review === "denied";

// "5 tool calls · 1 edit · 4 commands · 1 failed". Line counts show on each edit's row.
function summary(rows: Pick<Row, "kind" | "isError" | "review">[]) {
  const counts = new Map<string, number>();
  let failed = 0;
  let held = 0;
  for (const row of rows) {
    counts.set(row.kind, (counts.get(row.kind) ?? 0) + 1);
    if (row.isError) failed += 1;
    if (isHeld(row)) held += 1;
  }
  const dot = style.muted(" · ");
  const parts = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([kind, count]) => {
      const [one, many] = KIND_NAMES[kind] ?? [kind, `${kind}s`];
      return style.muted(`${count} ${count === 1 ? one : many}`);
    });
  const total = rows.length;
  if (held) parts.push(style.orange(`${held} held`));
  else if (failed) parts.push(style.red(`${failed} failed`));
  return [style.muted(`${total} ${total === 1 ? "tool call" : "tool calls"}`), ...parts].join(dot);
}

// A label can be a whole script. A row shows its first line.
function firstLine(label: string) {
  const [first, ...rest] = label.trimEnd().split("\n");
  return rest.length ? `${first} …` : first;
}

function rowText(row: Row, clock: string, cwd: () => string) {
  const extra = [
    row.added || row.removed ? `${style.green(`+${row.added ?? 0}`)} ${style.red(`−${row.removed ?? 0}`)}` : "",
    row.reviewing ? style.orange("reviewing") : "",
    row.note ? style.muted(row.note) : "",
    row.review ? style.muted(row.review) : "",
    clock,
  ].filter(Boolean);
  const path = row.path ?? ("name" in row ? toolFile(row as unknown as ToolRecord) : undefined);
  const label = linkPath(firstLine(row.label), path, cwd) || "…";
  const text =
    row.done === false
      ? label
      : isHeld(row)
        ? style.orange(label)
        : row.isError
          ? style.red(label)
          : style.muted(label);
  return `${text}${extra.length ? `  ${extra.join("  ")}` : ""}`;
}

// A run of tool calls as a tree under one summary line:
//   ● 2 tool calls · 1 read · 1 command
//   ├ Read src/clock.ts
//   └ Ran git log -3 --oneline
export function toolTree(rows: Row[] | ToolRecord[], clock?: string) {
  const items = rows as Row[];
  const running = items.some((row) => row.done === false);
  const lines = [`${running ? style.brand(spinnerFrame()) : style.brand("●")} ${summary(items)}`];
  const hidden = Math.max(0, items.length - MAX_TREE_ROWS);
  const shown = hidden ? items.slice(-(MAX_TREE_ROWS - 1)) : items;
  if (hidden) lines.push(style.muted(`├ … ${hidden + 1} earlier, ctrl+o shows all`));
  const lastRunning = items.findLast((row) => row.done === false);
  // Read once per tree, and only when a row links a file.
  let folder: string | undefined;
  const cwd = () => (folder ??= process.cwd());
  shown.forEach((row, index) => {
    const branch = style.muted(index === shown.length - 1 ? "└ " : "├ ");
    lines.push(`${branch}${rowText(row, row === lastRunning && clock ? clock : "", cwd)}`);
  });
  return lines;
}

export function footerLine(turn: Pick<TurnRecord, "ms" | "cost" | "stop" | "usage" | "costIsMinimum">) {
  // Most input is read from or written to the cache, so "in" counts all three.
  const input = turn.usage.input + turn.usage.cacheRead + turn.usage.cacheWrite;
  const left = `  ${style.muted(`${duration(turn.ms)} · ${money(turn.cost, turn.costIsMinimum)} · ${tokens(input)} in · ${tokens(turn.usage.output)} out`)}`;
  return turn.stop === "interrupted" ? `${left}${style.muted(" · ")}${style.orange("interrupted")}` : left;
}

// ---------------------------------------------------------------------------

// The approval the turn waits on.
type Prompt = {
  label: string;
  subject: string;
  pattern: string;
  note?: string;
  resolve: (answer: ConfirmAnswer) => void;
};

// Renders one turn as it streams, and implements the agent's event interface.
export class TurnView implements AgentEvents {
  private markdown: MarkdownStream;
  private rows: Row[] = [];
  private note: string | null = null;
  private status: "working" | "done" = "working";
  private startedAt = now();
  private prompt: Prompt | null = null;
  private wroteText = false;
  private lastAnswerAt = now();

  // `composer` draws the input under the turn, so the user can type while orbit works.
  constructor(
    private screen: Screen,
    private composer?: () => LiveFrame,
  ) {
    this.markdown = new MarkdownStream((lines) => this.commitText(lines), columns);
  }

  // Time since the user last touched this turn. Time spent on a prompt doesn't count.
  get unattendedMs() {
    return msSince(this.lastAnswerAt);
  }

  private answered() {
    this.lastAnswerAt = now();
    this.screen.status("working");
  }

  start() {
    this.startedAt = now();
    this.screen.setRenderer(() => this.frame());
    this.screen.animate(true);
  }

  finish(turn: TurnRecord) {
    this.status = "done";
    this.markdown.end();
    // A row still open can't fold, and the tree would be lost with the live area.
    this.stopTools();
    this.foldTools();
    this.screen.animate(false);
    this.screen.setRenderer(() => ({ lines: [] }));
    this.screen.commit([...(this.wroteText ? [""] : []), footerLine(turn), ""]);
  }

  // Keys while a turn runs. Returns true when the view handled the key.
  handleKey(key: Key): boolean {
    const prompt = this.prompt;
    if (!prompt) return false;
    const answer: ConfirmAnswer | null =
      key.text === "y" || key.name === "enter"
        ? "once"
        : key.text === "a"
          ? "always"
          : key.text === "n" || key.name === "escape"
            ? "no"
            : null;
    if (!answer) return true;
    this.prompt = null;
    this.answered();
    prompt.resolve(answer);
    this.screen.refresh();
    return true;
  }

  private commitText(lines: string[]) {
    this.foldTools();
    if (!this.wroteText && lines.every((line) => !line.trim())) return;
    this.wroteText = true;
    this.screen.commit(lines);
  }

  // Once every call in a run has finished, the run's tree moves to the scrollback.
  // A blank line separates it from text above. The prompt and earlier trees end with one already.
  private foldTools() {
    if (this.rows.length === 0 || this.rows.some((row) => !row.done)) return;
    const rows = this.rows;
    this.rows = [];
    this.screen.commit([...(this.wroteText ? [""] : []), ...toolTree(rows), ""]);
    this.wroteText = false;
  }

  // The turn, then the input. A prompt takes the keys, so it replaces the input while it waits.
  private frame(): LiveFrame {
    // The screen counts rows to erase them, so each entry must be one row.
    const lines = this.liveLines().flatMap((line) => line.split("\n"));
    if (this.prompt || !this.composer) return { lines };
    if (lines.length) lines.push("");
    const composer = this.composer();
    const cursor = composer.cursor && { row: composer.cursor.row + lines.length, col: composer.cursor.col };
    return { lines: [...lines, ...composer.lines], cursor };
  }

  private liveLines(): string[] {
    const lines = [...this.markdown.pending()];
    if (this.rows.length && (this.wroteText || lines.length)) lines.push("");
    const running = this.rows.filter((row) => !row.done);
    // While a prompt waits for an answer, it stands in for the row it asks about.
    const shown = this.prompt ? this.rows.filter((row) => row.done) : this.rows;
    if (shown.length) lines.push(...toolTree(shown, style.muted(duration(msSince(this.startedAt)))));
    if (this.prompt) {
      const dot = style.faint(" · ");
      // The command wraps rather than being cut, since it's what the user approves.
      const wrapped = (text: string) => text.split("\n").flatMap((line) => wrapLine(line, columns() - 3));
      lines.push("");
      wrapped(this.prompt.label).forEach((line, index) =>
        lines.push(`${index ? " " : style.accent("?")} ${style.bold(line)}`),
      );
      if (this.prompt.note) for (const line of wrapped(this.prompt.note)) lines.push(`  ${style.orange(line)}`);
      lines.push(
        `  ${style.accent("y")} ${style.muted("yes, once")}${dot}${style.accent("a")} ${style.muted(`always allow ${this.prompt.pattern} this session`)}${dot}${style.accent("n")} ${style.muted("no")}`,
      );
      return lines;
    }
    // While a tool runs, its own row carries the spinner and the clock.
    if (this.status === "working" && running.length === 0) {
      const elapsed = style.muted(duration(msSince(this.startedAt)));
      const note = this.note ? style.italic(style.muted(this.note)) : style.muted("thinking");
      if (this.rows.length && !this.markdown.pending().length) lines.push("");
      lines.push(`${style.brand(spinnerFrame())} ${note}  ${elapsed}`);
    }
    return lines;
  }

  // --- AgentEvents ---

  thinking(note: string | null) {
    if (note === null) this.note = null;
    else if (note) {
      const line = note.replace(/\s+/g, " ").trim();
      this.note = (this.note && !this.note.endsWith(".") ? `${this.note}${line}` : line).slice(-120);
    }
    this.screen.refresh();
  }

  text(delta: string) {
    this.note = null;
    if (this.rows.length && this.rows.every((row) => row.done)) this.foldTools();
    this.markdown.write(delta);
    this.screen.refresh();
  }

  textDone() {
    this.markdown.end();
    this.screen.refresh();
  }

  toolStart(id: string, label: string, kind: string) {
    this.markdown.end();
    this.note = null;
    this.rows.push({ id, label, kind, done: false, startedAt: Date.now() });
    this.screen.refresh();
  }

  toolUpdate(id: string, label: string, note?: string) {
    const row = this.rows.find((item) => item.id === id);
    if (!row) return;
    if (label) row.label = label;
    if (note !== undefined) row.note = note === "done" ? undefined : note;
    this.screen.refresh();
  }

  toolEnd(record: ToolRecord) {
    let row = this.rows.find((item) => item.id === record.id);
    if (!row) {
      row = { id: record.id, label: record.label, kind: record.kind, done: false, startedAt: record.startedAt };
      this.rows.push(row);
    }
    Object.assign(row, {
      done: true,
      label: record.label,
      kind: record.kind,
      isError: record.isError,
      note: record.note,
      review: record.review,
      reviewing: false,
      added: record.added,
      removed: record.removed,
      path: toolFile(record),
      ms: record.ms,
    });
    this.screen.refresh();
  }

  // Closes the rows of calls that will never end, such as those of a failed request.
  toolsStopped() {
    this.stopTools();
    this.screen.refresh();
  }

  private stopTools() {
    for (const row of this.rows.filter((item) => !item.done))
      Object.assign(row, { done: true, isError: true, reviewing: false, note: "didn't run" });
  }

  review(id: string, state: "reviewing" | "approved" | "held", detail?: string) {
    const row = this.rows.find((item) => item.id === id);
    if (!row) return;
    row.reviewing = state === "reviewing";
    if (state !== "reviewing") row.note = state === "approved" ? `approved by ${detail}` : detail;
    this.screen.refresh();
  }

  confirm(label: string, subject: string, pattern: string, note?: string): Promise<ConfirmAnswer> {
    return new Promise((resolve) => {
      this.prompt = { label, subject, pattern, note, resolve };
      this.screen.status("blocked-permission");
      this.screen.refresh();
    });
  }

  // A steering message reached Claude. It goes in the scrollback after the tool runs it follows.
  steered(text: string) {
    this.foldTools();
    this.screen.commit([...(this.wroteText ? [""] : []), ...promptLines(text), ""]);
    this.wroteText = false;
  }

  notice(text: string, tone: "info" | "warn" | "error" = "info") {
    const color = tone === "error" ? style.red : tone === "warn" ? style.orange : style.muted;
    this.screen.commit([`  ${color(text)}`]);
  }
}
