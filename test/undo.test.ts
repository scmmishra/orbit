import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UndoStack } from "../src/core/agent/undo";
import { Session } from "../src/core/sessions/session";
import { editFile, readFile, writeFile } from "../src/core/tools/files";
import { shell } from "../src/core/tools/shell";
import type { ToolContext } from "../src/core/tools/types";
import { undoReport } from "../src/ui/undo";
import { testCore } from "./core";

function setup() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "orbit-undo-")));
  const readStamps = new Map<string, number>();
  const undo = new UndoStack(readStamps);
  const context: ToolContext = {
    core: testCore,
    cwd: dir,
    session: Session.create(testCore, dir, "anthropic"),
    signal: new AbortController().signal,
    mcp: {} as never,
    skills: () => [],
    readStamps,
    undo,
    seenInstructions: new Set(),
    ask: async () => null,
    progress: () => {},
    subagent: async () => ({ content: "" }),
    interactive: false,
  };
  const file = (name: string) => join(dir, name);
  const read = (name: string) => readFileSync(file(name), "utf8");
  const edit = async (name: string, from: string, to: string) => {
    await readFile.run({ path: name } as never, context);
    return editFile.run({ path: name, edits: [{ old_string: from, new_string: to }] }, context);
  };
  const write = (name: string, content: string) => writeFile.run({ path: name, content }, context);
  return { dir, undo, context, file, read, edit, write };
}

test("with no changes there is nothing to undo", () => {
  expect(new UndoStack().undo()).toEqual({ kind: "empty" });
});

test("one undo reverses every file a turn changed", async () => {
  const { undo, file, read, edit, write } = setup();
  writeFileSync(file("a.ts"), "one");
  writeFileSync(file("b.ts"), "two");
  undo.beginTurn();
  await edit("a.ts", "one", "ONE");
  await edit("b.ts", "two", "TWO");
  await write("new.ts", "fresh");
  const result = undo.undo();
  expect(result).toEqual({
    kind: "done",
    restored: [file("a.ts"), file("b.ts")],
    deleted: [file("new.ts")],
    failed: [],
    ranShell: false,
  });
  expect(read("a.ts")).toBe("one");
  expect(read("b.ts")).toBe("two");
  expect(existsSync(file("new.ts"))).toBe(false);
});

test("several edits to one file go back to the start of the turn", async () => {
  const { undo, file, read, edit } = setup();
  writeFileSync(file("a.ts"), "one");
  undo.beginTurn();
  await edit("a.ts", "one", "two");
  await edit("a.ts", "two", "three");
  undo.undo();
  expect(read("a.ts")).toBe("one");
});

test("each undo reverses one turn, newest first, and a turn with no changes is skipped", async () => {
  const { undo, file, read, edit } = setup();
  writeFileSync(file("a.ts"), "one");
  undo.beginTurn();
  await edit("a.ts", "one", "two");
  undo.beginTurn();
  await edit("a.ts", "two", "three");
  undo.beginTurn();
  undo.undo();
  expect(read("a.ts")).toBe("two");
  undo.undo();
  expect(read("a.ts")).toBe("one");
  expect(undo.undo()).toEqual({ kind: "empty" });
});

test("a later change to a file stops the undo, and nothing is restored", async () => {
  const { undo, file, read, edit } = setup();
  writeFileSync(file("a.ts"), "one");
  writeFileSync(file("b.ts"), "two");
  undo.beginTurn();
  await edit("a.ts", "one", "ONE");
  await edit("b.ts", "two", "TWO");
  writeFileSync(file("b.ts"), "mine");
  expect(undo.undo()).toEqual({ kind: "changed", paths: [file("b.ts")] });
  expect(read("a.ts")).toBe("ONE");
  expect(read("b.ts")).toBe("mine");
});

test("force overwrites a later change", async () => {
  const { undo, file, read, edit } = setup();
  writeFileSync(file("a.ts"), "one");
  undo.beginTurn();
  await edit("a.ts", "one", "ONE");
  writeFileSync(file("a.ts"), "mine");
  undo.undo(true);
  expect(read("a.ts")).toBe("one");
});

