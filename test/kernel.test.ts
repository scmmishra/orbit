import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, type AgentEvents } from "../src/core/agent/loop";
import { SANDBOX_AVAILABLE } from "../src/core/kernel/sandbox";
import { Permissions } from "../src/core/permissions/permissions";
import { Session, type ToolRecord } from "../src/core/sessions/session";
import type { PermissionMode } from "../src/core/settings";
import { testCore } from "./core";

// The kernel, driven by a scripted model. Each script is one reply. The commands are real: they
// run in the user's shell and reach the kernel through `orb` and its socket.

type Event = Record<string, unknown>;
type Block = { type: string; text?: string; content?: unknown; tool_use_id?: string; is_error?: boolean };
type Body = { messages: { role: string; content: string | Block[] }[]; tools: { name: string }[] };

const start = (): Event => ({
  type: "message_start",
  message: {
    id: `msg_${Math.random().toString(36).slice(2)}`,
    type: "message",
    role: "assistant",
    model: "m",
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  },
});
const stop = (reason: string): Event[] => [
  { type: "message_delta", delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 1 } },
  { type: "message_stop" },
];
const say = (value: string): Event[] => [
  start(),
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: value } },
  { type: "content_block_stop", index: 0 },
  ...stop("end_turn"),
];
let callId = 0;
// One reply that makes these tool calls.
const calls = (...uses: [name: string, input: unknown][]): Event[] => [
  start(),
  ...uses.flatMap(([name, input], index) => [
    {
      type: "content_block_start",
      index,
      content_block: { type: "tool_use", id: `call_${++callId}`, name, input: {} },
    },
    { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } },
    { type: "content_block_stop", index },
  ]),
  ...stop("tool_use"),
];
const sh = (command: string): Event[] => calls(["shell", { command }]);

let restore = () => {};
afterEach(() => restore());

const project = () => realpathSync(mkdtempSync(join(tmpdir(), "orbit-kernel-")));

async function run(cwd: string, scripts: Event[][], options: { mode?: PermissionMode; saved?: boolean } = {}) {
  const bodies: Body[] = [];
  const encoder = new TextEncoder();
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      bodies.push((await request.json()) as Body);
      const script = scripts.shift() ?? say("done");
      const text = script.map((item) => `event: ${item.type}\ndata: ${JSON.stringify(item)}\n\n`).join("");
      return new Response(encoder.encode(text), { headers: { "content-type": "text/event-stream" } });
    },
  });
  const base = process.env.ANTHROPIC_BASE_URL;
  const key = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_BASE_URL = server.url.origin;
  process.env.ANTHROPIC_API_KEY = "sk-ant-test";
  const session = Session.create(testCore, cwd, "anthropic");
  session.ephemeral = !options.saved;
  const ends: ToolRecord[] = [];
  const events: AgentEvents = {
    thinking() {},
    text() {},
    textDone() {},
    toolStart() {},
    toolUpdate() {},
    toolEnd: (record) => void ends.push(record),
    review() {},
    confirm: async () => "no",
    notice() {},
    toolsStopped() {},
  };
  const agent = new Agent({
    core: testCore,
    cwd,
    session,
    settings: { model: "claude-opus-5-5", effort: "medium" },
    permissions: new Permissions(options.mode ?? "full-access", {}, cwd),
    mcp: { configuredNames: () => [] } as never,
    skills: () => [],
    events,
    interactive: false,
  });
  restore = () => {
    server.stop(true);
    agent.close();
    process.env.ANTHROPIC_BASE_URL = base;
    process.env.ANTHROPIC_API_KEY = key;
  };
  const turn = await agent.runTurn("go", new AbortController().signal);
  return { agent, session, ends, bodies, turn, orb: agent.task.dir };
}

// The text of everything the user message at the end of a request holds.
function lastUser(body: Body) {
  const content = body.messages.at(-1)!.content;
  if (typeof content === "string") return content;
  return content
    .map((block) => (block.type === "tool_result" ? JSON.stringify(block.content) : (block.text ?? "")))
    .join("\n");
}

test("the model gets two tools", async () => {
  const { bodies } = await run(project(), []);
  // The provider adds the tools it runs itself, such as a web search.
  expect(bodies[0]!.tools.map((tool) => tool.name).filter((name) => !name.startsWith("web_"))).toEqual([
    "shell",
    "edit",
  ]);
});

