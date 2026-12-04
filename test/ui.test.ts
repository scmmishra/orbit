import { expect, test } from "bun:test";
import { hostname } from "node:os";
import { join } from "node:path";
import { VERSION } from "../src/core/version";
import { style, term, tokens } from "../src/ui/ansi";
import { Editor } from "../src/ui/editor";
import {
  BAR,
  footerLine,
  header,
  markPrompt,
  promptLines,
  statusLine,
  toolFile,
  toolTree,
  wrappedPromptLines,
} from "../src/ui/turn";

const usage = { input: 100, output: 52, cacheRead: 3000, cacheWrite: 200, webSearches: 0 };
const footer = (turn: Parameters<typeof footerLine>[0]) => Bun.stripANSI(footerLine(turn));

test("the footer counts cached input as tokens in", () => {
  expect(footer({ ms: 2500, cost: 0.06, stop: "end_turn", usage })).toBe("  2.5s · $0.06 · 3.3k in · 52 out");
});

test("the status line shows the session's cost", () => {
  const base = { mode: "auto", model: "claude-opus-5-5", effort: "medium", cwd: "/tmp/app", branch: "main" };
  const line = (spent: number) => Bun.stripANSI(statusLine({ ...base, spent }));
  expect(line(0)).toStartWith("auto · opus 5.5 · medium ");
  expect(line(1.5)).toStartWith("auto · opus 5.5 · medium · $1.50 ");
  expect(line(0.001)).toStartWith("auto · opus 5.5 · medium · $0.00 ");
  expect(line(0.007)).toStartWith("auto · opus 5.5 · medium · $0.01 ");
});

test("the footer of an interrupted turn keeps its tokens", () => {
  expect(footer({ ms: 2500, cost: 0.06, stop: "interrupted", usage })).toBe(
    "  2.5s · $0.06 · 3.3k in · 52 out · interrupted",
  );
});

test("token counts shorten as they grow", () => {
  expect([0, 999, 1000, 3300, 12_345, 1_500_000].map(tokens)).toEqual(["0", "999", "1.0k", "3.3k", "12k", "1.5M"]);
});

const row = (over: object = {}) => ({
  id: "1",
  label: "Read a.ts",
  kind: "read",
  done: true,
  note: "180 lines",
  startedAt: 0,
  ...over,
});
const dot = " · ";

test("colors are on, so the theme tests below compare real colors", () => {
  expect(style.brand("x")).not.toBe("x");
  expect(style.brand("x")).not.toBe(style.muted("x"));
});

test("the prompt has a blue bar and regular text", () => {
  expect(promptLines("fix it")).toEqual([`${term.promptStart}${style.brand(BAR)}fix it${term.outputStart}`]);
});

test("a long prompt wraps with the bar on every row", () => {
  const long = "word ".repeat(200).trim();
  const lines = promptLines(long).map((line) =>
    Bun.stripANSI(line.replaceAll(term.promptStart, "").replaceAll(term.outputStart, "")),
  );
  expect(lines.length).toBeGreaterThan(1);
  for (const line of lines) expect(line.startsWith(BAR)).toBe(true);
});

test("every line of a multiline prompt has the bar", () => {
  expect(promptLines("one\ntwo\n\nthree")).toEqual([
    `${term.promptStart}${style.brand(BAR)}one`,
    `${style.brand(BAR)}two`,
    `${style.brand(BAR)}`,
    `${style.brand(BAR)}three${term.outputStart}`,
  ]);
});

test("a prompt is marked for the terminal's jump-to-prompt keys", () => {
  expect(term.promptStart).toBe("\x1b]133;A\x1b\\");
  expect(term.outputStart).toBe("\x1b]133;C\x1b\\");
  const [line] = markPrompt(["┃ /model"]);
  expect(line.startsWith(term.promptStart)).toBe(true);
  expect(line.endsWith(term.outputStart)).toBe(true);
  expect(Bun.stringWidth(line)).toBe(Bun.stringWidth("┃ /model"));
  expect(markPrompt([])).toEqual([]);
});

test("the pager's prompt lines carry no marks, since it draws its own rows", () => {
  expect(wrappedPromptLines("fix it").join("")).not.toContain("\x1b]133;");
});

