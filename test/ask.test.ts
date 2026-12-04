import { afterAll, beforeAll, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnthropicProvider } from "../src/core/providers/anthropic/provider";
import { Session } from "../src/core/sessions/session";
import { requests, startMockApi, threadFaults, wire } from "./mock-api";
import { modelRequest, testCredential, testCore } from "./core";

const provider = new AnthropicProvider(testCredential);

let server: ReturnType<typeof startMockApi>;
const home = mkdtempSync(join(tmpdir(), "orbit-test-"));

beforeAll(() => {
  server = startMockApi();
});
afterAll(() => server.stop(true));

const run = async (args: string[], options: { cwd?: string; home?: string } = {}) => {
  const proc = Bun.spawn(["bun", join(import.meta.dir, "../src/main.ts"), ...args], {
    cwd: options.cwd ?? join(import.meta.dir, ".."),
    env: {
      ...process.env,
      ORBIT_HOME: options.home ?? home,
      ANTHROPIC_BASE_URL: server.url.origin,
      ANTHROPIC_API_KEY: "sk-ant-test",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
};

test("orbit ask runs a tool and returns the final answer as JSON", async () => {
  const { stdout, stderr, code } = await run(["ask", "--json", "what is this package?"]);
  expect(code, stderr).toBe(0);
  const result = JSON.parse(stdout);
  expect(result.final_output).toContain("The package is called **orbit**");
  expect(result.tools).toBe(1);
  expect(result.cost_usd).toBeGreaterThan(0);

  // Two requests: the first asks, the second carries the tool result.
  const [first, second] = requests.slice(-2) as any[];
  expect(first.system[0].cache_control).toEqual({ type: "ephemeral" });
  expect(first.cache_control).toEqual({ type: "ephemeral" });
  expect(first.messages[0].content[0].text.startsWith("<context>")).toBe(true);
  const toolResult = second.messages.at(-1).content[0];
  expect(toolResult.type).toBe("tool_result");
  expect(toolResult.content).toContain('"name": "orbit"');
  // History is append-only: the second request starts with the first request's messages, unchanged.
  expect(JSON.stringify(second.messages.slice(0, first.messages.length))).toBe(JSON.stringify(first.messages));
});

test("the system prompt and tools are byte-identical across sessions", async () => {
  await run(["ask", "first session"]);
  const a = requests.at(-1) as any;
  await run(["ask", "second session"]);
  const b = requests.at(-1) as any;
  expect(JSON.stringify(a.system)).toBe(JSON.stringify(b.system));
  expect(JSON.stringify(a.tools)).toBe(JSON.stringify(b.tools));
});

// A turn on a saved session, in a new process, as `orbit -r` would run it.
const continueSession = (file: string | undefined, prompt: string) =>
  Bun.spawn(["bun", join(import.meta.dir, "agent-turn.ts"), file!, prompt], {
    env: { ...process.env, ORBIT_HOME: home, ANTHROPIC_BASE_URL: server.url.origin, ANTHROPIC_API_KEY: "sk-ant-test" },
    stdout: "ignore",
    stderr: "inherit",
  }).exited;

test("a session that crashed during a tool call continues, and a torn line loses nothing after it", async () => {
  const { stdout } = await run(["ask", "--json", "before the crash"]);
  const id = JSON.parse(stdout).session_id;
  const [file] = [...new Bun.Glob(`sessions/*/${id}.jsonl`).scanSync({ cwd: home, absolute: true })];
  // The crash: a tool call with no result, then a record cut off mid-line.
  const orphan = {
    role: "assistant",
    content: [{ type: "tool_use", id: "toolu_orphan", name: "shell", input: { command: "sleep 100" } }],
  };
  appendFileSync(file, `${JSON.stringify({ t: "message", message: orphan })}\n{"t":"tool","tool":{"id":"toolu_or`);

  const before = requests.length;
  expect(await continueSession(file, "after the crash")).toBe(0);
  const [tool, prompt] = (requests[before] as any).messages.slice(-2);
  expect(tool.content[0]).toMatchObject({ type: "tool_result", tool_use_id: "toolu_orphan", is_error: true });
  expect(prompt.content).toBe("after the crash");

  // A third run reads the file back: the records written after the torn line are still there.
  const after = requests.length;
  await continueSession(file, "and again");
  const texts = (requests[after] as any).messages.map((message: any) => JSON.stringify(message.content));
  expect(texts.filter((text: string) => text.includes("toolu_orphan")).length).toBe(2);
  expect(texts).toContain(JSON.stringify("after the crash"));
});

test("a torn line followed by one record keeps that record", () => {
  const file = join(home, "torn.jsonl");
  const header = { t: "session", id: "torn", cwd: home, created: 1, version: "0" };
  const message = (text: string) => JSON.stringify({ t: "message", message: { role: "user", content: text } });
  writeFileSync(file, `${JSON.stringify(header)}\n${message("héllo 🎉")}\n{"t":"message",\n${message("kept")}\n`);
  expect(Session.load(testCore, file)!.messages.map((item) => item.content)).toEqual(["héllo 🎉", "kept"]);
  writeFileSync(file, `${JSON.stringify(header)}\n${message("first")}\n{"t":"mess`);
  expect(Session.load(testCore, file)!.messages.map((item) => item.content)).toEqual(["first"]);
});

test("a 400 turns off only a feature it names", () => {
  expect(provider.dropRejectedFeature(new Error("messages.0: image exceeds the size limit"))).toBe(false);
  const request = provider.buildRequest(
    modelRequest({ model: "claude-opus-5-5", effort: "medium", messages: [] }),
  ) as any;
  expect(request.fallbacks).toBe("default");
  expect(request.thinking.display).toBe("updates");
});

test("orbit mcp passes --, --project and --all through to the command", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "orbit-mcp-")));
  const mcpHome = mkdtempSync(join(tmpdir(), "orbit-mcp-home-"));
  const project = join(cwd, ".mcp.json");

  await run(["mcp", "add", "local", "--", "true", "--flag"], { cwd, home: mcpHome });
  expect(JSON.parse(readFileSync(join(mcpHome, "mcp.json"), "utf8")).mcpServers.local).toEqual({
    command: "true",
    args: ["--flag"],
  });

  await run(["mcp", "add", "--project", "web", "http://127.0.0.1:9/mcp"], { cwd, home: mcpHome });
  expect(JSON.parse(readFileSync(project, "utf8")).mcpServers.web.url).toBe("http://127.0.0.1:9/mcp");

  writeFileSync(
    project,
    JSON.stringify({
      mcpServers: { web: { url: "http://127.0.0.1:9/mcp" }, other: { url: "http://127.0.0.1:9/mcp" } },
    }),
  );
  const { stdout } = await run(["mcp", "approve", "--all"], { cwd, home: mcpHome });
  expect(stdout).toContain("Approved");
  expect(JSON.parse(readFileSync(join(mcpHome, "mcp-approvals.json"), "utf8"))[cwd].other).toMatch(/^approved:/);
});