test("each step ends with the meter, and each entry is a file", async () => {
  const { bodies, orb } = await run(project(), [sh("echo hello; cat $ORB/meter")]);
  // The meter file exists before the first step ends.
  expect(lastUser(bodies[1]!)).toContain("[turn 1, entry 1 |");
  expect(lastUser(bodies[1]!)).toMatch(/<orb>\n\[turn 1, entry 2 \| context .* \| \$\d+\.\d\d \| \d+s\]\n<\/orb>/);
  expect(readdirSync(join(orb, "context")).sort()).toEqual(["1.md", "2.md", "3.md"]);
  expect(readFileSync(join(orb, "context", "2.md"), "utf8")).toContain("hello");
  const [proc] = readdirSync(join(orb, "proc"));
  expect(readFileSync(join(orb, "proc", proc!, "status"), "utf8").trim()).toBe("exited 0");
  expect(readFileSync(join(orb, "proc", proc!, "out"), "utf8")).toContain("hello");
  // The test runs with full access, so nothing is sandboxed.
  expect(readFileSync(join(orb, "rights"), "utf8")).toContain(
    "write: allow\nnet: internet\nmcp: all\nbudget: none\nsandbox: off",
  );
});

test("a command reaches the kernel with orb", async () => {
  const { bodies, ends } = await run(project(), [sh("orb help"), sh("orb context list")]);
  expect(ends[0]!.isError).toBe(false);
  expect(lastUser(bodies[1]!)).toContain("orb context fold <id> <result>");
  // A command the kernel doesn't have says where the answer is.
  expect(lastUser(bodies[2]!)).toContain("To read your context, list the files in");
});

