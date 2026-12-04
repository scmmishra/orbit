import type Anthropic from "@anthropic-ai/sdk";
import { isObject } from "../fs";
import type { Effort, Settings } from "../settings";
import type { Core } from "../host";
import type { McpManager } from "../mcp/manager";
import { approvalQuestion, Permissions } from "../permissions/permissions";
import { reviewAction, reviewContext } from "../permissions/reviewer";
import {
  Session,
  summaryText,
  type PromptImage,
  type RewindPoint,
  type SubagentInfo,
  type ToolRecord,
  type TurnRecord,
  type Usage,
} from "../sessions/session";
import { findTool } from "../tools";
import type { Skill } from "../skills";
import { clip, type Question, type SubagentChoice, type ToolContext, type ToolOutput } from "../tools/types";
import { keptCount } from "./compaction";
import { buildContext, prefetchGitStatus, type PrefetchedStatus } from "./context";
import { msSince, now } from "../clock";
import { advisorOf, apiModel, compactAt, emptyUsage, modelLabel, responseCost, responseUsage } from "./models";
import { COMPACT_PROMPT } from "./prompt";
import { MessageThread, threadErrorCode } from "../providers/anthropic/thread";
import { UndoStack, type UndoResult } from "./undo";

type ContentBlock = Anthropic.Beta.Messages.BetaContentBlock;
type ToolUse = Anthropic.Beta.Messages.BetaToolUseBlock;
type ToolResult = Anthropic.Beta.Messages.BetaToolResultBlockParam;

// A call that ran, before it is recorded.
type Executed = { output: ToolOutput; label: string; kind: string; review?: string; startedAt: number; ms: number };

// Read-only calls started while the reply streams, by tool_use id. They start only until the first
// call that can't start early, so a read after a write still waits for the write. `saved` holds the
// read stamps and instructions from before the first one started, to restore if they are dropped.
type EarlyRuns = {
  runs: Map<string, Promise<Executed>>;
  controller: AbortController;
  open: boolean;
  saved: { stamps: Map<string, number>; seen: Set<string> } | null;
};

export type ConfirmAnswer = "once" | "always" | "no";

