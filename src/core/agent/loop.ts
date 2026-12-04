import type { Effort, Settings } from "../settings";
import type { Core } from "../host";
import type { McpManager } from "../mcp/manager";
import { approvalQuestion, Permissions } from "../permissions/permissions";
import { reviewAction, reviewContext } from "../permissions/reviewer";
import {
  Session,
  summaryText,
  type RewindPoint,
  type SubagentInfo,
  type ToolRecord,
  type TurnRecord,
} from "../sessions/session";
import { findTool, toolDefinitions } from "../tools";
import type { Skill } from "../skills";
import { clip, type Question, type SubagentChoice, type ToolContext, type ToolOutput } from "../tools/types";
import { keptCount, withSummaryRequest } from "./compaction";
import { buildContext, prefetchGitStatus, type PrefetchedStatus } from "./context";
import { msSince, now } from "../clock";
import { advisorOf, apiModel, compactAt, emptyUsage, modelLabel } from "../providers/models";
import type { Conversation, ModelRequest } from "../providers/provider";
import { PROVIDERS } from "../providers/registry";
import {
  ModelError,
  type ImageBlock,
  type Reply,
  type Spend,
  type ToolCallBlock,
  type ToolResultBlock,
  type Usage,
} from "../providers/types";
import { COMPACT_PROMPT, systemPrompt } from "./prompt";
import { UndoStack, type UndoResult } from "./undo";

// A call that ran, before it is recorded.
type Executed = { output: ToolOutput; label: string; kind: string; review?: string; startedAt: number; ms: number };

// Read-only calls started while the reply streams, by call id. They start only until the first
// call that can't start early, so a read after a write still waits for the write. `saved` holds the
// read stamps and instructions from before the first one started, to restore if they are dropped.
type EarlyRuns = {
  runs: Map<string, Promise<Executed>>;
  controller: AbortController;
  open: boolean;
  saved: { stamps: Map<string, number>; seen: Set<string> } | null;
};

export type ConfirmAnswer = "once" | "always" | "no";

// What the loop tells its host. orbit's terminal UI and `orbit ask` each implement it.
export type AgentEvents = {
  thinking(note: string | null): void;
  text(delta: string): void;
  textDone(): void;
  toolStart(id: string, label: string, kind: string): void;
  // `subagent` is a subagent's progress. It replaces what the row had.
  toolUpdate(id: string, label: string, note?: string, subagent?: SubagentInfo): void;
  toolEnd(record: ToolRecord): void;
  review(id: string, state: "reviewing" | "approved" | "held", detail?: string): void;
  // `note` says why orbit asks when it isn't the usual approval, such as a reviewer's flag.
  confirm(label: string, subject: string, pattern: string, note?: string): Promise<ConfirmAnswer>;
  question(question: Question): Promise<string | null>;
  notice(text: string, tone?: "info" | "warn" | "error"): void;
  // A request failed or was interrupted after it started tool calls, so those calls will
  // never run or end. The interface closes whatever is still open.
  toolsStopped?(): void;
  // A message the user typed to steer the running turn, taken once. The loop sends it with
  // the next tool results, so Claude reads it before its next step.
  steer?(): Steer | null;
};

export type Steer = { text: string; images: ImageBlock[] };

export type AgentOptions = {
  core: Core;
  cwd: string;
  session: Session;
  settings: Pick<Settings, "model" | "effort">;
  permissions: Permissions;
  mcp: McpManager;
  skills: () => Skill[];
  events: AgentEvents;
  interactive: boolean;
  subagent?: boolean;
};

// A turn's spend so far. Requests are priced as they arrive, because the model and the rate card can differ between them.
// `minimum` means a request ended early, so the API never reported all of what it billed.
type Tally = { usage: Usage; cost: number | null; minimum: boolean };

function tallyUp(tally: Tally, usage: Usage, price: number | null) {
  for (const key of Object.keys(usage) as (keyof Usage)[]) tally.usage[key] += usage[key];
  tally.cost = tally.cost === null || price === null ? null : tally.cost + price;
}

