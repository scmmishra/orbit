import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, Core, McpManager, ModelError, Permissions, Session, type AgentEvents } from "../src/core";
import { systemPrompt } from "../src/core/agent/prompt";
import { reviewAction } from "../src/core/permissions/reviewer";
import { cost, providerOf, resolveModel } from "../src/core/providers/models";
import { toInput } from "../src/core/providers/openai/messages";
import type { Credential, Message, StreamEvent } from "../src/core/providers/types";
import { withoutThinking } from "../src/core/sessions/session";
import { toolDefinitions } from "../src/core/tools";
import { startMockOpenAI, usage as apiUsage, type OpenAIBody } from "./mock-openai";

const servers: ReturnType<typeof startMockOpenAI>[] = [];
afterAll(() => servers.forEach((server) => server.stop(true)));

const MODEL = "gpt-6.2-sol";
const folder = (name: string) => realpathSync(mkdtempSync(join(tmpdir(), `orbit-${name}-`)));

// A host on OpenAI, with a key against its own mock server, or a ChatGPT sign-in against the
// mock's backend path.
function host(kind: "api_key" | "oauth" = "api_key") {
  const server = startMockOpenAI();
  servers.push(server);
  const credential: Credential =
    kind === "api_key"
      ? { type: "api_key", key: "sk-test", baseUrl: `${server.url.origin}/v1` }
      : { type: "oauth", token: "plan-token", account: "account-1", baseUrl: `${server.url.origin}/backend-api/codex` };
  const core = new Core({ home: folder("openai-home"), credential: async () => credential });
  return { core, server, bodies: () => server.received.map((entry) => entry.body) };
}

function project() {
  const cwd = folder("openai-project");
  writeFileSync(join(cwd, "package.json"), '{ "name": "orbit" }\n');
  return cwd;
}

