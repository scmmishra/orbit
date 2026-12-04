import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cost } from "../src/core/providers/models";
import { Session, type TurnRecord } from "../src/core/sessions/session";
import { usageReport } from "../src/ui/usage";
import { startMockApi, usage } from "./mock-api";
import { testCore } from "./core";

let server: ReturnType<typeof startMockApi>;
beforeAll(() => {
  server = startMockApi();
});
afterAll(() => server.stop(true));

async function ask(prompt: string) {
  const home = mkdtempSync(join(tmpdir(), "orbit-spend-"));
  const run = async (...args: string[]) => {
    const proc = Bun.spawn(["bun", join(import.meta.dir, "../src/main.ts"), "ask", "--json", ...args], {
      cwd: realpathSync(mkdtempSync(join(tmpdir(), "orbit-spend-cwd-"))),
      env: {
        ...process.env,
        ORBIT_HOME: home,
        ANTHROPIC_BASE_URL: server.url.origin,
        ANTHROPIC_API_KEY: "sk-ant-test",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = await new Response(proc.stdout).text();
    await proc.exited;
    return JSON.parse(stdout);
  };
  const records = (id: string) => {
    const sessions = join(home, "sessions");
    const folder = readdirSync(sessions).find((name) => !name.startsWith("index"))!;
    const lines = readFileSync(join(sessions, folder, `${id}.jsonl`), "utf8")
      .trim()
      .split("\n");
    return lines.map((line) => JSON.parse(line));
  };
  const found = async (id: string) => {
    const code = `const { listSessions } = await import(${JSON.stringify(join(import.meta.dir, "../src/core/sessions/lookup.ts"))});
const { Core } = await import(${JSON.stringify(join(import.meta.dir, "../src/core/host.ts"))});
console.log(listSessions(new Core({ home: process.env.ORBIT_HOME, credential: () => Promise.reject(new Error("no model calls")) })).map((meta) => meta.id).join(" "), ${JSON.stringify(id)}.length);
process.exit(0);`;
    const proc = Bun.spawn(["bun", "-e", code], { env: { ...process.env, ORBIT_HOME: home }, stdout: "pipe" });
    return new Response(proc.stdout).text();
  };
  return { result: await run(prompt), records, found };
}

const oneRequest = (output: number) => ({
  input: usage.input_tokens,
  output,
  cacheRead: usage.cache_read_input_tokens,
  cacheWrite: usage.cache_creation_input_tokens,
  webSearches: 0,
});

test("a compaction during a turn is counted and priced", async () => {
  usage.cache_read_input_tokens = 800_000;
  try {
    const { result, records } = await ask("read it");
    const compaction = records(result.session_id).find((record) => record.t === "compacted");
    expect(compaction.summary).toStartWith("<summary>");
    expect(compaction.cost).toBeGreaterThan(0);
    // Two requests in the turn, and the summary between them.
    const model = "claude-opus-5-5";
    expect(result.usage.output).toBe(40 + 60 + 700);
    expect(result.usage.cacheRead).toBe(3 * 800_000);
    const expected = cost(model, oneRequest(40))! + cost(model, oneRequest(60))! + cost(model, oneRequest(700))!;
    expect(result.cost_usd).toBeCloseTo(expected, 10);
  } finally {
    usage.cache_read_input_tokens = 2000;
  }
}, 15_000);

test("a turn that fails keeps a record of what it already spent, and the session stays findable", async () => {
  const { result, records, found } = await ask("fail midway");
  expect(result.error).toBeDefined();
  const turn = records(result.session_id).find((record) => record.t === "turn")?.turn;
  expect(turn?.stop).toBe("error");
  expect(turn?.prompt).toBe("fail midway");
  expect(turn?.cost).toBeGreaterThan(0);
  expect(await found(result.session_id)).toContain(result.session_id);
}, 15_000);

const turn = (cost: number): TurnRecord =>
  ({
    prompt: "hi",
    startedAt: 0,
    ms: 1,
    firstTokenMs: 1,
    tools: 0,
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, webSearches: 0 },
    cost,
    model: "claude-opus-5-5",
    stop: "end_turn",
  }) as TurnRecord;

test("/usage shows what was spent after a rewind to the first prompt", () => {
  const text = usageReport([], [], [turn(1.5)]).join("\n");
  expect(Bun.stripANSI(text)).toContain("$1.50");
});

test("spending outside a turn counts toward the session and /usage", () => {
  const session = Session.create(testCore, realpathSync(mkdtempSync(join(tmpdir(), "orbit-spend-"))), "anthropic");
  session.append({ t: "spend", usage: turn(0).usage, cost: 0.75, model: "claude-opus-5-5", at: 1 });
  expect(session.spent).toBe(0.75);
  const text = usageReport(session.turns, session.compactions, session.rewound, session.spends).join("\n");
  expect(Bun.stripANSI(text)).toContain("$0.75");
});

test("token prices add up, and each web search costs a cent", () => {
  const counts = { input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0, webSearches: 1 };
  expect(cost("claude-opus-5-5", counts)).toBeCloseTo(24.01);
});

test("the session's total counts turns, rewound turns and compactions", () => {
  const session = Session.create(testCore, realpathSync(mkdtempSync(join(tmpdir(), "orbit-spent-"))), "anthropic");
  expect(session.spent).toBe(0);
  session.turns.push({ cost: 0.25 } as TurnRecord, { cost: null } as TurnRecord);
  session.rewound.push({ cost: 0.5 } as TurnRecord);
  session.compactions.push({ cost: 0.125 } as never);
  expect(session.spent).toBe(0.875);
});
