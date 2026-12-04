import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, Core, McpManager, ModelError, Permissions, Session, type AgentEvents } from "../src/core";
import { systemPrompt } from "../src/core/agent/prompt";
import { reviewAction } from "../src/core/permissions/reviewer";
import { toInput } from "../src/core/providers/google/messages";
import { thinkingLevel } from "../src/core/providers/google/models";
import { cost, providerOf, resolveModel } from "../src/core/providers/models";
import type { Credential, Message, StreamEvent } from "../src/core/providers/types";
import { withoutThinking } from "../src/core/sessions/session";
import { toolDefinitions } from "../src/core/tools";
import { failure, startMockGoogle, usage as apiUsage, type GoogleBody } from "./mock-google";

const servers: ReturnType<typeof startMockGoogle>[] = [];
afterAll(() => servers.forEach((server) => server.stop(true)));

const MODEL = "gemini-4-neon";
const folder = (name: string) => realpathSync(mkdtempSync(join(tmpdir(), `orbit-${name}-`)));

// A host on Google, with an API key against its own mock server.
function host() {
  const server = startMockGoogle();
  servers.push(server);
  const credential: Credential = { type: "api_key", key: "gemini-test", baseUrl: `${server.url.origin}/v1beta` };
  const core = new Core({ home: folder("google-home"), credential: async () => credential });
  return { core, server, bodies: () => server.received.map((entry) => entry.body) };
}

function project() {
  const cwd = folder("google-project");
  writeFileSync(join(cwd, "package.json"), '{ "name": "orbit" }\n');
  return cwd;
}

function agent(core: Core, cwd: string, session = Session.create(core, cwd, "google")) {
  const notices: string[] = [];
  const events: AgentEvents = {
    thinking() {},
    text() {},
    textDone() {},
    toolStart() {},
    toolUpdate() {},
    toolEnd() {},
    review() {},
    confirm: async () => "no",
    question: async () => null,
    notice: (text) => notices.push(text),
  };
  const agent = new Agent({
    core,
    cwd,
    session,
    settings: { model: MODEL, effort: "high" },
    permissions: new Permissions("full-access", {}, cwd),
    mcp: new McpManager(core, cwd),
    skills: () => [],
    events,
    interactive: false,
  });
  return Object.assign(agent, { notices });
}

const signal = () => new AbortController().signal;
const kinds = (body: GoogleBody) => body.input.map((step) => step.type);
const request = (text: string) => ({
  model: MODEL,
  effort: "low" as const,
  system: "s",
  tools: [],
  messages: [{ role: "user" as const, content: text }],
});

beforeEach(() => servers.forEach((server) => server.failures.splice(0)));

test("a plain reply runs on Gemini with orbit's prompt and tools, and costs Google's prices", async () => {
  const { core, server, bodies } = host();
  const run = agent(core, project());
  const turn = await run.runTurn("say hello", signal());
  expect(turn.stop).toBe("end_turn");
  expect(run.session.transcript.at(-1)).toMatchObject({
    content: [
      { type: "thinking", text: "Greeting." },
      { type: "text", text: "Hello from Gemini." },
    ],
  });
  const [body] = bodies();
  expect(server.received[0].path).toBe("/v1beta/interactions");
  expect(server.received[0].headers["x-goog-api-key"]).toBe("gemini-test");
  expect(body).toMatchObject({ model: MODEL, store: false, stream: true });
  expect(body.generation_config).toEqual({ thinking_level: "high", thinking_summaries: "auto" });
  expect(body.system_instruction).toBe(systemPrompt("google"));
  expect(body.system_instruction).toContain("Use web_search only for facts");
  expect(body.system_instruction).not.toContain("web_fetch");
  const tools = body.tools!.map((tool) => tool.name ?? tool.type);
  expect(tools).toEqual([...toolDefinitions("google").map((tool) => tool.name), "google_search"]);
  expect(body.tools![0]).toEqual({
    type: "function",
    name: toolDefinitions("google")[0].name,
    description: toolDefinitions("google")[0].description,
    parameters: toolDefinitions("google")[0].schema,
  });
  // The subagent tool offers only Gemini's models.
  const subagent = body.tools!.find((tool) => tool.name === "subagent")!;
  expect(subagent.description).toContain("use hydrogen for a simple search");
  expect(JSON.stringify(subagent.parameters)).not.toContain("haiku");
  // The prompt's tokens count its cached part, and a search's results bill as input. Thoughts bill as output.
  const counted = { input: 450, output: 52, cacheRead: 2000, cacheWrite: 0, webSearches: 0 };
  expect(turn.usage).toEqual(counted);
  expect(turn.cost).toBeCloseTo(cost(MODEL, counted)!, 10);
  expect(turn.context).toBe(apiUsage.total_input_tokens);
});

