import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// Imported by the package's name, as another program would.
import {
  Agent,
  Core,
  listSessions,
  McpManager,
  ModelError,
  Permissions,
  providerOf,
  resolveSession,
  Session,
} from "orbit/core";
import type { AnthropicProvider } from "../src/core/providers/anthropic/provider";
import { modelRequest } from "./core";
import { startMockApi } from "./mock-api";
import { startMockGoogle } from "./mock-google";
import { startMockOpenAI } from "./mock-openai";

// Two hosts in one process, each with its own home, credential and API server. Comet will run
// several agents like this, so nothing one host does may reach the other.

const servers: ReturnType<typeof startMockApi>[] = [];
afterAll(() => servers.forEach((server) => server.stop(true)));

function host() {
  const server = startMockApi();
  servers.push(server);
  const home = realpathSync(mkdtempSync(join(tmpdir(), "orbit-host-")));
  // The providers the core asked a credential for, in order.
  const asked: string[] = [];
  const core = new Core({
    home,
    credential: async (provider) => {
      asked.push(provider);
      return { type: "api_key", key: "sk-ant-test", baseUrl: server.url.origin };
    },
  });
  return { core, home, asked, received: server.received };
}

function agent(core: Core, cwd: string, model = "claude-opus-5-5") {
  const session = Session.create(core, cwd, providerOf(model));
  return new Agent({
    core,
    cwd,
    session,
    settings: { model, effort: "medium" },
    permissions: new Permissions("full-access", {}, cwd),
    mcp: new McpManager(core, cwd),
    skills: () => [],
    events: {
      thinking() {},
      text() {},
      textDone() {},
      toolStart() {},
      toolUpdate() {},
      toolEnd() {},
      review() {},
      confirm: async () => "no",
      question: async () => null,
      notice() {},
    },
    interactive: false,
  });
}

function filesIn(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

test("two hosts in one project keep their own client, sessions and files", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "orbit-project-")));
  writeFileSync(join(cwd, "package.json"), '{ "name": "shared" }\n');
  const a = host();
  const b = host();
  const agentA = agent(a.core, cwd);
  const agentB = agent(b.core, cwd);

  const [turnA, turnB] = await Promise.all([
    agentA.runTurn("read the package", new AbortController().signal),
    agentB.runTurn("read the package", new AbortController().signal),
  ]);
  expect(turnA.stop).toBe("end_turn");
  expect(turnB.stop).toBe("end_turn");

  // Each host's requests used its own credential and reached its own server. The turn reads the
  // file and then answers, in two requests.
  expect(a.asked.length).toBeGreaterThan(0);
  expect(new Set([...a.asked, ...b.asked])).toEqual(new Set(["anthropic"]));
  expect(a.received).toEqual(["/v1/messages", "/v1/messages"]);
  expect(b.received).toEqual(["/v1/messages", "/v1/messages"]);

  // Each session is saved under its own host's home, and listed only there.
  const idA = agentA.session.id;
  const idB = agentB.session.id;
  expect(agentA.session.file.startsWith(`${a.home}/`)).toBe(true);
  expect(agentB.session.file.startsWith(`${b.home}/`)).toBe(true);
  expect(listSessions(a.core).map((meta) => meta.id)).toEqual([idA]);
  expect(listSessions(b.core).map((meta) => meta.id)).toEqual([idB]);
  expect(resolveSession(a.core, idB, cwd)).toEqual([]);
  expect(resolveSession(b.core, idA, cwd)).toEqual([]);

  // No file in one home names the other host's session.
  for (const file of filesIn(a.home)) expect(readFileSync(file, "latin1")).not.toContain(idB);
  for (const file of filesIn(b.home)) expect(readFileSync(file, "latin1")).not.toContain(idA);
});

test("a host stops only its own background commands", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "orbit-project-")));
  const a = host();
  const b = host();
  const running = await a.core.processes.start("sleep 31.5", cwd);
  expect(running.exitCode).toBeNull();
  // Both hosts number commands from 1, so the same id would find it if they shared a list.
  expect(b.core.processes.get(running.id)).toBeUndefined();
  await b.core.processes.stopAll();
  await Bun.sleep(100);
  expect(running.exitCode).toBeNull();
  await a.core.processes.stopAll();
  await running.exited;
  expect(running.exitCode).not.toBeNull();
  // Only host A ran a command, so host B's home stays empty.
  expect(filesIn(b.home)).toEqual([]);
});