const MAX_JSON_RETRIES = 2;
const ERROR_NOTE_CHARS = 60;

export class Agent {
  readStamps = new Map<string, number>();
  // Calls that started while the current reply streamed.
  private early: EarlyRuns | null = null;
  seenInstructions = new Set<string>();
  undo = new UndoStack(this.readStamps);
  private lastContext = 0;
  // What the current request's stream has reported. Billed even if the request never finishes.
  private streamed: Spend | null = null;
  // What the provider keeps for this conversation between requests. Subagents have short
  // sessions and go without.
  private conversation: Conversation | undefined;
  private gitStatus: PrefetchedStatus | null = null;

  constructor(private options: AgentOptions) {
    this.undo.startAt(options.session.transcript.length);
  }

  get session() {
    return this.options.session;
  }

  // Starts the git status the first turn sends, so it is ready when the user sends a prompt.
  // Does nothing when the session already sent its context.
  prefetchGitStatus() {
    if (this.options.session.needsContext) this.gitStatus = prefetchGitStatus(this.options.cwd);
  }

  // Replaces the older messages with a summary Claude writes, and keeps the latest ones as they
  // were. Returns the summary's size in tokens and how many messages stayed, or why there is none.
  async compact(signal: AbortSignal): Promise<{ summaryTokens: number; kept: number } | { problem: string }> {
    const { session, settings } = this.options;
    session.closeUnfinishedTools();
    const model = settings.model;
    const messages = session.messages;
    const provider = await this.options.core.provider(session.provider);
    // The request is a turn's with the prompt at its end, so it reads the cache the turns before it wrote.
    const request = this.modelRequest(model, settings.effort, withSummaryRequest(messages, COMPACT_PROMPT));
    let reply: Reply | null = null;
    for await (const event of provider.stream(request, signal)) if (event.type === "done") reply = event.reply;
    const { usage, cost, message, stop } = reply!;
    const text = message.content
      .flatMap((block) => (block.type === "text" ? [block.text] : []))
      .join("\n")
      .trim();
    if (stop !== "end_turn" || !text) {
      // A summary orbit can't use is still billed.
      session.append({ t: "spend", usage, cost, model, at: Date.now() });
      if (stop === "end_turn") return { problem: "The summary came back empty." };
      return { problem: `The summary didn't finish (${stop}).` };
    }
    const kept = keptCount(messages);
    session.append({ t: "compacted", summary: summaryText(text), kept, usage, cost, model, at: Date.now() });
    // The summary doesn't hold file contents or instructions, so Claude has to read them again.
    this.readStamps.clear();
    this.seenInstructions.clear();
    this.lastContext = 0;
    return { summaryTokens: Math.round(text.length / 4), kept };
  }

  // Goes back to before a prompt. Returns the file result, or null when files stay as they are.
  // If files changed since, it returns that result and leaves the conversation alone.
  rewind(point: RewindPoint, { keepFiles = false, force = false } = {}) {
    let files: UndoResult | null = null;
    if (keepFiles || !this.undo.covers(point.transcript)) this.undo.forgetFrom(point.transcript);
    else {
      files = this.undo.rewindTo(point.transcript, force);
      if (files.kind === "changed") return files;
    }
    this.options.session.append({ t: "rewind", transcript: point.transcript, turns: point.turns });
    // Claude no longer has what it read in the dropped turns.
    this.readStamps.clear();
    this.seenInstructions.clear();
    this.lastContext = 0;
    return files;
  }

  // Caches a resumed conversation while the user types, so the first prompt reads it. The request
  // is billed, so it goes in the session as a spend. Null when there was nothing to cache.
  async warmCache(signal: AbortSignal) {
    const { session, settings } = this.options;
    // Read before the request, so a model change during the warm-up can't misprice it.
    const model = settings.model;
    const provider = await this.options.core.provider(session.provider);
    if (!provider.warmCache) return null;
    const spent = await provider.warmCache(this.modelRequest(model, settings.effort, session.messages), signal);
    if (!spent) return null;
    session.append({ t: "spend", ...spent, model, at: Date.now() });
    return spent;
  }