test("a fold replaces the entries after an id with one result", async () => {
  const { bodies, orb, session } = await run(
    project(),
    [sh("echo noise-one"), sh("echo noise-two"), sh('orb context fold 1 "The cause is in src/fs.ts."'), say("ok")],
    { saved: true },
  );
  // The request after the fold: the prompt, then the fold's own call and its result.
  const sent = bodies[3]!.messages;
  expect(sent.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
  const text = lastUser(bodies[3]!);
  expect(text).toContain("[folded entries 2-3.");
  expect(text).toContain("The cause is in src/fs.ts.");
  expect(JSON.stringify(sent)).not.toContain("noise-one");
  expect(readdirSync(join(orb, "archive")).sort()).toEqual(["2.md", "3.md"]);
  expect(readFileSync(join(orb, "archive", "2.md"), "utf8")).toContain("noise-one");
  // The ids go on from the folded ones, and a resumed session rebuilds the same context.
  expect(session.entries).toEqual([1, 4, 4, 5]);
  const resumed = Session.load(testCore, session.file)!;
  expect(resumed.messages).toEqual(session.messages);
  expect(resumed.rewindPoints.map((point) => point.text)).toEqual(["go"]);
});

test("a fold beside another tool call is refused, and so is one whose command fails", async () => {
  const beside = await run(project(), [
    sh("echo keep-me"),
    calls(["shell", { command: 'orb context fold 1 "gone"' }], ["shell", { command: "echo other" }]),
  ]);
  expect(lastUser(beside.bodies[2]!)).toContain("must be the only tool call of its step");
  expect(JSON.stringify(beside.session.messages)).toContain("keep-me");
  const failed = await run(project(), [sh("echo keep-me"), sh('orb context fold 1 "gone" && false')]);
  expect(JSON.stringify(failed.session.messages)).toContain("keep-me");
});

test("a drop removes earlier tool steps", async () => {
  const { bodies } = await run(project(), [sh("echo first-step"), sh("echo second-step"), sh("orb context drop 2")]);
  const sent = JSON.stringify(bodies[3]!.messages);
  expect(sent).not.toContain("first-step");
  expect(sent).toContain("second-step");
  expect(bodies[3]!.messages.map((message) => message.role)).toEqual([
    "user",
    "assistant",
    "user",
    "assistant",
    "user",
  ]);
});

test("a watch reports a command's change with the next step, and not the edit tool's own", async () => {
  const cwd = project();
  writeFileSync(join(cwd, "a.txt"), "one\n");
  const { bodies } = await run(cwd, [
    sh("orb watch a.txt"),
    sh("echo two >> a.txt"),
    calls(["edit", { path: "a.txt", edits: [{ old_string: "one", new_string: "ONE" }] }]),
    sh("sed -i '' 's/two/2/' a.txt || sed -i 's/two/2/' a.txt"),
  ]);
  expect(lastUser(bodies[2]!)).toContain("watch a.txt: appended\ntwo");
  expect(lastUser(bodies[3]!)).not.toContain("watch a.txt");
  expect(lastUser(bodies[4]!)).toContain("watch a.txt: changed");
  expect(lastUser(bodies[4]!)).toContain("-two\n+2");
});

test("a wait returns at once for a process that already ended", async () => {
  const { bodies, ends } = await run(project(), [
    sh("true"),
    sh('orb wait "$ORB/proc/$(ls $ORB/proc | head -1)/status"'),
  ]);
  expect(ends[1]!.isError).toBe(false);
  expect(lastUser(bodies[2]!)).toContain("exited 0");
});

test("edit creates a file, and says when a file changed outside since its last write", async () => {
  const cwd = project();
  const { bodies } = await run(cwd, [
    calls(["edit", { path: "src/new.ts", edits: [{ old_string: "", new_string: "export const a = 1;\n" }] }]),
    sh("sleep 0.02; echo '// by hand' >> src/new.ts"),
    calls(["edit", { path: "src/new.ts", edits: [{ old_string: "a = 1", new_string: "a = 2" }] }]),
  ]);
  expect(lastUser(bodies[1]!)).toContain("Created src/new.ts");
  expect(lastUser(bodies[3]!)).toContain("This file changed outside since entry 2.");
  expect(readFileSync(join(cwd, "src", "new.ts"), "utf8")).toBe("export const a = 2;\n// by hand\n");
});

test("a subagent is a process: it answers through orb, and it is read-only", async () => {
  const cwd = project();
  const { bodies, orb } = await run(cwd, [
    sh('orb run agent "Change a.txt"'),
    // The subagent's replies: it tries to write, then answers.
    calls(["edit", { path: "a.txt", edits: [{ old_string: "", new_string: "x" }] }]),
    say("I could not write a.txt."),
  ]);
  expect(JSON.stringify(bodies[2]!.messages)).toContain("this process is read-only");
  expect(lastUser(bodies[3]!)).toContain("I could not write a.txt.");
  expect(existsSync(join(cwd, "a.txt"))).toBe(false);
  const agent = readdirSync(join(orb, "agents"))[0]!;
  expect(readFileSync(join(orb, "proc", agent, "status"), "utf8").trim()).toBe("exited 0");
  expect(readFileSync(join(orb, "proc", agent, "out"), "utf8")).toContain("I could not write a.txt.");
});

test("a subagent takes a single model of its parent's provider", async () => {
  const { bodies, ends } = await run(project(), [
    sh('orb run agent "look around" --model gpt-6-luna'),
    // A pair needs the advisor, and a subagent works without it.
    sh('orb run agent "look around" --model sonnet+opus'),
    sh('orb run agent "look around" --model haiku --effort huge'),
    sh('orb run agent "look around" --model haiku'),
    say("looked"),
  ]);
  expect(ends.map((record) => record.isError)).toEqual([true, true, true, false]);
  expect(lastUser(bodies[1]!)).toContain("isn't a model a subagent of this session can run on");
  expect(lastUser(bodies[2]!)).toContain("isn't a model a subagent of this session can run on");
  expect(lastUser(bodies[3]!)).toContain("Unknown effort huge");
  // The fourth request is the subagent's own, on the model the command picked.
  expect((bodies[4] as { model?: string }).model).toBe("claude-haiku-5-5");
  expect(lastUser(bodies[5]!)).toContain("looked");
});

test.skipIf(!SANDBOX_AVAILABLE)(
  "a command writes its folder and nothing else, and still reaches the kernel",
  async () => {
    const cwd = project();
    Bun.spawnSync(["git", "init", "-q", cwd]);
    const outside = join(project(), "leak.txt");
    const { ends, bodies, orb } = await run(
      cwd,
      [
        sh("echo in > inside.txt && cat <<EOF > heredoc.txt\nhi\nEOF"),
        sh(`echo out > ${outside}`),
        sh("echo evil > .git/hooks/pre-commit"),
        sh("orb help"),
        calls(["shell", { command: `echo out > ${outside}`, unsandboxed: true }]),
      ],
      { mode: "ask" },
    );
    expect(ends.map((record) => record.isError)).toEqual([false, true, true, false, true]);
    expect(existsSync(join(cwd, "inside.txt"))).toBe(true);
    expect(readFileSync(join(cwd, "heredoc.txt"), "utf8")).toBe("hi\n");
    expect(existsSync(outside)).toBe(false);
    expect(existsSync(join(cwd, ".git", "hooks", "pre-commit"))).toBe(false);
    // The rights file says why.
    expect(readFileSync(join(orb, "rights"), "utf8")).toContain("write denied in: .git/hooks and .git/config");
    // Leaving the sandbox needs approval, and nobody is there to give it.
    expect(lastUser(bodies[5]!)).toContain("needs the user's approval");
  },
);

test.skipIf(!SANDBOX_AVAILABLE)("orb run narrows a command's rights", async () => {
  const cwd = project();
  const { bodies, ends } = await run(cwd, [
    sh("orb run --read-only -- sh -c 'echo x > made.txt'"),
    sh("orb run --no-net -- curl -sS -m 3 http://127.0.0.1:9"),
  ]);
  expect(ends.map((record) => record.isError)).toEqual([true, true]);
  expect(lastUser(bodies[1]!)).toContain("Operation not permitted");
  expect(existsSync(join(cwd, "made.txt"))).toBe(false);
});
