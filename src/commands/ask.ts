import {
  Agent,
  discoverSkills,
  McpManager,
  modelLabel,
  Permissions,
  type AgentEvents,
  type Core,
  type Session,
  type Usage,
} from "../core";
import type { OrbitSettings } from "../config";
import { describeError } from "../errors";

// One request without the interactive shell. The answer goes to stdout;
// progress and diagnostics go to stderr. Exits nonzero when the request fails.
export async function runAsk(core: Core, prompt: string, settings: OrbitSettings, session: Session, json: boolean) {
  // Load the provider, its client and the credential while the rest starts.
  void core
    .provider(session.provider)
    .then((provider) => provider.connect())
    .catch(() => {});
  const mcp = new McpManager(core, session.cwd);
  mcp.startAll();
  const progress = (text: string) => {
    if (process.stderr.isTTY || process.env.ORBIT_PROGRESS) process.stderr.write(`${text}\n`);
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
  // Overlaps git status with loading the SDK and credentials.
  agent.prefetchGitStatus();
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
    const message = describeError(error, session.provider);
    if (json) process.stdout.write(`${JSON.stringify({ error: message, session_id: session.id })}\n`);
    else process.stderr.write(`orbit: ${message}\n`);
    code = 1;
  }
  await core.processes.stopAll();
  await mcp.closeAll();
  process.exit(code);
}