test("a tool call runs, and its result goes back after the thought, unchanged", async () => {
  const { core, bodies } = host();
  const run = agent(core, project());
  const turn = await run.runTurn("read the package", signal());
  expect(turn.stop).toBe("end_turn");
  expect(turn.tools).toBe(1);
  const [first, second] = bodies();
  expect(kinds(first)).toEqual(["user_input"]);
  expect(kinds(second)).toEqual(["user_input", "thought", "model_output", "function_call", "function_result"]);
  // The mock refuses a changed thought, so the second request proves it came back whole.
  expect(second.input[1]).toEqual({
    type: "thought",
    summary: [{ type: "text", text: "Checking the package file." }],
    signature: expect.stringMatching(/^sig-/),
  });
  expect(second.input[3]).toEqual({
    type: "function_call",
    id: "call_1_0",
    name: "read_file",
    arguments: { path: "package.json" },
  });
  const result = second.input[4];
  expect(result).toMatchObject({ call_id: "call_1_0", name: "read_file" });
  expect(result.result[0].text).toContain('"name": "orbit"');
});

test("parallel tool calls each get their result", async () => {
  const { core, bodies } = host();
  const cwd = project();
  writeFileSync(join(cwd, "README.md"), "# readme\n");
  const turn = await agent(core, cwd).runTurn("read both in parallel", signal());
  expect(turn.tools).toBe(2);
  const results = bodies()[1].input.filter((step) => step.type === "function_result");
  expect(results.map((step) => step.call_id)).toEqual(["call_1_0", "call_1_1"]);
});

test("a call without an id, or with one taken, gets its own, and its result names it", async () => {
  const { core, bodies } = host();
  const cwd = project();
  writeFileSync(join(cwd, "README.md"), "# readme\n");
  const turn = await agent(core, cwd).runTurn("read them without ids", signal());
  expect(turn.tools).toBe(3);
  const second = bodies()[1].input;
  const ids = second.filter((step) => step.type === "function_call").map((step) => step.id);
  expect(ids[1]).toBe("same");
  expect(ids[0]).toMatch(/^call_/);
  expect(ids[2]).toMatch(/^call_/);
  expect(new Set(ids).size).toBe(3);
  expect(second.filter((step) => step.type === "function_result").map((step) => step.call_id)).toEqual(ids);
});

test("an image goes as an image item, in the prompt and in a tool result", async () => {
  const { core, bodies } = host();
  const image = { type: "image" as const, mediaType: "image/png", data: "iVBORw0KGgo=" };
  await agent(core, project()).runTurn("say hello", signal(), [image]);
  expect(bodies()[0].input[0].content).toContainEqual({ type: "image", mime_type: "image/png", data: "iVBORw0KGgo=" });
  const messages: Message[] = [
    { role: "user", content: "look" },
    { role: "assistant", content: [{ type: "tool_call", id: "c1", name: "read_file", input: { path: "a.png" } }] },
    { role: "user", content: [{ type: "tool_result", callId: "c1", content: [image], isError: true }] },
  ];
  expect(toInput(messages).at(-1)).toEqual({
    type: "function_result",
    call_id: "c1",
    name: "read_file",
    result: [{ type: "image", mime_type: "image/png", data: "iVBORw0KGgo=" }],
    is_error: true,
  });
});

test("a Google Search shows as orbit's web_search, and goes back with its reply", async () => {
  const { core, bodies } = host();
  const run = agent(core, project());
  const turn = await run.runTurn("search the web", signal());
  expect(turn.usage.webSearches).toBe(1);
  expect(turn.cost).toBeCloseTo(cost(MODEL, turn.usage)!, 10);
  const record = [...run.session.tools.values()].find((tool) => tool.name === "web_search");
  expect(record?.input).toEqual({ query: "bun 1.4" });
  await run.runTurn("say hello", signal());
  expect(kinds(bodies()[1])).toEqual([
    "user_input",
    "thought",
    "google_search_call",
    "google_search_result",
    "model_output",
    "user_input",
  ]);
  expect(bodies()[1].input[2].signature).toBe("gs-sig-1");
});

test("the permission reviewer asks Gemini's fast model for JSON", async () => {
  const { core, bodies } = host();
  const verdict = await reviewAction(core, "google", "shell", { command: "ls" }, "list files", signal(), {
    earlierRequests: [],
    recentCalls: [],
  });
  expect(verdict).toEqual({ approved: true, reviewer: "hydrogen" });
  const [body] = bodies();
  expect(body.model).toBe("gemini-4-hydrogen");
  expect(body.generation_config).toEqual({ thinking_level: "low" });
  expect(body.response_format).toMatchObject({ type: "text", mime_type: "application/json" });
  expect(body.tools).toBeUndefined();
});