  // A request for this agent's conversation. Every request of a session sends the same system
  // prompt and tools, so a summary or a cache warm-up reads the cache the turns wrote.
  private modelRequest(model: string, effort: Effort, messages: ModelRequest["messages"]): ModelRequest {
    const { subagent, session } = this.options;
    const tools = toolDefinitions(session.provider, { subagent });
    return { model, effort, system: systemPrompt(session.provider), tools, messages, subagent };
  }

  // Compacts once the last request reached the point where this model compacts. During a turn it
  // waits for tool results, since a reply that paused for a server tool has to go on as it was.
  private async compactIfFull(signal: AbortSignal, midTurn: boolean) {
    const { session, events } = this.options;
    if (this.lastContext < compactAt(this.options.settings.model)) return;
    if (midTurn && session.messages.at(-1)?.role !== "user") return;
    let problem: string | null = null;
    try {
      const result = await this.compact(signal);
      if ("problem" in result) problem = result.problem;
    } catch (error) {
      // The turn stops and says so. The next one tries again.
      if (signal.aborted) return;
      problem = (error as Error).message;
    }
    if (problem) {
      // Trying again before the next request would only repeat the failure.
      this.lastContext = 0;
      return events.notice(`Compaction failed. ${problem}`, "warn");
    }
    events.notice("Compacted the conversation.", "info");
  }

  // Runs one user prompt to completion: model turns and tool calls until Claude stops.
  async runTurn(prompt: string, signal: AbortSignal, images: ImageBlock[] = []): Promise<TurnRecord> {
    const { session, events, settings } = this.options;
    const startedAt = Date.now();
    const clock = now();
    let firstTokenMs: number | null = null;
    const tally: Tally = { usage: emptyUsage(), cost: 0, minimum: false };
    let context: number | undefined;
    let toolCount = 0;
    let stop = "end_turn";
    let model = settings.model;

    session.closeUnfinishedTools();
    this.lastContext ||= session.lastContextSize ?? 0;
    await this.compactIfFull(signal, false);
    const promptAt = session.transcript.length;
    if (!this.options.subagent) this.undo.beginTurn(promptAt);
    if (session.needsContext) {
      const context = await buildContext(
        this.options.cwd,
        this.options.core.paths.agents,
        this.options.skills(),
        this.options.mcp.configuredNames(),
        this.seenInstructions,
        this.gitStatus,
      );
      this.gitStatus = null;
      session.appendMessage({
        role: "user",
        content: [{ type: "text", text: context }, { type: "text", text: prompt }, ...images],
      });
    } else {
      session.appendMessage({
        role: "user",
        content: images.length ? [{ type: "text", text: prompt }, ...images] : prompt,
      });
    }

    const finish = (ending: string) => {
      const turn: TurnRecord = {
        prompt,
        startedAt,
        ms: msSince(clock),
        firstTokenMs,
        tools: toolCount,
        usage: tally.usage,
        cost: tally.cost,
        model,
        stop: ending,
        context,
        transcript: promptAt,
        costIsMinimum: tally.minimum || undefined,
      };
      session.append({ t: "turn", turn });
      return turn;
    };

    let jsonRetries = 0;

    while (true) {
      if (signal.aborted) {
        stop = "interrupted";
        break;
      }
      if (toolCount) await this.compactIfFull(signal, true);
      model = settings.model;
      let reply: Reply;
      try {
        reply = await this.request(
          model,
          settings.effort,
          signal,
          () => {
            firstTokenMs ??= msSince(clock);
          },
          prompt,
          tally,
        );
        jsonRetries = 0;
      } catch (error) {
        events.toolsStopped?.();
        this.tallyStreamed(tally);
        const kind = error instanceof ModelError ? error.kind : null;
        if (signal.aborted || kind === "aborted") {
          stop = "interrupted";
          break;
        }
        if (kind === "broken_tool_input" && jsonRetries < MAX_JSON_RETRIES) {
          jsonRetries += 1;
          events.notice("A tool input arrived as broken JSON. Asking again.", "warn");
          continue;
        }
        // Earlier requests of this turn were paid for, and the session must stay findable.
        finish("error");
        throw error;
      }

      tallyUp(tally, reply.usage, reply.cost);
      context = this.lastContext = reply.context;
      session.appendMessage(reply.message);
      stop = reply.stop;

      if (stop === "pause_turn") {
        await this.dropEarly();
        continue;
      }
      if (stop === "refusal") {
        await this.dropEarly();
        events.notice(`${PROVIDERS[session.provider].name} declined this request.`, "warn");
        break;
      }
      const toolUses = reply.message.content.filter((block) => block.type === "tool_call");
      if (toolUses.length === 0) {
        await this.dropEarly();
        if (stop === "max_tokens") events.notice("The reply hit the output limit and was cut off.", "warn");
        break;
      }
      if (stop === "max_tokens") {
        // Calls that finished streaming are whole, but every call of a cut-off reply ends the same way.
        await this.dropEarly();
        // A tool input cut off mid-way must not run. It is still a call, so it ends like one.
        const content = "The tool input was cut off by the output limit. Retry with smaller steps.";
        for (const use of toolUses) {
          const tool = findTool(use.name);
          const record: ToolRecord = {
            id: use.id,
            name: use.name,
            input: use.input,
            label: tool ? safeLabel(tool, {}, false) : use.name,
            kind: tool ? tool.kind : "mcp",
            output: content,
            isError: true,
            startedAt: Date.now(),
            ms: 0,
            note: "cut off by the output limit",
          };
          session.append({ t: "tool", tool: record });
          events.toolEnd(record);
        }
        const results: ToolResultBlock[] = toolUses.map((use) => ({
          type: "tool_result",
          callId: use.id,
          content,
          isError: true,
        }));
        session.appendMessage({ role: "user", content: results });
        continue;
      }

      toolCount += toolUses.length;
      const results = await this.runTools(toolUses, prompt, signal, tally);
      // Text after the results is allowed, unless a server tool still waits for its result.
      const steer = signal.aborted || reply.resultsOnly ? null : (events.steer?.() ?? null);
      session.appendMessage({
        role: "user",
        content: steer ? [...results, { type: "text", text: steer.text }, ...steer.images] : results,
      });
      if (signal.aborted) {
        stop = "interrupted";
        break;
      }
    }

    return finish(stop);
  }