test("a turn with a tool call creates a thread, then continues it with only the tool result", async () => {
  wire.length = 0;
  const { code, stderr } = await run(["ask", "what is this package?"]);
  expect(code, stderr).toBe(0);
  const [first, second] = wire as any[];
  expect(first.thread).toEqual({ type: "create" });
  expect(first.system).toBeDefined();
  expect(first.tools).toBeDefined();
  expect(first.messages).toHaveLength(1);
  expect(second.thread.type).toBe("continue");
  expect(second.thread.previous_message_id).toStartWith("msg_");
  expect(second.system).toBeUndefined();
  expect(second.tools).toBeUndefined();
  expect(second.messages).toHaveLength(1);
  expect(second.messages[0].content[0].type).toBe("tool_result");
  // The mock rebuilt it as the API does, so the conversation was whole: prompt, tool call, result.
  expect((requests.at(-1) as any).messages.map((message: any) => message.role)).toEqual(["user", "assistant", "user"]);
}, 15_000);

test("a continue that finds no thread is sent again with the whole conversation", async () => {
  wire.length = 0;
  threadFaults.lose = 1;
  const { code, stderr } = await run(["ask", "what is this package?"]);
  threadFaults.lose = 0;
  expect(code, stderr).toBe(0);
  const types = (wire as any[]).map((body) => body.thread.type);
  expect(types).toEqual(["create", "continue", "create"]);
  const replay = wire[2] as any;
  expect(replay.system).toBeDefined();
  expect(replay.messages.map((message: any) => message.role)).toEqual(["user", "assistant", "user"]);
}, 15_000);

test("a proxy that refuses threads without a thread code gets the request without one", async () => {
  wire.length = 0;
  requests.length = 0;
  threadFaults.refuse = true;
  const { code, stderr } = await run(["ask", "what is this package?"]);
  threadFaults.refuse = false;
  expect(code, stderr).toBe(0);
  // Only the first request tried a thread. The rest went out whole, without one.
  expect(wire).toHaveLength(1);
  expect((requests as any[]).every((body) => body.thread === undefined)).toBe(true);
  expect(requests.length).toBeGreaterThanOrEqual(2);
}, 15_000);