function agent(core: Core, cwd: string, session = Session.create(core, cwd, "openai")) {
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
const kinds = (body: OpenAIBody) => body.input.map((item) => item.type ?? item.role);

beforeEach(() => servers.forEach((server) => server.failures.splice(0)));

test("a plain reply runs on OpenAI with orbit's prompt and tools, and costs OpenAI's prices", async () => {
  const { core, bodies } = host();
  const run = agent(core, project());
  const turn = await run.runTurn("say hello", signal());
  expect(turn.stop).toBe("end_turn");
  expect(run.session.transcript.at(-1)).toMatchObject({
    content: [{ type: "thinking" }, { type: "text", text: "Hello from GPT." }],
  });
  const [body] = bodies();
  expect(body).toMatchObject({ model: MODEL, store: false, stream: true, include: ["reasoning.encrypted_content"] });
  expect(body.reasoning).toEqual({ effort: "high", summary: "auto" });
  expect(body.max_output_tokens).toBeUndefined();
  expect(body.instructions).toBe(systemPrompt("openai"));
  expect(body.instructions).toContain("Use web_search only for facts");
  expect(body.instructions).not.toContain("web_fetch");
  const tools = body.tools!.map((tool) => tool.name ?? tool.type);
  expect(tools).toEqual([...toolDefinitions("openai").map((tool) => tool.name), "web_search"]);
  // A tool with optional fields can't be strict on this API.
  const readFile = body.tools!.find((tool) => tool.name === "read_file")!;
  expect(readFile.strict).toBe(false);
  // The subagent tool offers only OpenAI's models.
  const subagent = body.tools!.find((tool) => tool.name === "subagent")!;
  expect(subagent.description).toContain("use luna for a simple search");
  expect(JSON.stringify(subagent.parameters)).not.toContain("haiku");
  // input_tokens counts the cache reads and writes, so they come off it.
  const counted = { input: 120, output: 40, cacheRead: 2000, cacheWrite: 300, webSearches: 0 };
  expect(turn.usage).toEqual(counted);
  expect(turn.cost).toBeCloseTo(cost(MODEL, counted)!, 10);
  expect(turn.context).toBe(apiUsage.input_tokens);
});

test("a tool call runs, and its result goes back with the reasoning unchanged", async () => {
  const { core, bodies } = host();
  const run = agent(core, project());
  const turn = await run.runTurn("read the package", signal());
  expect(turn.stop).toBe("end_turn");
  expect(turn.tools).toBe(1);
  const [first, second] = bodies();
  expect(kinds(first)).toEqual(["user"]);
  expect(kinds(second)).toEqual(["user", "reasoning", "message", "function_call", "function_call_output"]);
  const output = second.input.at(-1)!;
  expect(output.call_id).toBe(second.input[3].call_id);
  expect(output.output).toContain('"name": "orbit"');
  // The mock refuses a reasoning item that changed, so the second request proves it came back whole.
  expect(second.input[1]).toEqual({
    type: "reasoning",
    id: expect.stringMatching(/^rs_/),
    summary: [{ type: "summary_text", text: "Checking the package file." }],
    encrypted_content: expect.stringMatching(/^sealed-/),
  });
  expect(second.input[3]).toMatchObject({
    type: "function_call",
    id: expect.stringMatching(/^fc_/),
    name: "read_file",
  });
  expect(second.prompt_cache_key).toBe(first.prompt_cache_key!);
});

test("parallel tool calls each get their result", async () => {
  const { core, bodies } = host();
  const cwd = project();
  writeFileSync(join(cwd, "README.md"), "# readme\n");
  const turn = await agent(core, cwd).runTurn("read both in parallel", signal());
  expect(turn.tools).toBe(2);
  const outputs = bodies()[1].input.filter((item) => item.type === "function_call_output");
  expect(outputs.map((item) => item.call_id)).toEqual([expect.stringMatching(/_0$/), expect.stringMatching(/_1$/)]);
});

test("an image goes as an input image", async () => {
  const { core, bodies } = host();
  const image = { type: "image" as const, mediaType: "image/png", data: "iVBORw0KGgo=" };
  await agent(core, project()).runTurn("say hello", signal(), [image]);
  const content = bodies()[0].input[0].content as Record<string, unknown>[];
  expect(content).toContainEqual({
    type: "input_image",
    image_url: "data:image/png;base64,iVBORw0KGgo=",
    detail: "auto",
  });
});

test("a web search shows as orbit's web_search, and goes back with its reply", async () => {
  const { core, bodies } = host();
  const run = agent(core, project());
  const turn = await run.runTurn("search the web", signal());
  expect(turn.usage.webSearches).toBe(1);
  const record = [...run.session.tools.values()].find((tool) => tool.name === "web_search");
  expect(record?.input).toEqual({ query: "bun 1.4" });
  await run.runTurn("say hello", signal());
  expect(kinds(bodies()[1])).toEqual(["user", "reasoning", "web_search_call", "message", "user"]);
});

test("the permission reviewer asks OpenAI's fast model for JSON", async () => {
  const { core, bodies } = host();
  const verdict = await reviewAction(core, "openai", "shell", { command: "ls" }, "list files", signal(), {
    earlierRequests: [],
    recentCalls: [],
  });
  expect(verdict).toEqual({ approved: true, reviewer: "luna" });
  const [body] = bodies();
  expect(body.model).toBe("gpt-6-luna");
  expect(body.reasoning).toEqual({ effort: "low" });
  expect(body.text?.format).toMatchObject({ type: "json_schema", strict: true });
});

test("compaction summarizes through the same API", async () => {
  const { core, bodies } = host();
  const run = agent(core, project());
  await run.runTurn("read the package", signal());
  const result = await run.compact(signal());
  expect(result).toMatchObject({ kept: 0 });
  expect(run.session.messages[0]).toMatchObject({ role: "user" });
  expect(JSON.stringify(run.session.messages[0])).toContain("Summary of the conversation.");
  await run.runTurn("say hello", signal());
  expect(kinds(bodies().at(-1)!)).toEqual(["user", "user"]);
});

test("a reply without its reasoning goes back without item ids", async () => {
  const { core } = host();
  const provider = await core.provider("openai");
  const cwd = project();
  const run = agent(core, cwd);
  await run.runTurn("read the package", signal());
  // As a compaction keeps them: the same messages, without their thinking.
  const kept = run.session.messages.map(withoutThinking);
  const items = toInput(kept);
  expect(items.some((item) => "id" in item)).toBe(false);
  const messages: Message[] = [...kept, { role: "user", content: "say hello" }];
  const request = { model: MODEL, effort: "low" as const, system: "s", tools: [], messages };
  const events: StreamEvent[] = [];
  for await (const event of provider.stream(request, signal())) events.push(event);
  expect(events.at(-1)?.type).toBe("done");
});

async function failWith(fault: { status: number; code?: string }, times = 1) {
  const { core, server } = host();
  for (let index = 0; index < times; index++) server.failures.push(fault);
  const provider = await core.provider("openai");
  const request = {
    model: MODEL,
    effort: "low" as const,
    system: "s",
    tools: [],
    messages: [{ role: "user" as const, content: "say hello" }],
  };
  try {
    for await (const _ of provider.stream(request, signal()));
  } catch (error) {
    return { error: error as ModelError, tries: server.received.length };
  }
  return { error: null, tries: server.received.length };
}

test("each kind of API error becomes orbit's ModelError", async () => {
  const auth = await failWith({ status: 401 });
  expect(auth.error).toBeInstanceOf(ModelError);
  expect([auth.error?.kind, auth.error?.status, auth.tries]).toEqual(["auth", 401, 1]);
  const limited = await failWith({ status: 429, code: "rate_limit_exceeded" }, 4);
  expect([limited.error?.kind, limited.tries]).toEqual(["rate_limit", 4]);
  const server = await failWith({ status: 500 }, 4);
  expect([server.error?.kind, server.tries]).toEqual(["server", 4]);
  const refused = await failWith({ status: 400 });
  expect([refused.error?.kind, refused.tries]).toEqual(["other", 1]);
  // A spent quota stays spent, so it isn't sent again.
  const quota = await failWith({ status: 429, code: "insufficient_quota" });
  expect([quota.error?.kind, quota.tries]).toEqual(["rate_limit", 1]);
  // A passing failure is sent again, and the retry's reply counts.
  expect(await failWith({ status: 503 }, 1)).toEqual({ error: null, tries: 2 });
});

test("a stopped request, broken arguments and a lost server are ModelErrors too", async () => {
  const { core } = host();
  const provider = await core.provider("openai");
  const controller = new AbortController();
  controller.abort();
  const request = (text: string) => ({
    model: MODEL,
    effort: "low" as const,
    system: "s",
    tools: [],
    messages: [{ role: "user" as const, content: text }],
  });
  const errorOf = async (text: string, abort = signal()) => {
    try {
      for await (const _ of provider.stream(request(text), abort));
    } catch (error) {
      return error as ModelError;
    }
  };
  expect((await errorOf("say hello", controller.signal))?.kind).toBe("aborted");
  expect((await errorOf("broken arguments"))?.kind).toBe("broken_tool_input");
  const gone = new Core({
    home: folder("openai-gone"),
    credential: async () => ({ type: "api_key", key: "k", baseUrl: "http://127.0.0.1:9/v1" }),
  });
  const lost = await (await gone.provider("openai")).checkModel(MODEL, 2000).catch((error) => error);
  expect(lost).toBeInstanceOf(ModelError);
  expect(lost.kind).toBe("other");
});

test("a turn whose tool input stays broken asks again, then fails", async () => {
  const { core, bodies } = host();
  const run = agent(core, project());
  const error = await run.runTurn("broken arguments", signal()).catch((caught) => caught);
  expect(error).toBeInstanceOf(ModelError);
  expect(error.kind).toBe("broken_tool_input");
  expect(bodies().length).toBe(3);
});

test("a refusal and a cut-off reply map to orbit's stops", async () => {
  const { core } = host();
  const run = agent(core, project());
  expect((await run.runTurn("decline this", signal())).stop).toBe("refusal");
  expect(run.notices).toContain("OpenAI declined this request.");
  expect((await run.runTurn("run long", signal())).stop).toBe("max_tokens");
});

test("a ChatGPT sign-in reaches the backend with its account, and costs nothing", async () => {
  const { core, server } = host("oauth");
  const turn = await agent(core, project()).runTurn("read the package", signal());
  expect(turn.cost).toBe(0);
  const [first, second] = server.received;
  expect(first.path).toBe("/backend-api/codex/responses");
  expect(first.headers).toMatchObject({
    authorization: "Bearer plan-token",
    "chatgpt-account-id": "account-1",
    originator: "orbit",
  });
  // The backend routes the prompt cache by session-id, so both requests of the turn share one.
  expect(first.headers["session-id"]).toBe(first.body.prompt_cache_key!);
  expect(second.headers["session-id"]).toBe(first.headers["session-id"]);
  await (await core.provider("openai")).checkModel(MODEL, 2000);
  await expect((await core.provider("openai")).checkModel("gpt-6.1-terra", 2000)).rejects.toThrow("isn't one of");
});

test("a new token from the host reaches the next request", async () => {
  const server = startMockOpenAI();
  servers.push(server);
  server.tokens.add("token-1");
  let token = "token-0";
  const core = new Core({
    home: folder("openai-refresh"),
    credential: async () => ({ type: "oauth", token, account: "a", baseUrl: `${server.url.origin}/backend-api/codex` }),
  });
  const run = agent(core, project());
  const refused = await run.runTurn("say hello", signal()).catch((error) => error);
  expect(refused.kind).toBe("auth");
  token = "token-1";
  expect((await run.runTurn("say hello", signal())).stop).toBe("end_turn");
});

test("a session resumed on OpenAI sends its saved reasoning back unchanged", async () => {
  const { core, bodies } = host();
  const cwd = project();
  const first = agent(core, cwd);
  await first.runTurn("read the package", signal());
  const loaded = Session.load(core, first.session.file)!;
  expect(loaded.provider).toBe("openai");
  // The mock refuses changed reasoning, so a reply means the file kept every item as it came.
  const turn = await agent(core, cwd, loaded).runTurn("say hello", signal());
  expect(turn.stop).toBe("end_turn");
  expect(kinds(bodies().at(-1)!)).toEqual([
    "user",
    "reasoning",
    "message",
    "function_call",
    "function_call_output",
    "reasoning",
    "message",
    "user",
  ]);
});

test("a session stays on its provider, and models resolve to theirs", async () => {
  const { core } = host();
  const cwd = project();
  const run = agent(core, cwd);
  expect(run.session.started).toBe(false);
  await run.runTurn("say hello", signal());
  expect(run.session.started).toBe(true);
  const loaded = Session.load(core, run.session.file)!;
  // A Claude model chosen for this session gives way to the last model the session ran on.
  expect(loaded.modelFor("claude-opus-5-5")).toBe(MODEL);
  expect(loaded.modelFor("gpt-6-luna")).toBe("gpt-6-luna");
  expect(Session.create(core, cwd, "openai").modelFor("opus")).toBe("gpt-6.2-sol");
  expect(Session.create(core, cwd, "anthropic").modelFor(MODEL)).toBe("claude-opus-5-5");
  expect(resolveModel("sol")).toBe("gpt-6.2-sol");
  expect(resolveModel("gpt-6.1-terra")).toBe("gpt-6.1-terra");
  expect(resolveModel("terra 6.1")).toBe("gpt-6.1-terra");
  expect(resolveModel("luna")).toBe("gpt-6-luna");
  expect(resolveModel("opus-5")).toBe("claude-opus-5");
  expect(providerOf("gpt-6-luna")).toBe("openai");
  expect(providerOf("gpt-7-unlisted")).toBe("openai");
  expect(providerOf("claude-haiku-5-5")).toBe("anthropic");
});

test("a subagent runs on its parent's provider, and takes only its models", async () => {
  const { core, bodies } = host();
  const run = agent(core, project());
  const subagent = (await import("../src/core/tools/misc")).subagent;
  const context = { session: run.session, subagent: async () => ({ content: "ran" }) } as never;
  expect((await subagent.run({ task: "t", description: "d", model: "haiku" }, context)).content).toContain(
    "Unknown model",
  );
  expect((await subagent.run({ task: "t", description: "d", model: "luna" }, context)).content).toBe("ran");
  expect(bodies()).toEqual([]);
});