test("the pager wraps a long prompt itself, so nothing is cut off", () => {
  const long = "word ".repeat(200).trim();
  const lines = wrappedPromptLines(long);
  expect(lines.length).toBeGreaterThan(1);
  expect(
    lines
      .map((line) => Bun.stripANSI(line).slice(BAR.length).trim())
      .join(" ")
      .replace(/\s+/g, ""),
  ).toBe(long.replace(/\s+/g, ""));
});

test("the input has the same blue bar", () => {
  expect(new Editor([]).frame("status").lines[0]).toBe(style.brand("┃ "));
});

test("the header is one grey", () => {
  expect(header()).toBe(style.muted(`orbit ${VERSION}${dot}/help for commands`));
});

test("a finished tool run has a blue dot, and grey branches, labels and notes", () => {
  const [summary, first, last] = toolTree([row(), row({ label: "Ran bun test", note: "exit 1" })] as never);
  expect(summary.startsWith(`${style.brand("●")} `)).toBe(true);
  expect(summary).toContain(style.muted(dot));
  expect(first).toBe(`${style.muted("├ ")}${style.muted("Read a.ts")}  ${style.muted("180 lines")}`);
  expect(last).toBe(`${style.muted("└ ")}${style.muted("Ran bun test")}  ${style.muted("exit 1")}`);
});

// A read, write or edit links its path to the file, so a terminal can open it.
const record = (name: string, path: string, label: string) =>
  row({ name, input: { path }, label, output: "", isError: false, ms: 1 });
const linkTo = (path: string) =>
  `\x1b]8;;file://${hostname()}${encodeURI(join(process.cwd(), path)).replaceAll("#", "%23")}\x1b\\`;

test("a file tool's path links to the file, and the row reads the same", () => {
  const [, read] = toolTree([record("read_file", "src/app.ts", "Read src/app.ts")] as never);
  expect(read).toContain(`Read ${linkTo("src/app.ts")}src/app.ts\x1b]8;;\x1b\\`);
  expect(Bun.stripANSI(read)).toBe("└ Read src/app.ts  180 lines");
  const [, edit] = toolTree([record("edit_file", "docs/a #1.md", "Edited docs/a #1.md")] as never);
  expect(edit).toContain(linkTo("docs/a #1.md"));
  expect(edit).toContain("docs/a%20%231.md");
});

test("a running row gets the link once its tool ends, and other tools get none", () => {
  const [, live] = toolTree([row({ label: "Wrote notes.txt", path: "notes.txt" })] as never);
  expect(live).toContain(linkTo("notes.txt"));
  const [, shell] = toolTree([record("shell", "x", "Ran bun test")] as never);
  expect(shell).not.toContain("\x1b]8;");
  expect(toolFile({ name: "shell", input: { path: "x" } })).toBeUndefined();
  expect(toolFile({ name: "read_file", input: { path: "" } })).toBeUndefined();
  expect(toolFile({ name: "read_file", input: {} })).toBeUndefined();
});

test("diff counts keep their green and red", () => {
  const [, line] = toolTree([row({ note: undefined, added: 3, removed: 1 })] as never);
  expect(line).toContain(`${style.green("+3")} ${style.red("−1")}`);
});

test("a running tool run has a blue spinner", () => {
  const [summary] = toolTree([row({ done: false })] as never);
  expect(summary.startsWith(style.brand("\0").split("\0")[0])).toBe(true);
});

test("the footer is one grey", () => {
  expect(footerLine({ ms: 2500, cost: 0.06, stop: "end_turn", usage })).toBe(
    `  ${style.muted(`2.5s${dot}$0.06${dot}3.3k in${dot}52 out`)}`,
  );
});

test("the status line is one grey", () => {
  const line = statusLine({
    mode: "auto",
    model: "claude-opus-5-5",
    effort: "medium",
    cwd: "/tmp/app",
    branch: "main",
  });
  expect(line.startsWith(`${style.muted("auto")}${style.muted(`${dot}opus 5.5${dot}medium`)}`)).toBe(true);
  expect(line.endsWith(style.muted("/tmp/app (main)"))).toBe(true);
});

