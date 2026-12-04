import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// Imported by the package's name, as another program would.
import { Agent, Core, listSessions, McpManager, Permissions, resolveSession, Session } from "clue/core";
import type { AnthropicProvider } from "../src/core/providers/anthropic/provider";
import { modelRequest } from "./core";
import { startMockApi } from "./mock-api";

// Two hosts in one process, each with its own home, client and API server. Comet will run
// several agents like this, so nothing one host does may reach the other.

const servers: ReturnType<typeof startMockApi>[] = [];
afterAll(() => servers.forEach((server) => server.stop(true)));

function host() {
  const server = startMockApi();
  servers.push(server);
  const origin = server.url.origin;
  const home = realpathSync(mkdtempSync(join(tmpdir(), "clue-host-")));
  const sent: string[] = [];
  let clients = 0;
  const core = new Core({
    home,
    client: async () => {
      clients += 1;
      const { default: Anthropic } = await import("@anthropic-ai/sdk");
      return new Anthropic({
        baseURL: origin,
        apiKey: "test-key",
        maxRetries: 0,
        fetch: (url, init) => {
          sent.push(String(url));
          return fetch(url, init);
        },
      });
    },
  });
  return { core, home, origin, sent, clients: () => clients };
}

function agent(core: Core, cwd: string) {
  const session = Session.create(core, cwd);
  return new Agent({
    core,
    cwd,
    session,
    settings: { model: "claude-opus-5-5", effort: "medium" },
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
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "clue-project-")));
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

  // Each host's requests went through its own client to its own server.
  expect(a.clients()).toBeGreaterThan(0);
  expect(b.clients()).toBeGreaterThan(0);
  expect(a.sent.length).toBeGreaterThan(0);
  expect(b.sent.length).toBeGreaterThan(0);
  expect(a.sent.every((url) => url.startsWith(a.origin))).toBe(true);
  expect(b.sent.every((url) => url.startsWith(b.origin))).toBe(true);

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
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "clue-project-")));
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