test("compaction summarizes through the same API", async () => {
  const { core, bodies } = host();
  const run = agent(core, project());
  await run.runTurn("read the package", signal());
  const result = await run.compact(signal());
  expect(result).toMatchObject({ kept: 0 });
  expect(JSON.stringify(run.session.messages[0])).toContain("Summary of the conversation.");
  await run.runTurn("say hello", signal());
  expect(kinds(bodies().at(-1)!)).toEqual(["user_input", "user_input"]);
});

test("a reply whose thought a compaction dropped sends Google's placeholder before its calls", async () => {
  const { core } = host();
  const provider = await core.provider("google");
  const run = agent(core, project());
  await run.runTurn("read the package", signal());
  const kept = run.session.messages.map(withoutThinking);
  const steps = toInput(kept);
  expect(steps.map((step) => step.type)).toEqual([
    "user_input",
    "model_output",
    "thought",
    "function_call",
    "function_result",
    "model_output",
  ]);
  expect(steps[2]).toEqual({ type: "thought", signature: "skip_thought_signature_validator" });
  const messages: Message[] = [...kept, { role: "user", content: "say hello" }];
  const events: StreamEvent[] = [];
  for await (const event of provider.stream({ ...request("x"), messages }, signal())) events.push(event);
  expect(events.at(-1)?.type).toBe("done");
});

async function failWith(response: () => Response, times = 1) {
  const { core, server } = host();
  for (let index = 0; index < times; index++) server.failures.push(response());
  const provider = await core.provider("google");
  try {
    for await (const _ of provider.stream(request("say hello"), signal()));
  } catch (error) {
    return { error: error as ModelError, tries: server.received.length };
  }
  return { error: null, tries: server.received.length };
}

const now = { "retry-after": "0" };