  // A request that ended early still bills what it processed: its prompt, and any output or
  // advisor call the stream reported. Output after the last report goes uncounted, so the cost
  // is a minimum.
  private tallyStreamed(tally: Tally) {
    const spent = this.streamed;
    this.streamed = null;
    if (!spent) return;
    tallyUp(tally, spent.usage, spent.cost);
    tally.minimum = true;
  }

  // Whether a call can start before its reply finishes: a read-only call with valid input that runs
  // without asking. A question to the user waits for the reply, like any call that needs the user.
  private canStartEarly(name: string, input: Record<string, unknown>) {
    const tool = findTool(name);
    if (!tool?.readOnly || name === "ask_user_question" || tool.validate(input)) return false;
    return this.options.permissions.decide(tool, input).action === "run";
  }

  // The calls that started while the last reply streamed, for runTools to use. They are Claude's now.
  private takeEarly() {
    const runs = this.early?.runs ?? new Map<string, Promise<Executed>>();
    this.early = null;
    return runs;
  }

  // Stops the calls that started early and forgets them, for a reply whose calls won't run: one that
  // failed, was cut off or made no calls. A dropped read can't have marked a file as read, or its
  // folder's instructions as sent, since Claude never sees its result.
  private async dropEarly() {
    const early = this.early;
    this.early = null;
    if (!early?.runs.size) return;
    early.controller.abort();
    await Promise.allSettled(early.runs.values());
    if (!early.saved) return;
    // The undo stack and the tools hold these, so they change in place.
    this.readStamps.clear();
    for (const [file, stamp] of early.saved.stamps) this.readStamps.set(file, stamp);
    this.seenInstructions.clear();
    for (const path of early.saved.seen) this.seenInstructions.add(path);
  }