test("full-access still stands out in the status line", () => {
  expect(
    statusLine({
      mode: "full-access",
      model: "claude-opus-5-5",
      effort: "medium",
      cwd: "/tmp/app",
      branch: null,
    }).startsWith(style.orange("full-access")),
  ).toBe(true);
});

const script = "Ran cat > /tmp/a.py <<'EOF'\nprint(1)\nEOF\ngit add a.py";
const plain = (lines: string[]) => lines.map((line) => Bun.stripANSI(line));

test("a multi-line command takes one row in the tree", () => {
  const lines = toolTree([row({ label: script, note: undefined })] as never);
  expect(lines).toHaveLength(2);
  expect(plain(lines)[1]).toBe("└ Ran cat > /tmp/a.py <<'EOF' …");
});

test("a command with only a trailing line break shows no ellipsis", () => {
  expect(plain(toolTree([row({ label: "Ran ls\n", note: undefined })] as never))[1]).toBe("└ Ran ls");
});

test("a running multi-line command takes one row too", () => {
  const lines = toolTree([row({ label: script, note: undefined, done: false })] as never);
  expect(lines.every((line) => !line.includes("\n"))).toBe(true);
});

test("a held multi-line command keeps its review after the first line", () => {
  const [, line] = plain(toolTree([row({ label: script, note: undefined, review: "held by haiku" })] as never));
  expect(line).toBe("└ Ran cat > /tmp/a.py <<'EOF' …  held by haiku");
});

// Subagent rows: aligned columns, each with its model, calls and own time.
const agent = (over: object = {}) =>
  row({ label: "Subagent finished: Find the prompt", kind: "subagent", note: undefined, ms: 41_000, ...over });
const info = (over: object = {}) => ({
  model: "claude-opus-5-5",
  chosen: false,
  calls: 5,
  startedAt: Date.now(),
  ...over,
});

test("a run of subagents lines up their models, calls and times", () => {
  const lines = plainTree([
    agent({ subagent: info({ model: "claude-haiku-5-5", chosen: true }) }),
    agent({
      label: "Subagent: Look around",
      done: false,
      subagent: info({ calls: 0, startedAt: Date.now() - 3000 }),
    }),
    agent({ label: "Subagent: Read the docs", done: false }),
    agent({ isError: true, subagent: info({ calls: 1, effort: "low" }), ms: 62_000 }),
  ]);
  expect(lines[0]).toEndWith("4 subagents · 1 running · 1 failed");
  expect(lines[1]).toBe("├ ✓ Find the prompt  haiku 5.5     5 calls · 41s");
  expect(lines[2]).toMatch(/^├ . Look around      opus 5\.5      starting · 3\.0s$/);
  expect(lines[3]).toBe("├ · Read the docs                  waiting");
  expect(lines[4]).toBe("└ ✗ Find the prompt  opus 5.5 low  1 call · 1m2s");
});

test("an inherited model is grey and a chosen one is not", () => {
  const [, chosen, inherited] = toolTree([
    agent({ subagent: info({ model: "claude-haiku-5-5", chosen: true }) }),
    agent({ subagent: info() }),
  ] as never);
  expect(chosen).toContain("  haiku 5.5  ");
  expect(inherited).toContain(style.muted("opus 5.5"));
});

test("a narrow terminal drops the time, then the calls, then cuts the description, and keeps the model", () => {
  const before = process.stdout.columns;
  try {
    process.stdout.columns = 40;
    expect(plainTree([agent({ subagent: info() })])[1]).toBe("└ ✓ Find the prompt  opus 5.5  5 calls");
    process.stdout.columns = 26;
    expect(plainTree([agent({ subagent: info({ effort: "low" }) })])[1]).toBe("└ ✓ Find the p…  opus 5.5");
  } finally {
    process.stdout.columns = before;
  }
});

test("a subagent row from an older session keeps its count", () => {
  expect(plainTree([agent({ note: "3 tool calls" })])[1]).toBe("└ ✓ Find the prompt  3 tool calls · 41s");
});

test("subagents among other tools keep the usual summary", () => {
  const [summary] = plainTree([row(), agent({ subagent: info() })]);
  expect(summary).toEndWith("2 tool calls · 1 read · 1 subagent");
});

function plainTree(rows: object[]) {
  return toolTree(rows as never).map((line) => Bun.stripANSI(line));
}