test("each kind of API error becomes orbit's ModelError", async () => {
  const badKey = await failWith(() => failure(400, "API key not valid.", [{ reason: "API_KEY_INVALID" }]));
  expect(badKey.error).toBeInstanceOf(ModelError);
  expect([badKey.error?.kind, badKey.error?.status, badKey.tries]).toEqual(["auth", 400, 1]);
  expect(badKey.error?.detail).toBe("API key not valid.");
  const unauthenticated = await failWith(() => failure(401, "Request had invalid authentication credentials."));
  expect([unauthenticated.error?.kind, unauthenticated.tries]).toEqual(["auth", 1]);
  const forbidden = await failWith(() => failure(403, "The OAuth client is not authorized to use this API."));
  expect([forbidden.error?.kind, forbidden.tries]).toEqual(["auth", 1]);
  const limited = await failWith(() => failure(429, "Requests per minute limit exceeded.", [], now), 4);
  expect([limited.error?.kind, limited.tries]).toEqual(["rate_limit", 4]);
  const server = await failWith(() => failure(500, "Internal error.", [], now), 4);
  expect([server.error?.kind, server.tries]).toEqual(["server", 4]);
  const refused = await failWith(() => failure(400, "Invalid value for thinking_level."));
  expect([refused.error?.kind, refused.tries]).toEqual(["other", 1]);
  // A daily quota stays spent, so it isn't sent again.
  const daily = await failWith(() =>
    failure(429, "Quota exceeded.", [{ violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel" }] }], now),
  );
  expect([daily.error?.kind, daily.tries]).toEqual(["rate_limit", 1]);
  // A passing failure is sent again, and the retry's reply counts.
  expect(await failWith(() => failure(503, "Unavailable.", [], now))).toEqual({ error: null, tries: 2 });
});

test("a stopped request, broken arguments, a stream error and a lost server are ModelErrors too", async () => {
  const { core } = host();
  const provider = await core.provider("google");
  const controller = new AbortController();
  controller.abort();
  const errorOf = async (text: string, abort = signal()) => {
    try {
      for await (const _ of provider.stream(request(text), abort));
    } catch (error) {
      return error as ModelError;
    }
  };
  expect((await errorOf("say hello", controller.signal))?.kind).toBe("aborted");
  expect((await errorOf("broken arguments"))?.kind).toBe("broken_tool_input");
  const midway = await errorOf("fail mid-stream");
  expect([midway?.kind, midway?.message]).toEqual(["rate_limit", "Too many requests."]);
  const gone = new Core({
    home: folder("google-gone"),
    credential: async () => ({ type: "api_key", key: "k", baseUrl: "http://127.0.0.1:9/v1beta" }),
  });
  const lost = await (await gone.provider("google")).checkModel(MODEL, 2000).catch((error) => error);
  expect(lost).toBeInstanceOf(ModelError);
  expect(lost.kind).toBe("other");
});

test("a cut-off reply maps to max_tokens, and the API's model list checks a model", async () => {
  const { core } = host();
  const run = agent(core, project());
  expect((await run.runTurn("run long", signal())).stop).toBe("max_tokens");
  const provider = await core.provider("google");
  await provider.checkModel(MODEL, 2000);
  const missing = await provider.checkModel("gpt-6-luna", 2000).catch((error) => error);
  expect([missing.kind, missing.status]).toEqual(["other", 404]);
});

test("a new key from the host reaches the next request", async () => {
  const server = startMockGoogle();
  servers.push(server);
  server.keys.add("key-1");
  let key = "key-0";
  const core = new Core({
    home: folder("google-refresh"),
    credential: async () => ({ type: "api_key", key, baseUrl: `${server.url.origin}/v1beta` }),
  });
  const run = agent(core, project());
  const refused = await run.runTurn("say hello", signal()).catch((error) => error);
  expect(refused.kind).toBe("auth");
  key = "key-1";
  expect((await run.runTurn("say hello", signal())).stop).toBe("end_turn");
});

test("effort maps to each model's thinking levels", () => {
  expect(["low", "medium", "high", "xhigh", "max"].map((effort) => thinkingLevel("gemini-4-neon", effort))).toEqual([
    "low",
    "medium",
    "high",
    "xhigh",
    "xhigh",
  ]);
  expect(thinkingLevel("gemini-4-carbon", "xhigh")).toBe("high");
  expect(thinkingLevel("gemini-3.5-flash-lite", "max")).toBe("high");
  expect(thinkingLevel("gemini-5-unlisted", "max")).toBe("high");
});

test("a session resumed on Google sends its saved thoughts back unchanged", async () => {
  const { core, bodies } = host();
  const cwd = project();
  const first = agent(core, cwd);
  await first.runTurn("read the package", signal());
  const loaded = Session.load(core, first.session.file)!;
  expect(loaded.provider).toBe("google");
  // The mock refuses a changed thought, so a reply means the file kept every step as it came.
  const turn = await agent(core, cwd, loaded).runTurn("say hello", signal());
  expect(turn.stop).toBe("end_turn");
  expect(kinds(bodies().at(-1)!)).toEqual([
    "user_input",
    "thought",
    "model_output",
    "function_call",
    "function_result",
    "thought",
    "model_output",
    "user_input",
  ]);
});

test("a session stays on its provider, and models resolve to theirs", async () => {
  const { core } = host();
  const cwd = project();
  const run = agent(core, cwd);
  await run.runTurn("say hello", signal());
  const loaded = Session.load(core, run.session.file)!;
  expect(loaded.modelFor("claude-opus-5-5")).toBe(MODEL);
  expect(loaded.modelFor("gpt-6.2-sol")).toBe(MODEL);
  expect(loaded.modelFor("gemini-4-carbon")).toBe("gemini-4-carbon");
  expect(Session.create(core, cwd, "google").modelFor("opus")).toBe("gemini-4-neon");
  expect(Session.create(core, cwd, "openai").modelFor(MODEL)).toBe("gpt-6.2-sol");
  expect(resolveModel("neon")).toBe("gemini-4-neon");
  expect(resolveModel("carbon 4")).toBe("gemini-4-carbon");
  expect(resolveModel("hydrogen")).toBe("gemini-4-hydrogen");
  expect(resolveModel("flash-lite")).toBe("gemini-3.5-flash-lite");
  expect(resolveModel("gemini-3.5-flash-lite")).toBe("gemini-3.5-flash-lite");
  expect(providerOf("gemini-4-neon")).toBe("google");
  expect(providerOf("gemini-5-unlisted")).toBe("google");
  expect(providerOf("claude-haiku-5-5")).toBe("anthropic");
});

test("a subagent runs on its parent's provider, and takes only its models", async () => {
  const { core, bodies } = host();
  const run = agent(core, project());
  const subagent = (await import("../src/core/tools/misc")).subagent;
  const context = { session: run.session, subagent: async () => ({ content: "ran" }) } as never;
  expect((await subagent.run({ task: "t", description: "d", model: "luna" }, context)).content).toContain(
    "Unknown model",
  );
  expect((await subagent.run({ task: "t", description: "d", model: "flash-lite" }, context)).content).toBe("ran");
  expect(bodies()).toEqual([]);
});
