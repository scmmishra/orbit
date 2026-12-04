import { prefetchGitStatus } from "../core/agent/context";
import { Agent, type AgentEvents } from "../core/agent/loop";
import { modelLabel } from "../core/agent/models";
import { getClient } from "../core/providers/anthropic";
import type { ClueSettings } from "../config";
import type { Core } from "../core/host";
import { McpManager } from "../core/mcp/manager";
import { Permissions } from "../core/permissions/permissions";
import type { Session, Usage } from "../core/sessions/session";
import { stopAllProcesses } from "../core/tools/shell";
import { discoverSkills } from "../core/skills";
import { describeError } from "../errors";

// One request without the interactive shell. The answer goes to stdout;
// progress and diagnostics go to stderr. Exits nonzero when the request fails.
export async function runAsk(core: Core, prompt: string, settings: ClueSettings, session: Session, json: boolean) {
  // Overlap the two slow startup steps: git status, and loading the SDK and credentials.
  if (session.isEmpty) prefetchGitStatus(session.cwd);
  void getClient().catch(() => {});
  const mcp = new McpManager(core, session.cwd);
  mcp.startAll();
  const progress = (text: string) => {
    if (process.stderr.isTTY || process.env.CLUE_PROGRESS) process.stderr.write(`${text}\n`);
  };
  let answer = "";
  let current = "";
  const events: AgentEvents = {
    thinking: () => {},
    text: (delta) => (current += delta),
    textDone: () => {
      answer = current;
    },
    toolStart: () => {
      current = "";
    },
    toolUpdate: () => {},
    toolEnd: (record) => {
      const agent = record.subagent;
      const note = agent
        ? `${modelLabel(agent.model)} · ${agent.calls} tool ${agent.calls === 1 ? "call" : "calls"}`
        : record.note;
      progress(`${record.isError ? "✗" : "✓"} ${record.label}${note ? `  ${note}` : ""}`);
    },
    review: () => {},
    confirm: async () => "no",
    question: async () => null,
    notice: (text) => progress(text),
  };
  const agent = new Agent({
    core,
    cwd: session.cwd,
    session,
    settings: { model: settings.model, effort: settings.effort },
    permissions: new Permissions(settings.permission_mode, settings.permission, session.cwd),
    mcp,
    skills: () => discoverSkills(core, session.cwd),
    events,
    interactive: false,
  });
  const controller = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => controller.abort());
  let code = 0;
  const before = { compactions: session.compactions.length, spends: session.spends.length };
  try {
    const turn = await agent.runTurn(prompt, controller.signal);
    const final = (answer || current).trim();
    if (json) {
      // A compaction during the run is paid for outside the turn, so it's added here.
      const usage = { ...turn.usage };
      let cost = turn.cost;
      for (const record of [...session.compactions.slice(before.compactions), ...session.spends.slice(before.spends)]) {
        for (const key of Object.keys(usage) as (keyof Usage)[]) usage[key] += record.usage[key];
        cost = cost === null || record.cost === null ? null : cost + record.cost;
      }
      process.stdout.write(
        `${JSON.stringify({ final_output: final, session_id: session.id, stop_reason: turn.stop, tools: turn.tools, duration_ms: turn.ms, first_token_ms: turn.firstTokenMs, usage, cost_usd: cost, cost_is_minimum: turn.costIsMinimum === true })}\n`,
      );
    } else process.stdout.write(`${final}\n`);
    if (turn.stop === "interrupted" || turn.stop === "refusal") code = 1;
  } catch (error) {
    const message = describeError(error);
    if (json) process.stdout.write(`${JSON.stringify({ error: message, session_id: session.id })}\n`);
    else process.stderr.write(`clue: ${message}\n`);
    code = 1;
  }
  await stopAllProcesses();
  await mcp.closeAll();
  process.exit(code);
}