  // One streamed model request. Forwards text, progress notes and tool activity as they arrive, and
  // starts read-only calls as soon as their input is complete.
  private async request(
    model: string,
    effort: Effort,
    signal: AbortSignal,
    onFirstToken: () => void,
    prompt: string,
    tally: Tally,
  ) {
    this.streamed = null;
    await this.dropEarly();
    const early: EarlyRuns = { runs: new Map(), controller: new AbortController(), open: true, saved: null };
    this.early = early;
    const runSignal = AbortSignal.any([signal, early.controller.signal]);
    try {
      return await this.streamReply(model, effort, signal, onFirstToken, (use) => {
        if (!early.open) return;
        if (!use || !this.canStartEarly(use.name, use.input as Record<string, unknown>)) {
          early.open = false;
          return;
        }
        early.saved ??= { stamps: new Map(this.readStamps), seen: new Set(this.seenInstructions) };
        const run = this.execute(use, prompt, runSignal, tally);
        // Awaited later by runTools or dropEarly. Until then, a failure must not count as unhandled.
        run.catch(() => {});
        early.runs.set(use.id, run);
      });
    } catch (error) {
      await this.dropEarly();
      throw error;
    }
  }

  private async streamReply(
    model: string,
    effort: Effort,
    signal: AbortSignal,
    onFirstToken: () => void,
    onToolInput: (use: ToolCallBlock | null) => void,
  ) {
    const { events, session, subagent } = this.options;
    const provider = await this.options.core.provider(session.provider);
    if (!subagent) this.conversation ??= provider.conversation(() => session.revision);
    const request = { ...this.modelRequest(model, effort, session.messages), conversation: this.conversation };
    // The calls in this reply, by id.
    const calls = new Map<string, { name: string; server: boolean }>();
    // Advisor calls waiting for their answer, by id. The answer arrives whole, after a pause.
    const asking = new Map<string, number>();
    let inText = false;
    let reply: Reply | null = null;
    events.thinking("");

    for await (const event of provider.stream(request, signal)) {
      if (event.type === "text" || event.type === "thinking" || event.type === "call_input") onFirstToken();
      if (event.type === "usage") this.streamed = { usage: event.usage, cost: event.cost };
      else if (event.type === "text") {
        if (!inText) events.thinking(null);
        inText = true;
        events.text(event.delta);
      } else if (event.type === "text_end") {
        if (inText) events.textDone();
        inText = false;
      } else if (event.type === "thinking") {
        if (event.delta.trim()) events.thinking(event.delta);
      } else if (event.type === "call_start") {
        calls.set(event.id, { name: event.name, server: event.server });
        if (!event.server) {
          const tool = findTool(event.name);
          events.toolStart(event.id, tool ? safeLabel(tool, {}, false) : event.name, tool ? tool.kind : "mcp");
        } else if (event.name === "advisor") {
          asking.set(event.id, Date.now());
          events.toolStart(event.id, `Asking ${this.advisorLabel()}`, "advisor");
        } else events.toolStart(event.id, event.name === "web_fetch" ? "Fetching" : "Searching the web", "web");
      } else if (event.type === "call_input") {
        const call = calls.get(event.id);
        const preview = previewInput(event.json);
        if (!call || !preview) continue;
        if (!call.server) {
          const tool = findTool(call.name);
          if (tool) events.toolUpdate(event.id, safeLabel(tool, preview, false));
        } else if (preview.query) events.toolUpdate(event.id, `Searching the web for "${preview.query}"`);
        else if (preview.url) events.toolUpdate(event.id, `Fetching ${preview.url}`);
      } else if (event.type === "call_end") {
        const call = calls.get(event.id);
        // The input is whole now. One that doesn't parse can't start early, and fails later.
        if (call && !call.server)
          onToolInput(event.input && { type: "tool_call", id: event.id, name: call.name, input: event.input });
        else if (call && call.name !== "advisor") {
          const record = serverToolRecord(event.id, call.name, event.input ?? {});
          session.append({ t: "tool", tool: record });
          events.toolEnd(record);
        }
      } else if (event.type === "server_result") {
        if (calls.get(event.id)?.name !== "advisor") events.toolUpdate(event.id, "", "done");
        else {
          const record = this.advisorRecord(event.id, asking.get(event.id), event.error);
          asking.delete(event.id);
          session.append({ t: "tool", tool: record });
          events.toolEnd(record);
        }
      } else if (event.type === "done") reply = event.reply;
    }
    if (inText) events.textDone();
    events.thinking(null);
    // An advisor call whose answer never came still ends, as a failed call.
    for (const [id, startedAt] of asking) {
      const record = this.advisorRecord(id, startedAt, "no_answer");
      session.append({ t: "tool", tool: record });
      events.toolEnd(record);
    }
    // The full usage is on the reply now, so nothing is left to count from the stream.
    this.streamed = null;
    return reply!;
  }