test("binary content and the file mode come back unchanged", async () => {
  const { undo, file, context, write } = setup();
  const bytes = Buffer.from([0xff, 0xfe, 0x00, 0x80]);
  writeFileSync(file("a.bin"), bytes);
  chmodSync(file("a.bin"), 0o755);
  undo.beginTurn();
  await readFile.run({ path: "a.bin" } as never, context);
  context.readStamps.set(file("a.bin"), statSync(file("a.bin")).mtimeMs);
  await write("a.bin", "text");
  undo.undo();
  expect(readFileSync(file("a.bin"))).toEqual(bytes);
  expect(statSync(file("a.bin")).mode & 0o777).toBe(0o755);
});

test("a symlink added after the turn is refused, and its target stays intact", async () => {
  const { undo, dir, file, read, edit } = setup();
  writeFileSync(file("a.ts"), "one");
  writeFileSync(file("outside.ts"), "safe");
  undo.beginTurn();
  await edit("a.ts", "one", "ONE");
  rmSync(file("a.ts"));
  symlinkSync(file("outside.ts"), file("a.ts"));
  const result = undo.undo(true);
  expect(result).toMatchObject({ kind: "done", failed: [join(dir, "a.ts")], restored: [] });
  expect(read("outside.ts")).toBe("safe");
});

test("a failed restore keeps the file and is reported", async () => {
  const { undo, file, read, edit, dir } = setup();
  mkdirSync(file("locked"));
  writeFileSync(file("locked/a.ts"), "one");
  undo.beginTurn();
  await edit("locked/a.ts", "one", "ONE");
  chmodSync(file("locked"), 0o555);
  const result = undo.undo();
  chmodSync(file("locked"), 0o755);
  expect(result).toMatchObject({ kind: "done", failed: [join(dir, "locked/a.ts")] });
  expect(read("locked/a.ts")).toBe("ONE");
});

test("a failed write isn't tracked", async () => {
  const { undo, file, edit } = setup();
  writeFileSync(file("a.ts"), "one");
  undo.beginTurn();
  await edit("a.ts", "not there", "x");
  expect(undo.undo()).toEqual({ kind: "empty" });
});

test("after an undo, the edit tools make the agent read the file again", async () => {
  const { undo, file, context, edit } = setup();
  writeFileSync(file("a.ts"), "one");
  undo.beginTurn();
  await edit("a.ts", "one", "two");
  undo.undo();
  const result = await writeFile.run({ path: "a.ts", content: "three" }, context);
  expect(result.isError).toBe(true);
  expect(result.content).toBe("a.ts already exists. Read it before replacing it.");
});

test("a turn that ran a shell command says so", async () => {
  const { undo, file, edit } = setup();
  writeFileSync(file("a.ts"), "one");
  undo.beginTurn();
  undo.noteShell();
  await edit("a.ts", "one", "two");
  const lines = undoReport(undo.undo(), file("")).map((line) => Bun.stripANSI(line));
  expect(lines).toContain("  Shell commands from that turn weren't undone.");
  expect(lines).toContain("  Restored a.ts");
});

test("only the most recent turns are kept", async () => {
  const { undo, file, read, edit } = setup();
  writeFileSync(file("a.ts"), "0");
  for (let index = 0; index < 25; index++) {
    undo.beginTurn();
    await edit("a.ts", String(index), String(index + 1));
  }
  let undone = 0;
  while (undo.undo().kind === "done") undone++;
  expect(undone).toBe(20);
  expect(read("a.ts")).toBe("5");
});

test("a rewind reverses several turns, and each file returns to its first snapshot", async () => {
  const { undo, file, read, edit, write } = setup();
  writeFileSync(file("a.ts"), "one");
  undo.beginTurn(0);
  await edit("a.ts", "one", "keep");
  undo.beginTurn(2);
  await edit("a.ts", "keep", "two");
  undo.beginTurn(4);
  await edit("a.ts", "two", "three");
  await write("new.ts", "x");
  expect(undo.rewindTo(2)).toMatchObject({ kind: "done", restored: [file("a.ts")], deleted: [file("new.ts")] });
  expect(read("a.ts")).toBe("keep");
  expect(undo.undo()).toMatchObject({ kind: "done" });
  expect(read("a.ts")).toBe("one");
});