// What the loop tells its host. clue's terminal UI and `clue ask` each implement it.
export type AgentEvents = {
  thinking(note: string | null): void;
  text(delta: string): void;
  textDone(): void;
  toolStart(id: string, label: string, kind: string): void;
  // `subagent` is a subagent's progress. It replaces what the row had.
  toolUpdate(id: string, label: string, note?: string, subagent?: SubagentInfo): void;
  toolEnd(record: ToolRecord): void;
  review(id: string, state: "reviewing" | "approved" | "held", detail?: string): void;
  // `note` says why clue asks when it isn't the usual approval, such as a reviewer's flag.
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

export type Steer = { text: string; images: PromptImage[] };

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

type StreamUsage = Anthropic.Beta.Messages.BetaUsage;

// The usage a stream reported so far: message_start's, then each message_delta's fields on top.
function mergeUsage(usage: StreamUsage, delta: Anthropic.Beta.Messages.BetaMessageDeltaUsage) {
  for (const [key, value] of Object.entries(delta))
    if (value !== null && value !== undefined) Object.assign(usage, { [key]: value });
}

const MAX_JSON_RETRIES = 2;
const MAX_FEATURE_RETRIES = 3;
const ERROR_NOTE_CHARS = 60;

export class Agent {
  readStamps = new Map<string, number>();
  // Calls that started while the current reply streamed.
  private early: EarlyRuns | null = null;
  seenInstructions = new Set<string>();
  undo = new UndoStack(this.readStamps);
  private lastContext = 0;
  // The usage the current request's stream has reported. Billed even if the request never finishes.
  private streamed: StreamUsage | null = null;
  // Sits between this agent's requests and the SDK. Subagents have short sessions and go without.
  readonly thread: MessageThread | undefined;
  private gitStatus: PrefetchedStatus | null = null;

  constructor(private options: AgentOptions) {
    this.undo.startAt(options.session.transcript.length);
    this.thread = options.subagent ? undefined : new MessageThread(() => options.session.revision);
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
    const { session, settings, subagent } = this.options;
    session.closeUnfinishedTools();
    const model = settings.model;
    const messages = session.messages;
    const provider = await this.options.core.provider();
    const message = await provider.summarize(
      { model, effort: settings.effort, messages, subagent },
      COMPACT_PROMPT,
      signal,
    );
    const usage = responseUsage(message.usage);
    const price = responseCost(model, message.usage);
    const text = message.content
      .flatMap((block) => (block.type === "text" ? [block.text] : []))
      .join("\n")
      .trim();
    if (message.stop_reason !== "end_turn" || !text) {
      // A summary clue can't use is still billed.
      session.append({ t: "spend", usage, cost: price, model, at: Date.now() });
      if (message.stop_reason === "end_turn") return { problem: "The summary came back empty." };
      return { problem: `The summary didn't finish (${message.stop_reason ?? "no reason given"}).` };
    }
    const kept = keptCount(messages);
    session.append({ t: "compacted", summary: summaryText(text), kept, usage, cost: price, model, at: Date.now() });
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
    const provider = await this.options.core.provider();
    const usage = await provider.warmCache({ model, effort: settings.effort, messages: session.messages }, signal);
    if (!usage) return null;
    session.append({
      t: "spend",
      usage: responseUsage(usage),
      cost: responseCost(model, usage),
      model,
      at: Date.now(),
    });
    return usage;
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
  async runTurn(prompt: string, signal: AbortSignal, images: PromptImage[] = []): Promise<TurnRecord> {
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
    let featureRetries = 0;

    while (true) {
      if (signal.aborted) {
        stop = "interrupted";
        break;
      }
      if (toolCount) await this.compactIfFull(signal, true);
      model = settings.model;
      let message: Anthropic.Beta.Messages.BetaMessage;
      try {
        message = await this.request(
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
        this.tallyStreamed(tally, model);
        // The SDK is loaded by now: the request needed it. Importing it here keeps it off the startup path.
        const { default: Sdk } = await import("@anthropic-ai/sdk");
        if (signal.aborted || error instanceof Sdk.APIUserAbortError) {
          stop = "interrupted";
          break;
        }
        // A thread error names fields such as `fallbacks`, and the handlers below match error
        // text. The thread decides alone whether the request goes out again.
        if (threadErrorCode(error) !== null) {
          if (this.thread?.recover(error)) continue;
          finish("error");
          throw error;
        }
        const provider = await this.options.core.provider();
        if (
          error instanceof Sdk.BadRequestError &&
          featureRetries < MAX_FEATURE_RETRIES &&
          provider.dropRejectedFeature(error)
        ) {
          featureRetries += 1;
          continue;
        }
        if (provider.toolInputBroken(error) && jsonRetries < MAX_JSON_RETRIES) {
          jsonRetries += 1;
          events.notice("A tool input arrived as broken JSON. Asking again.", "warn");
          continue;
        }
        // A proxy or account may refuse the thread without naming it.
        if (this.thread?.retryUnthreaded(error)) continue;
        // Earlier requests of this turn were paid for, and the session must stay findable.
        finish("error");
        throw error;
      }

      const used = responseUsage(message.usage);
      tallyUp(tally, used, responseCost(model, message.usage));
      context = this.lastContext = contextTokens(message.usage);
      session.appendMessage({
        role: "assistant",
        content: message.content as Anthropic.Beta.Messages.BetaContentBlockParam[],
      });
      stop = message.stop_reason ?? "end_turn";

      if (stop === "pause_turn") {
        await this.dropEarly();
        continue;
      }
      if (stop === "refusal") {
        await this.dropEarly();
        events.notice("Claude declined this request.", "warn");
        break;
      }
      const toolUses = message.content.filter((block): block is ToolUse => block.type === "tool_use");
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
        const results: ToolResult[] = toolUses.map((use) => ({
          type: "tool_result",
          tool_use_id: use.id,
          is_error: true,
          content,
        }));
        session.appendMessage({ role: "user", content: results });
        continue;
      }

      toolCount += toolUses.length;
      const results = await this.runTools(toolUses, prompt, signal, tally);
      // Text after the results is allowed, unless a server tool still waits for its result.
      const steer = signal.aborted || awaitsServerTool(message.content) ? null : (events.steer?.() ?? null);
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
  private tallyStreamed(tally: Tally, model: string) {
    const usage = this.streamed;
    this.streamed = null;
    if (!usage) return;
    tallyUp(tally, responseUsage(usage), responseCost(model, usage));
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
    onToolInput: (use: ToolUse | null) => void,
  ) {
    const { events } = this.options;
    const provider = await this.options.core.provider();
    const response = await provider.stream(
      { model, effort, messages: this.session.messages, subagent: this.options.subagent },
      signal,
      this.thread,
    );
    const blocks = new Map<number, { type: string; id?: string; name?: string; json: string }>();
    // Advisor calls waiting for their answer, by id. The answer arrives whole, after a pause.
    const asking = new Map<string, number>();
    let inText = false;
    events.thinking("");

    for await (const event of response) {
      if (event.type === "message_start") this.streamed = structuredClone(event.message.usage);
      else if (event.type === "message_delta" && this.streamed) mergeUsage(this.streamed, event.usage);
      if (event.type === "content_block_start") {
        const block = event.content_block as ContentBlock;
        blocks.set(event.index, {
          type: block.type,
          id: (block as { id?: string }).id,
          name: (block as { name?: string }).name,
          json: "",
        });
        if (block.type === "tool_use") {
          const tool = findTool(block.name);
          events.toolStart(block.id, tool ? safeLabel(tool, {}, false) : block.name, tool ? tool.kind : "mcp");
        } else if (block.type === "server_tool_use" && block.name === "advisor") {
          asking.set(block.id, Date.now());
          events.toolStart(block.id, `Asking ${this.advisorLabel()}`, "advisor");
        } else if (block.type === "server_tool_use" && !isCodeExecution(block.name)) {
          // With dynamic web tools the whole input arrives here and no deltas follow.
          const input = (block as { input?: unknown }).input;
          const seeded = isObject(input) && Object.keys(input).length ? JSON.stringify(input) : "";
          blocks.get(event.index)!.json = seeded;
          events.toolStart(block.id, block.name === "web_fetch" ? "Fetching" : "Searching the web", "web");
          const preview = previewInput(seeded);
          if (preview?.query) events.toolUpdate(block.id, `Searching the web for "${preview.query}"`);
          else if (preview?.url) events.toolUpdate(block.id, `Fetching ${preview.url}`);
        } else if (block.type === "web_search_tool_result" || block.type === "web_fetch_tool_result") {
          events.toolUpdate(block.tool_use_id, "", "done");
        } else if ((block.type as string) === "advisor_tool_result") {
          const answer = block as unknown as { tool_use_id: string; content?: { type?: string; error_code?: string } };
          const record = this.advisorRecord(answer.tool_use_id, asking.get(answer.tool_use_id), answer.content);
          asking.delete(answer.tool_use_id);
          this.session.append({ t: "tool", tool: record });
          events.toolEnd(record);
        }
      } else if (event.type === "content_block_delta") {
        onFirstToken();
        const block = blocks.get(event.index);
        const delta = event.delta;
        if (delta.type === "text_delta") {
          if (!inText) events.thinking(null);
          inText = true;
          events.text(delta.text);
        } else if (delta.type === "thinking_delta") {
          if (delta.thinking.trim()) events.thinking(delta.thinking);
        } else if (delta.type === "input_json_delta" && block) {
          block.json += delta.partial_json;
          if (block.type === "tool_use" && block.id) {
            const tool = findTool(block.name ?? "");
            const preview = previewInput(block.json);
            if (tool && preview) events.toolUpdate(block.id, safeLabel(tool, preview, false));
          } else if (block.type === "server_tool_use" && block.id && !isCodeExecution(block.name)) {
            const preview = previewInput(block.json);
            if (preview?.query) events.toolUpdate(block.id, `Searching the web for "${preview.query}"`);
            else if (preview?.url) events.toolUpdate(block.id, `Fetching ${preview.url}`);
          }
        }
      } else if (event.type === "content_block_stop") {
        const block = blocks.get(event.index);
        if (block?.type === "text" && inText) {
          events.textDone();
          inText = false;
        }
        if (block?.type === "tool_use" && block.id) {
          // The input is whole now. One that doesn't parse can't start early, and fails later.
          const input = strictJson(block.json);
          onToolInput(input && ({ type: "tool_use", id: block.id, name: block.name ?? "", input } as ToolUse));
        }
        if (block?.type === "server_tool_use" && block.id && block.name !== "advisor" && !isCodeExecution(block.name)) {
          const record = serverToolRecord(block.id, block.name ?? "web_search", parseJson(block.json));
          this.session.append({ t: "tool", tool: record });
          events.toolEnd(record);
        }
      }
    }
    if (inText) events.textDone();
    events.thinking(null);
    // An advisor call whose answer never came still ends, as a failed call.
    for (const [id, startedAt] of asking) {
      const record = this.advisorRecord(id, startedAt, { type: "advisor_tool_result_error", error_code: "no_answer" });
      this.session.append({ t: "tool", tool: record });
      events.toolEnd(record);
    }
    const message = await response.finalMessage();
    // The full usage is on the message now, so nothing is left to count from the stream.
    this.streamed = null;
    return message;
  }

  private advisorLabel() {
    const advisor = advisorOf(this.options.settings.model);
    return advisor ? modelLabel(advisor) : "the advisor";
  }

  // The advice itself is encrypted, so the record says only that the call happened.
  private advisorRecord(id: string, startedAt = Date.now(), content?: { type?: string; error_code?: string }) {
    const failed = content?.type === "advisor_tool_result_error";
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
      note: failed ? `couldn't answer: ${(content?.error_code ?? "error").replaceAll("_", " ")}` : undefined,
    };
    return record;
  }

  // Runs tool calls: consecutive read-only calls in parallel, everything else in order. Calls
  // that started while the reply streamed are the first read-only ones, so they join the first batch.
  private async runTools(uses: ToolUse[], prompt: string, signal: AbortSignal, tally: Tally): Promise<ToolResult[]> {
    const early = this.takeEarly();
    const results: ToolResult[] = new Array(uses.length);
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
  private record(use: ToolUse, { output, label, kind, review, startedAt, ms }: Executed): ToolResult {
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
    return { type: "tool_result", tool_use_id: use.id, content, is_error: output.isError || undefined };
  }

  // Runs one call and says what happened, without recording it. A call started while the reply
  // streams can still be dropped, so recording waits for `record()`.
  private async execute(use: ToolUse, prompt: string, signal: AbortSignal, tally: Tally): Promise<Executed> {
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
          content: `clue refused this action because of ${decision.reason}. Tell the user, and don't try to work around it.`,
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
        this.options.core.client,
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
              content: `clue held this action: ${verdict.reviewer} reviewed it and ${verdict.reason ?? "did not approve it"}. Tell the user what you wanted to do and why.`,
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
              "This action needs the user's approval, and clue is running non-interactively. Report what you wanted to do instead.",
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
    const child = new Session(this.options.core, `${this.session.id}-sub`, this.options.cwd);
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
      last?.role === "assistant" && Array.isArray(last.content)
        ? last.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n")
        : text;
    return {
      content: finalText.trim() || "The subagent finished without an answer.",
      isError: turn.stop === "interrupted",
      subagent: info,
    };
  }
}

// The size of the context in a response. A response can take several requests, such as around an
// advisor call, and the last `message` entry is the latest.
export function contextTokens(usage: Anthropic.Beta.Messages.BetaUsage) {
  const last = usage.iterations?.findLast((entry) => entry.type === "message") ?? usage;
  return (last.input_tokens ?? 0) + (last.cache_read_input_tokens ?? 0) + (last.cache_creation_input_tokens ?? 0);
}

// A server tool call with no result block yet. The next user message must then hold only tool results.
export function awaitsServerTool(content: ContentBlock[]) {
  const answered = new Set(content.flatMap((block) => ("tool_use_id" in block ? [block.tool_use_id] : [])));
  return content.some((block) => block.type === "server_tool_use" && !answered.has(block.id));
}

// A tool input as streamed, or null when it isn't a JSON object.
function strictJson(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text || "{}");
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

function parseJson(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text || "{}");
    return isObject(value) ? value : {};
  } catch {
    return {};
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

// Dynamic web tools run searches from code the model writes. The search rows are the visible part.
function isCodeExecution(name: string | undefined) {
  return name === "code_execution";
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