  private advisorLabel() {
    const advisor = advisorOf(this.options.settings.model);
    return advisor ? modelLabel(advisor) : "the advisor";
  }

  // The advice is the provider's own, so the record says only that the call happened. `error` names
  // why the advisor couldn't answer.
  private advisorRecord(id: string, startedAt = Date.now(), error?: string) {
    const failed = error !== undefined;
    const record: ToolRecord = {
      id,
      name: "advisor",
      input: {},
      label: `Asked ${this.advisorLabel()}`,
      kind: "advisor",
      output: "",
      isError: failed,
      startedAt,
      ms: Date.now() - startedAt,
      note: failed ? `couldn't answer: ${error.replaceAll("_", " ")}` : undefined,
    };
    return record;
  }

  // Runs tool calls: consecutive read-only calls in parallel, everything else in order. Calls
  // that started while the reply streamed are the first read-only ones, so they join the first batch.
  private async runTools(
    uses: ToolCallBlock[],
    prompt: string,
    signal: AbortSignal,
    tally: Tally,
  ): Promise<ToolResultBlock[]> {
    const early = this.takeEarly();
    const results: ToolResultBlock[] = new Array(uses.length);
    let index = 0;
    while (index < uses.length) {
      const batch: number[] = [];
      while (index < uses.length && findTool(uses[index].name)?.readOnly && uses[index].name !== "ask_user_question")
        batch.push(index++);
      if (batch.length === 0) batch.push(index++);
      await Promise.all(
        batch.map(async (position) => {
          const use = uses[position];
          const executed = await (early.get(use.id) ?? this.execute(use, prompt, signal, tally));
          results[position] = this.record(use, executed);
        }),
      );
    }
    return results;
  }

  // Writes a finished call to the session and the transcript, and returns its result for Claude.
  private record(use: ToolCallBlock, { output, label, kind, review, startedAt, ms }: Executed): ToolResultBlock {
    const full = output.full ?? (typeof output.content === "string" ? output.content : "");
    const record: ToolRecord = {
      id: use.id,
      name: use.name,
      input: use.input,
      label,
      kind,
      output: full,
      isError: output.isError === true,
      diff: output.diff,
      added: output.added,
      removed: output.removed,
      startedAt,
      ms,
      review,
      // A failed call without its own note shows the error's first line.
      note:
        output.note ??
        (output.isError && !review ? full.trim().split("\n")[0].slice(0, ERROR_NOTE_CHARS) || undefined : undefined),
      subagent: output.subagent,
    };
    this.options.session.append({ t: "tool", tool: record });
    this.options.events.toolEnd(record);
    const content = typeof output.content === "string" ? clip(output.content, use.id) : output.content;
    return { type: "tool_result", callId: use.id, content, isError: output.isError || undefined };
  }

