import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lastReply } from "../src/copy";
import type { MessageParam } from "../src/core/sessions/session";
import { copyMethod, osc52, writeClipboard } from "../src/ui/clipboard";

const text = (value: string) => ({ type: "text" as const, text: value });

test("the last reply is the assistant text since the last prompt", () => {
  const messages: MessageParam[] = [
    { role: "user", content: "first prompt" },
    { role: "assistant", content: [text("an old answer")] },
    { role: "user", content: [text("<context>clue's own</context>"), text("second prompt")] },
    {
      role: "assistant",
      content: [text("Let me look."), { type: "tool_use", id: "t1", name: "read_file", input: { path: "a" } }],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "file body" }] },
    { role: "assistant", content: [text("Here is the fix.")] },
  ];
  expect(lastReply(messages)).toBe("Let me look.\n\nHere is the fix.");
  expect(lastReply([])).toBe("");
});

test("a local Mac copies with pbcopy, and anything else asks the terminal", () => {
  expect(copyMethod({ TERM: "xterm-ghostty" }, "darwin")).toBe("pbcopy");
  expect(copyMethod({ TERM: "xterm-256color" }, "linux")).toBe("terminal");
  // Over SSH, pbcopy would fill the remote machine's clipboard.
  expect(copyMethod({ TERM: "xterm-256color", SSH_CONNECTION: "10.0.0.2 51000 10.0.0.1 22" }, "darwin")).toBe(
    "terminal",
  );
  expect(copyMethod({ TERM: "xterm-256color", SSH_TTY: "/dev/ttys001" }, "darwin")).toBe("terminal");
  expect(copyMethod({ TERM: "dumb" }, "linux")).toBeNull();
});

test("an OSC 52 copy carries the text as base64 and ends without a bell", () => {
  expect(osc52("héllo")).toBe(`\x1b]52;c;${Buffer.from("héllo").toString("base64")}\x1b\\`);
  expect(osc52("héllo")).not.toContain("\x07");
});

test("the clipboard writer can be pointed at a file", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "clue-copy-")), "clip.txt");
  process.env.CLUE_TEST_CLIPBOARD_OUT = file;
  try {
    expect(await writeClipboard("héllo")).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("héllo");
  } finally {
    delete process.env.CLUE_TEST_CLIPBOARD_OUT;
  }
});