test("a feature one host's API rejects stays on for the other host", async () => {
  // The feature list is the Anthropic provider's own, so the test reads it there.
  const a = (await host().core.provider("anthropic")) as AnthropicProvider;
  const b = (await host().core.provider("anthropic")) as AnthropicProvider;
  expect(a.dropRejectedFeature(new Error("fallbacks: not supported"))).toBe(true);
  const options = modelRequest({ model: "claude-opus-5-5", effort: "medium", messages: [] });
  expect((a.buildRequest(options) as { fallbacks?: string }).fallbacks).toBeUndefined();
  expect((b.buildRequest(options) as { fallbacks?: string }).fallbacks).toBe("default");
});

test("a host's missing credential stops only its own turns, with the host's own error", async () => {
  class NoKey extends Error {}
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "orbit-project-")));
  const missing = new Core({
    home: realpathSync(mkdtempSync(join(tmpdir(), "orbit-host-"))),
    credential: () => Promise.reject(new NoKey("no key here")),
  });
  const b = host();
  const error = await agent(missing, cwd)
    .runTurn("read the package", new AbortController().signal)
    .catch((caught) => caught);
  expect(error).toBeInstanceOf(NoKey);
  expect(error).not.toBeInstanceOf(ModelError);
  expect((await agent(b.core, cwd).runTurn("hi", new AbortController().signal)).stop).toBe("end_turn");
});

test("a new credential from the host reaches the next request", async () => {
  const two = [startMockApi(), startMockApi()];
  servers.push(...two);

  let current = 0;
  const core = new Core({
    home: realpathSync(mkdtempSync(join(tmpdir(), "orbit-host-"))),
    credential: async () => ({ type: "api_key", key: `sk-ant-test-${current}`, baseUrl: two[current]!.url.origin }),
  });
  const provider = await core.provider("anthropic");
  await provider.checkModel("claude-opus-5-5", 5000);
  current = 1;
  await provider.checkModel("claude-opus-5-5", 5000);
  expect(two.map((server) => server.received.length)).toEqual([1, 1]);
});

// A host on one provider's mock server, which asks only for that provider's credential.
function hostOn(baseUrl: string) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "orbit-host-")));
  const asked: string[] = [];
  const core = new Core({
    home,
    credential: async (provider) => {
      asked.push(provider);
      return { type: "api_key", key: "test-key", baseUrl };
    },
  });
  return { core, home, asked };
}

test("three hosts on three providers in one process share nothing", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "orbit-project-")));
  writeFileSync(join(cwd, "package.json"), '{ "name": "shared" }\n');
  const a = host();
  const openai = startMockOpenAI();
  const google = startMockGoogle();
  const b = hostOn(`${openai.url.origin}/v1`);
  const c = hostOn(`${google.url.origin}/v1beta`);
  try {
    const agents = [agent(a.core, cwd), agent(b.core, cwd, "gpt-6.2-sol"), agent(c.core, cwd, "gemini-4-neon")];
    const turns = await Promise.all(
      agents.map((each) => each.runTurn("read the package", new AbortController().signal)),
    );
    expect(turns.map((turn) => turn.stop)).toEqual(["end_turn", "end_turn", "end_turn"]);
    // Each host asked only for its own provider's credential, and reached only its own server.
    expect(new Set(a.asked)).toEqual(new Set(["anthropic"]));
    expect(new Set(b.asked)).toEqual(new Set(["openai"]));
    expect(new Set(c.asked)).toEqual(new Set(["google"]));
    expect(a.received).toEqual(["/v1/messages", "/v1/messages"]);
    expect(openai.received.map((entry) => entry.path)).toEqual(["/v1/responses", "/v1/responses"]);
    expect(google.received.map((entry) => entry.path)).toEqual(["/v1beta/interactions", "/v1beta/interactions"]);
    const homes = [a, b, c].map((each) => each.home);
    const ids = agents.map((each) => each.session.id);
    [a, b, c].forEach((each, index) => expect(listSessions(each.core).map((meta) => meta.id)).toEqual([ids[index]]));
    homes.forEach((home, index) => {
      const others = ids.filter((_, other) => other !== index);
      for (const file of filesIn(home)) for (const id of others) expect(readFileSync(file, "latin1")).not.toContain(id);
    });
  } finally {
    openai.stop(true);
    google.stop(true);
  }
});