  // Runs one call and says what happened, without recording it. A call started while the reply
  // streams can still be dropped, so recording waits for `record()`.
  private async execute(use: ToolCallBlock, prompt: string, signal: AbortSignal, tally: Tally): Promise<Executed> {
    const { events, permissions, session } = this.options;
    const startedAt = Date.now();
    const clock = now();
    const tool = findTool(use.name);
    const input = use.input as Record<string, unknown>;
    const finish = (output: ToolOutput, label: string, kind: string, review?: string): Executed => ({
      output,
      label,
      kind,
      review,
      startedAt,
      ms: msSince(clock),
    });

    if (!tool) return finish({ content: `There is no tool named ${use.name}.`, isError: true }, use.name, "mcp");
    const invalid = tool.validate(input);
    const kind = tool.kind;
    if (invalid) {
      return finish(
        { content: JSON.stringify({ INVALID_INPUT: invalid, received: input }), isError: true },
        `${tool.name}: invalid input`,
        kind,
      );
    }
    const label = safeLabel(tool, input, false);
    events.toolUpdate(use.id, label);
    if (signal.aborted)
      return finish(
        { content: "Interrupted by the user before it ran.", isError: true },
        safeLabel(tool, input, true),
        kind,
      );

    const decision = permissions.decide(tool, input);
    let review: string | undefined;
    if (decision.action === "deny") {
      return finish(
        {
          content: `orbit refused this action because of ${decision.reason}. Tell the user, and don't try to work around it.`,
          isError: true,
        },
        label,
        kind,
        "denied",
      );
    }
    // A flagged review asks the user, like an action that needs approval. Only an
    // interrupt or a non-interactive run keeps it held.
    let ask = decision.action === "ask";
    let note: string | undefined;
    if (decision.action === "review") {
      events.review(use.id, "reviewing");
      const verdict = await reviewAction(
        this.options.core,
        session.provider,
        tool.name,
        input,
        prompt,
        signal,
        reviewContext(session.transcript, prompt),
      );
      if (!verdict.approved) {
        events.review(use.id, "held", `${verdict.reviewer}: ${verdict.reason ?? "held"}`);
        if (!this.options.interactive || signal.aborted) {
          return finish(
            {
              content: `orbit held this action: ${verdict.reviewer} reviewed it and ${verdict.reason ?? "did not approve it"}. Tell the user what you wanted to do and why.`,
              isError: true,
            },
            label,
            kind,
            `held by ${verdict.reviewer}`,
          );
        }
        ask = true;
        note = `not cleared by ${verdict.reviewer}${verdict.reason ? `: ${verdict.reason}` : ""}`;
      } else {
        events.review(use.id, "approved", verdict.reviewer);
        review = `approved by ${verdict.reviewer}`;
      }
    }
    if (ask) {
      if (!this.options.interactive) {
        return finish(
          {
            content:
              "This action needs the user's approval, and orbit is running non-interactively. Report what you wanted to do instead.",
            isError: true,
          },
          label,
          kind,
          "needs approval",
        );
      }
      const answer = await events.confirm(
        approvalQuestion(tool, input),
        decision.subject,
        Permissions.grantPattern(tool, decision.subject),
        note,
      );
      if (answer === "no")
        return finish(
          { content: "The user declined this action. Ask how they want to proceed.", isError: true },
          label,
          kind,
          "declined",
        );
      if (answer === "always") permissions.grant(tool.name, Permissions.grantPattern(tool, decision.subject));
      review = answer === "always" ? "allowed always" : "allowed once";
    }

    const context: ToolContext = {
      core: this.options.core,
      cwd: this.options.cwd,
      session,
      signal,
      mcp: this.options.mcp,
      skills: this.options.skills,
      readStamps: this.readStamps,
      undo: this.undo,
      seenInstructions: this.seenInstructions,
      ask: (question) => events.question(question),
      progress: (note) => events.toolUpdate(use.id, label, note),
      subagent: (task, description, childSignal, choice) => this.runSubagent(task, childSignal, use.id, tally, choice),
      interactive: this.options.interactive,
    };
    let output: ToolOutput;
    try {
      output = await tool.run(input, context);
    } catch (error) {
      output = { content: `${tool.name} failed: ${(error as Error).message}`, isError: true };
    }
    return finish(output, safeLabel(tool, input, true), kind, review);
  }

