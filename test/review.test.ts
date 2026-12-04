import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewAction, reviewContext } from "../src/core/permissions/reviewer";
import type { Message } from "../src/core/providers/types";
import { testCore } from "./core";
import { resetReviewers, reviewers, startMockApi } from "./mock-api";

let server: ReturnType<typeof startMockApi>;
const saved = { ...process.env };

beforeAll(() => {
  server = startMockApi();
  process.env.ANTHROPIC_BASE_URL = server.url.origin;
  process.env.ANTHROPIC_API_KEY = "sk-ant-test";
});
afterAll(() => {
  server.stop(true);
  for (const name of ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY"]) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});
beforeEach(resetReviewers);
afterEach(resetReviewers);

const review = (signal = new AbortController().signal) =>
  reviewAction(testCore, "anthropic", "shell", { command: "deploy" }, "ship it", signal);

test("Haiku reviews at low effort", async () => {
  expect(await review()).toEqual({ approved: true, reviewer: "haiku" });
  expect(reviewers.claudeCalls).toEqual([{ model: "claude-haiku-5-5", effort: "low" }]);
});

test("a flag keeps the reviewer's reason", async () => {
  reviewers.decision = "caution";
  expect(await review()).toEqual({
    approved: false,
    reviewer: "haiku",
    reason: "the reviewer's reason",
  });
});

test("when Haiku breaks, the action is held, says why, and Haiku isn't asked twice", async () => {
  reviewers.failing.add("claude-haiku-5-5");
  const result = await review();
  expect(result.approved).toBe(false);
  expect(result.reason).toContain("the review could not finish");
  expect(result.reason).toContain("reviewer is down");
  expect(reviewers.claudeCalls).toHaveLength(1);
});

test("an interrupt stops the review and holds the action", async () => {
  const controller = new AbortController();
  controller.abort();
  const result = await review(controller.signal);
  expect(result.approved).toBe(false);
  expect(reviewers.claudeCalls).toEqual([]);
});

test("orbit ask sends a risky action to Haiku", async () => {
  const proc = Bun.spawn(["bun", join(import.meta.dir, "../src/main.ts"), "ask", "please push"], {
    cwd: mkdtempSync(join(tmpdir(), "orbit-review-")),
    env: { ...process.env, SHELL: "/bin/sh", ORBIT_HOME: mkdtempSync(join(tmpdir(), "orbit-review-home-")) },
    stdout: "pipe",
    stderr: "pipe",
  });
  await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  await proc.exited;
  expect(reviewers.claudeCalls.map((call) => call.model)).toEqual(["claude-haiku-5-5"]);
}, 20_000);

const conversation: Message[] = [
  {
    role: "user",
    content: [
      { type: "text", text: "<context>\nfolder: /x\n</context>" },
      { type: "text", text: "Do labels show overstated findings?" },
    ],
  },
  {
    role: "assistant",
    content: [
      { type: "text", text: "Let me look." },
      { type: "tool_call", id: "t1", name: "shell", input: { command: "clueless label --help" } },
    ],
  },
  { role: "user", content: [{ type: "tool_result", callId: "t1", content: "usage: clueless label <run>" }] },
  { role: "assistant", content: [{ type: "tool_call", id: "t2", name: "read_file", input: { path: "a.ts" } }] },
  {
    role: "user",
    content: [{ type: "tool_result", callId: "t2", content: [{ type: "text", text: "x".repeat(700) }] }],
  },
  { role: "user", content: "Is the rebuttal agent worth it?" },
  {
    role: "assistant",
    content: [{ type: "tool_call", id: "t3", name: "shell", input: { command: "sqlite3 db 'select 1'" } }],
  },
];

test("the review context holds the user's earlier messages and the finished tool calls", () => {
  const context = reviewContext(conversation, "Is the rebuttal agent worth it?");
  expect(context.earlierRequests).toEqual(["Do labels show overstated findings?"]);
  expect(context.recentCalls).toEqual([
    { tool: "shell", input: '{"command":"clueless label --help"}', result: "usage: clueless label <run>" },
    { tool: "read_file", input: '{"path":"a.ts"}', result: `${"x".repeat(600)}…` },
  ]);
});

test("the review context keeps only the latest calls and requests", () => {
  const many = Array.from({ length: 20 }, (_, index): Message[] => [
    { role: "user", content: `request ${index}` },
    {
      role: "assistant",
      content: [{ type: "tool_call", id: `t${index}`, name: "shell", input: { command: `ls ${index}` } }],
    },
    { role: "user", content: [{ type: "tool_result", callId: `t${index}`, content: "ok" }] },
  ]).flat();
  const context = reviewContext(many, "request 19");
  expect(context.earlierRequests).toEqual(["request 16", "request 17", "request 18"]);
  expect(context.recentCalls.map((call) => call.input)).toEqual(
    Array.from({ length: 12 }, (_, index) => `{"command":"ls ${index + 8}"}`),
  );
});

test("the reviewer sees the earlier requests and the tool output", async () => {
  const context = reviewContext(conversation, "Is the rebuttal agent worth it?");
  await reviewAction(
    testCore,
    "anthropic",
    "shell",
    { command: "deploy" },
    "ship it",
    new AbortController().signal,
    context,
  );
  const [state] = reviewers.states;
  expect(state.earlier_user_requests).toEqual(["Do labels show overstated findings?"]);
  expect(state.recent_tool_calls).toEqual(context.recentCalls);
});