test("a rewind stops if a file changed after its last write, and nothing is restored", async () => {
  const { undo, file, read, edit } = setup();
  writeFileSync(file("a.ts"), "one");
  undo.beginTurn(0);
  await edit("a.ts", "one", "two");
  writeFileSync(file("a.ts"), "mine");
  expect(undo.rewindTo(0)).toEqual({ kind: "changed", paths: [file("a.ts")] });
  expect(read("a.ts")).toBe("mine");
  undo.rewindTo(0, true);
  expect(read("a.ts")).toBe("one");
});

test("turns from before this process, or pushed off the stack, aren't covered", async () => {
  const { undo, file, edit } = setup();
  undo.startAt(10);
  expect(undo.covers(9)).toBe(false);
  expect(undo.covers(10)).toBe(true);
  writeFileSync(file("a.ts"), "0");
  for (let index = 0; index < 22; index++) {
    undo.beginTurn(10 + index * 2);
    await edit("a.ts", String(index), String(index + 1));
  }
  expect(undo.covers(10)).toBe(false);
  expect(undo.covers(14)).toBe(true);
});

test("a shell-only turn is reported in its summary and skipped by /undo", async () => {
  const { undo, file, read, edit } = setup();
  writeFileSync(file("a.ts"), "one");
  undo.beginTurn(0);
  await edit("a.ts", "one", "two");
  undo.beginTurn(2);
  undo.noteShell();
  expect(undo.summary(2)).toEqual({ files: 0, ranShell: true });
  expect(undo.summary(0)).toEqual({ files: 1, ranShell: false });
  undo.undo();
  expect(read("a.ts")).toBe("one");
});

test("forgetting turns leaves the files as they are", async () => {
  const { undo, file, read, edit } = setup();
  writeFileSync(file("a.ts"), "one");
  undo.beginTurn(0);
  await edit("a.ts", "one", "two");
  undo.forgetFrom(0);
  expect(read("a.ts")).toBe("two");
  expect(undo.undo()).toEqual({ kind: "empty" });
});

test("a turn that runs a command is marked, and reading its output is not a new run", async () => {
  const { undo, file } = setup();
  const context = { core: testCore, cwd: file(""), signal: new AbortController().signal, undo, progress() {} } as never;
  undo.beginTurn(7);
  await shell.run({ command: "true" }, context);
  expect(undo.summary(7).ranShell).toBe(true);
  undo.beginTurn(8);
  await shell.run({ action: "interact", id: "missing" }, context);
  expect(undo.summary(8).ranShell).toBe(false);
});

test("turns that only ran commands don't push file edits out of undo", async () => {
  const { undo, file, read, edit } = setup();
  writeFileSync(file("a.ts"), "one");
  undo.beginTurn(0);
  await read("a.ts");
  await edit("a.ts", "one", "two");
  for (let turn = 1; turn <= 30; turn++) {
    undo.beginTurn(turn);
    undo.noteShell();
  }
  expect(undo.covers(0)).toBe(true);
  expect(undo.summary(30).ranShell).toBe(true);
  expect(undo.undo().kind).toBe("done");
  expect(readFileSync(file("a.ts"), "utf8")).toBe("one");
});

test("a turn that ran a command and then edited counts once toward the limit", async () => {
  const { undo, file, read, edit } = setup();
  writeFileSync(file("a.ts"), "0");
  await read("a.ts");
  for (let turn = 0; turn < 25; turn++) {
    undo.beginTurn(turn);
    undo.noteShell();
    await edit("a.ts", String(turn), String(turn + 1));
  }
  expect(undo.covers(4)).toBe(false);
  expect(undo.covers(5)).toBe(true);
});
