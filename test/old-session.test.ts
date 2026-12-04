import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fromApi, toApi } from "../src/core/providers/anthropic/messages";
import { Session } from "../src/core/sessions/session";
import { replay } from "../src/ui/replay";
import { testCore } from "./core";
import { requests, startMockApi } from "./mock-api";

// A session file from before orbit had its own message types. It holds the Anthropic API's
// messages, in `message` records, and its header names no provider. The first part is a file
// version 0.16.2 wrote against the mock API. The last turn adds blocks the mock never sends.
const FIXTURE = join(import.meta.dir, "fixtures", "old-session.jsonl");
const parse = (text: string) =>
  text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
const messages = (records: any[]) => records.filter((record) => record.t === "message").map((record) => record.message);
// The messages after the compaction, which a resumed session sends after the summary.
const afterSummary = (records: any[]) =>
  messages(records.slice(records.findIndex((record) => record.t === "compacted") + 1));
const records = parse(readFileSync(FIXTURE, "utf8"));
const stored = messages(records);

let server: ReturnType<typeof startMockApi>;
beforeAll(() => {
  server = startMockApi();
});
afterAll(() => server.stop(true));

// The fixture, copied to where a session in `cwd` lives, so new records append to it.
function copy(cwd: string) {
  const file = new Session(testCore, "old-session", cwd, "anthropic").file;
  mkdirSync(dirname(file), { recursive: true });
  const text = readFileSync(FIXTURE, "utf8").replaceAll("/tmp/orbit-old-session", cwd);
  writeFileSync(file, text);
  return file;
}

// Compared as JSON text, so a change in the order of a block's fields fails too.
test("every stored message converts to orbit's types and back unchanged", () => {
  for (const message of stored) expect(JSON.stringify(toApi(fromApi(message)))).toBe(JSON.stringify(message));
});

test("an old session loads on the Anthropic provider", () => {
  const session = Session.load(testCore, copy("/tmp/orbit-old-session"))!;
  expect(session.provider).toBe("anthropic");
  expect(session.transcript).toHaveLength(stored.length);
  expect(session.turns.map((turn) => turn.prompt)).toEqual([
    "read the package",
    "again please",
    "after the summary",
    "search the web, then look at this",
  ]);
  expect(session.summarized).toBe(true);
  expect(session.messages.slice(1).map(toApi)).toEqual(afterSummary(records));
});

test("an old session replays its tools, server calls and text", () => {
  const session = Session.load(testCore, copy("/tmp/orbit-old-session"))!;
  const text = Bun.stripANSI(replay(session).lines.join("\n"));
  expect(text).toContain("Read package.json");
  expect(text).toContain('Searched the web for "bun 1.3"');
  expect(text).toContain("Bun 1.3 is out.");
  expect(text).toContain("It is a single dot.");
});

test("a resumed old session sends its messages as they were stored, and appends orbit's records", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "orbit-old-")));
  const file = copy(cwd);
  const copied = parse(readFileSync(file, "utf8"));
  requests.length = 0;
  const proc = Bun.spawn(["bun", join(import.meta.dir, "agent-turn.ts"), file, "one more"], {
    env: { ...process.env, ANTHROPIC_BASE_URL: server.url.origin, ANTHROPIC_API_KEY: "sk-ant-test" },
    stdout: "pipe",
    stderr: "inherit",
  });
  await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  // The request carries the summary, the stored messages and the new prompt. Only the cache
  // breakpoints the provider adds differ.
  const sent = JSON.parse(
    JSON.stringify(requests[0]!.messages).replaceAll(',"cache_control":{"type":"ephemeral"}', ""),
  );
  expect(JSON.stringify(sent.slice(1, -1))).toBe(JSON.stringify(afterSummary(copied)));
  expect(sent.at(-1)).toEqual({ role: "user", content: "one more" });
  const added = readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .slice(records.length)
    .map((line) => JSON.parse(line));
  expect(added.some((record) => record.t === "msg")).toBe(true);
  expect(added.some((record) => record.t === "message")).toBe(false);
  const reloaded = Session.load(testCore, file)!;
  expect(reloaded.transcript.slice(0, stored.length).map(toApi)).toEqual(messages(copied));
}, 15_000);

test("a new session names its provider, and a file with a provider orbit lacks doesn't load", () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "orbit-new-")));
  const session = Session.create(testCore, cwd, "anthropic");
  session.appendMessage({ role: "user", content: "hi" });
  const [header, message] = parse(readFileSync(session.file, "utf8"));
  expect(header.provider).toBe("anthropic");
  expect(message).toEqual({ t: "msg", message: { role: "user", content: "hi" } });
  writeFileSync(
    session.file,
    readFileSync(session.file, "utf8").replace('"provider":"anthropic"', '"provider":"nobody"'),
  );
  expect(Session.load(testCore, session.file)).toBeNull();
});