  private async runSubagent(
    task: string,
    signal: AbortSignal,
    parentId: string,
    tally: Tally,
    choice: SubagentChoice = {},
  ): Promise<ToolOutput> {
    const child = new Session(this.options.core, `${this.session.id}-sub`, this.options.cwd, this.session.provider);
    child.ephemeral = true;
    const own = this.options.settings;
    const settings = { ...own, model: choice.model ?? own.model, effort: (choice.effort as Effort) ?? own.effort };
    // A subagent works without the advisor, so a pair's subagent runs on the pair's executor.
    const info: SubagentInfo = {
      model: apiModel(settings.model),
      chosen: settings.model !== own.model,
      effort: settings.effort !== own.effort ? settings.effort : undefined,
      calls: 0,
      startedAt: Date.now(),
    };
    let text = "";
    const parent = this.options.events;
    const report = () => parent.toolUpdate(parentId, "", undefined, { ...info });
    report();
    const agent = new Agent({
      ...this.options,
      session: child,
      subagent: true,
      settings,
      events: {
        thinking: () => {},
        text: (delta) => (text += delta),
        textDone: () => (text += "\n"),
        toolStart: () => {},
        toolUpdate: () => {},
        toolEnd: () => {
          info.calls += 1;
          report();
        },
        review: () => {},
        confirm: (label, subject, pattern, note) => parent.confirm(`subagent: ${label}`, subject, pattern, note),
        question: async () => null,
        notice: () => {},
      },
    });
    agent.undo = this.undo;
    let turn: TurnRecord;
    try {
      turn = await agent.runTurn(task, signal);
    } finally {
      const spent = child.turns.at(-1);
      if (spent) tallyUp(tally, spent.usage, spent.cost);
      if (spent?.costIsMinimum) tally.minimum = true;
      // The subagent's summaries are paid for too, and its session isn't saved anywhere.
      for (const record of [...child.compactions, ...child.spends]) tallyUp(tally, record.usage, record.cost);
    }
    const last = child.messages.at(-1);
    const finalText =
      last?.role === "assistant"
        ? last.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n")
        : text;
    return {
      content: finalText.trim() || "The subagent finished without an answer.",
      isError: turn.stop === "interrupted",
      subagent: info,
    };
  }
}

// Reads the fields that have arrived so far from a partial JSON object.
// A label needs fields near the start, such as a path or a command. Input can be a whole
// file, and it's read again on every streamed piece, so only this much is ever scanned.
export const PREVIEW_CHARS = 2048;

export function previewInput(input: string): Record<string, string> | null {
  const partial = input.slice(0, PREVIEW_CHARS);
  const fields: Record<string, string> = {};
  for (const match of partial.matchAll(/"(\w+)"\s*:\s*"((?:[^"\\]|\\.)*)"/g)) {
    try {
      fields[match[1]] = String(JSON.parse(`"${match[2]}"`));
    } catch {}
  }
  // A string still arriving, such as a long command.
  const open = partial.match(/"(\w+)"\s*:\s*"((?:[^"\\]|\\.)*\\?)$/);
  if (open && !(open[1] in fields)) {
    try {
      fields[open[1]] = String(JSON.parse(`"${open[2].replace(/\\(u[0-9a-fA-F]{0,3})?$/, "")}"`));
    } catch {}
  }
  return Object.keys(fields).length ? fields : null;
}

function safeLabel(tool: NonNullable<ReturnType<typeof findTool>>, input: unknown, done: boolean) {
  try {
    return tool
      .label(input, done)
      .replace(/\s+undefined\b/g, "")
      .trim();
  } catch {
    return tool.name;
  }
}

export function serverToolRecord(id: string, name: string, input: Record<string, unknown>): ToolRecord {
  const query = typeof input.query === "string" ? input.query : typeof input.url === "string" ? input.url : "";
  const searched = query ? `Searched the web for "${query}"` : "Searched the web";
  return {
    id,
    name,
    input,
    label: name === "web_fetch" ? (query ? `Fetched ${query}` : "Fetched") : searched,
    kind: "web",
    output: "",
    isError: false,
    startedAt: Date.now(),
    ms: 0,
  };
}
