import { existsSync, openSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { ensureDir } from "../fs";
import { VERSION } from "../version";
import type { Core } from "../host";
import { providerOf } from "../providers/models";
import { PROVIDERS, type ProviderId } from "../providers/registry";
import type { Message, Spend, ToolResultBlock, Usage, UserBlock } from "../providers/types";
import { realFolder, sessionFile } from "./lookup";

// A session is an append-only JSONL file. Message records hold orbit's messages as they were
// sent, with what only the provider reads kept in each block, so a resume sends them again
// unchanged.

// Sessions from before orbit had its own message types have no provider in their header. They
// all ran on Anthropic, and their message records hold the Anthropic API's messages.
const LEGACY_PROVIDER: ProviderId = "anthropic";
const legacy = PROVIDERS[LEGACY_PROVIDER].legacy;

export type ToolRecord = {
  id: string;
  name: string;
  input: unknown;
  // Short line shown in the transcript, such as "Ran bun test".
  label: string;
  kind: string;
  output: string;
  isError: boolean;
  diff?: string;
  added?: number;
  removed?: number;
  startedAt: number;
  ms: number;
  review?: string;
  note?: string;
};

export type TurnRecord = {
  prompt: string;
  startedAt: number;
  ms: number;
  firstTokenMs: number | null;
  tools: number;
  usage: Usage;
  cost: number | null;
  model: string;
  stop: string;
  // Tokens in the last request. Sessions from before 0.7 don't have it.
  context?: number;
  // Where the turn's prompt sits in the transcript. Older sessions don't have it.
  transcript?: number;
  // A request ended early, so the API billed more than it reported. The cost is at least this.
  costIsMinimum?: boolean;
};

// One compaction: what replaces the older messages, and what the summary cost.
export type CompactionRecord = {
  // The text of the message that replaces them, as sent: the summary and a note on reading it.
  // It is stored whole, so a resumed session sends the same bytes and its later thinking stays valid.
  summary?: string;
  // How many of the latest messages stay after the summary, without their thinking.
  kept?: number;
  // Sessions from before orbit wrote its own summaries: the API's message with its summary.
  message?: unknown;
  usage: Usage;
  cost: number | null;
  model: string;
  at: number;
};

// A request outside any turn, such as warming the cache on resume.
export type SpendRecord = Spend & { model: string; at: number };

// Everything a session paid for: its turns, turns dropped by a rewind, compactions, and other requests.
export const totalCost = (
  turns: TurnRecord[],
  rewound: TurnRecord[],
  compactions: CompactionRecord[],
  spends: SpendRecord[] = [],
) => [...turns, ...rewound, ...compactions, ...spends].reduce((sum, { cost }) => sum + (cost ?? 0), 0);

export type SessionRecord =
  // Older sessions have no provider. They ran on Anthropic.
  | { t: "session"; id: string; cwd: string; created: number; version: string; provider?: ProviderId }
  | { t: "msg"; message: Message }
  // Sessions from before orbit had its own message types: an Anthropic API message.
  | { t: "message"; message: unknown }
  | { t: "tool"; tool: ToolRecord }
  | { t: "turn"; turn: TurnRecord }
  | ({ t: "compacted" } & CompactionRecord)
  | ({ t: "spend" } & SpendRecord)
  | { t: "rewind"; transcript: number; turns: number }
  // The model folded its context: `result` replaces every entry after `after`. The record
  // follows the results of the step that asked for it.
  | { t: "fold"; after: number; result: string }
  // The model dropped these entries from its context.
  | { t: "drop"; ids: number[] }
  | { t: "name"; name: string };

// The text that stands in for the messages a compaction summarized. The note tells Claude how
// the summary and the messages kept after it fit together.
export const summaryText = (summary: string) =>
  `<summary>\n${summary}\n</summary>\n\norbit compacted this conversation to save space, and this summary replaces its earlier part. The messages after it, if any, are the latest part, word for word. Where they differ from the summary, they are more current. Continue from where the work stopped. Files may have changed since you read them, so read a file again before you edit it.`;

const summaryMessage = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] });

// Stands in for a reply that held only thinking, since a message can't be empty.
const NO_TEXT = "(thinking omitted)";

// Thinking is tied to the exact messages before it, and the API rejects it once those change.
// A compaction changes them, so the messages it keeps go without their thinking.
export function withoutThinking(message: Message): Message {
  if (message.role !== "assistant") return message;
  const content = message.content.filter((block) => block.type !== "thinking");
  if (content.length && content.length === message.content.length) return message;
  return { ...message, content: content.length ? content : [{ type: "text", text: NO_TEXT }] };
}

const holdsResults = (message: Message) =>
  message.role === "user" &&
  typeof message.content !== "string" &&
  message.content.some((block) => block.type === "tool_result");

// The <context> block orbit sends with the first prompt.
const holdsContext = (message: Message) =>
  message.role === "user" &&
  Array.isArray(message.content) &&
  message.content.some((block) => block.type === "text" && block.text.startsWith("<context>"));

// What orbit added after a compaction during a turn, before it kept the latest messages. Older
// sessions have it. The user didn't type it.
export const CONTINUE_PROMPT = "Continue with the task.";

// A text block the kernel adds to a user message: watch reports and the meter. The user didn't type it.
export const KERNEL_NOTE = "<orb>";
export const kernelNote = (text: string) => `${KERNEL_NOTE}\n${text}\n</orb>`;
const fromOrbit = (text: string) => text.startsWith("<context>") || text.startsWith(KERNEL_NOTE);

// The text a person typed, or null for tool results and orbit's own messages.
export function promptText(message: Message) {
  if (message.role !== "user") return null;
  if (typeof message.content === "string") return message.content === CONTINUE_PROMPT ? null : message.content;
  if (message.content.some((block) => block.type === "tool_result")) return null;
  return message.content
    .flatMap((block) => (block.type === "text" && !fromOrbit(block.text) ? [block.text] : []))
    .join("\n");
}

// A message the user sent mid-turn, after tool results, to steer the turn. It is part of the
// turn, not a prompt, so rewind doesn't list it.
export function steerText(message: Message) {
  if (message.role !== "user" || typeof message.content === "string") return null;
  if (!message.content.some((block) => block.type === "tool_result")) return null;
  const text = message.content
    .flatMap((block) => (block.type === "text" && !fromOrbit(block.text) ? [block.text] : []))
    .join("\n");
  return text || null;
}

// Tokens in the last request, or undefined when a compaction has replaced that context.
// Known gap: a turn that compacts mid-run and then ends early saves the size from before the
// compaction. A resume can then compact again, at the cost of one extra summary. It's rare, so
// it stays for now.
export function lastContextSize(turns: TurnRecord[], compactions: CompactionRecord[]) {
  const last = turns.at(-1);
  const compactedSince = last && (compactions.at(-1)?.at ?? 0) > last.startedAt + last.ms;
  return compactedSince ? undefined : turns.findLast((turn) => turn.context !== undefined)?.context;
}

// A prompt the session can go back to. Rewinding drops it and everything after it.
export type RewindPoint = { text: string; transcript: number; turns: number; at?: number };

export function newSessionId() {
  const time = Date.now().toString(36);
  const random = Math.random().toString(36).slice(2, 6);
  return `${time}-${random}`;
}

// Bun parses the file natively, but it stops at a bad line. A crash can leave one half
// written, and records appended later must survive it, so parsing continues on the next line.
function parseRecords(text: string) {
  const records: SessionRecord[] = [];
  let start = 0;
  while (start < text.length) {
    const { values, read, done } = Bun.JSONL.parseChunk(text, start);
    for (const value of values) records.push(value as SessionRecord);
    if (done) break;
    // read stops just before the bad line.
    let line = read;
    while (text[line] === "\n") line += 1;
    const end = text.indexOf("\n", line);
    if (end === -1) break;
    start = end + 1;
  }
  return records;
}

// A session file's records, without replaying them into a Session. Empty if the file can't be read.
export function readRecords(file: string): SessionRecord[] {
  try {
    return parseRecords(readFileSync(file, "utf8"));
  } catch {
    return [];
  }
}

export class Session {
  readonly file: string;
  // What the next request sends. A compaction replaces the older ones with its summary.
  messages: Message[] = [];
  // Goes up each time `messages` changes other than by an append: a rewind cuts it back and a
  // compaction replaces it. What the provider keeps for the conversation then needs a new start.
  revision = 0;
  // The first message is a compaction's summary, which isn't in the transcript.
  summarized = false;
  // The session holds a summary the API wrote, so its thinking was tied to messages orbit no longer sends.
  private legacy = false;
  // Every message of the session, for showing it again on resume.
  transcript: Message[] = [];
  // Where each of `messages` sits in the transcript. A compaction's summary has -1. A fold or a
  // drop takes messages out of the middle, so `messages` is not always the transcript's end.
  origin: number[] = [];
  // The entry each transcript message belongs to. An entry is one step: a prompt, or a reply with
  // the results of its tool calls. The model names entries by these ids.
  entryIds: number[] = [];
  compactions: CompactionRecord[] = [];
  spends: SpendRecord[] = [];
  // Turns a rewind dropped. Their cost still counts.
  rewound: TurnRecord[] = [];
  tools = new Map<string, ToolRecord>();
  turns: TurnRecord[] = [];
  records: SessionRecord[] = [];
  private title = "";
  // Subagent sessions live in memory only.
  ephemeral = false;

  // `provider` is the provider the session runs on, for its whole life.
  constructor(
    private core: Core,
    readonly id: string,
    readonly cwd: string,
    readonly provider: ProviderId,
    readonly created = Date.now(),
  ) {
    this.file = sessionFile(core, { id, cwd });
  }

  static create(core: Core, cwd: string, provider: ProviderId) {
    return new Session(core, newSessionId(), realFolder(cwd), provider);
  }

  // The session's file names its provider. Until it exists, a new session can take another.
  get started() {
    return this.sink !== null || existsSync(this.file);
  }

  // The model to run this session on when the user chose `model`: that one if the session's
  // provider serves it, else the last one the session ran on, else its provider's default.
  modelFor(model: string) {
    const { defaultModel } = PROVIDERS[this.provider];
    if (providerOf(model) === this.provider) return model;
    return this.turns.findLast((turn) => providerOf(turn.model) === this.provider)?.model ?? defaultModel;
  }

  // Loads a session file. Returns null when the file is missing or unreadable, or its provider
  // is one this orbit doesn't have.
  static load(core: Core, file: string): Session | null {
    if (!existsSync(file)) return null;
    let session: Session | null = null;
    const text = readFileSync(file, "utf8");
    for (const record of parseRecords(text)) {
      if (record.t === "session") {
        const provider = record.provider ?? LEGACY_PROVIDER;
        if (!Object.hasOwn(PROVIDERS, provider)) return null;
        session = new Session(core, record.id, record.cwd, provider, record.created);
        session.records.push(record);
        continue;
      }
      session?.apply(record);
    }
    if (session && text && !text.endsWith("\n")) session.tornLastLine = true;
    // Dropping all thinking is always valid, so this costs a resume only its cache.
    if (session?.legacy) session.messages = session.messages.map(withoutThinking);
    return session;
  }

  private apply(record: SessionRecord) {
    this.records.push(record);
    if (record.t === "rewind") {
      this.revision += 1;
      while (this.origin.length && this.origin.at(-1)! >= record.transcript) {
        this.origin.pop();
        this.messages.pop();
      }
      this.transcript.length = record.transcript;
      this.entryIds.length = record.transcript;
      this.rewound.push(...this.turns.splice(record.turns));
    }
    if (record.t === "fold") this.fold(record.after, record.result);
    if (record.t === "drop") this.drop(record.ids);
    if (record.t === "spend") this.spends.push(record);
    if (record.t === "compacted") {
      this.revision += 1;
      this.compactions.push(record);
      this.summarized = true;
      if (record.summary !== undefined) {
        const start = Math.max(0, this.messages.length - (record.kept ?? 0));
        this.messages = [summaryMessage(record.summary), ...this.messages.slice(start).map(withoutThinking)];
        this.origin = [-1, ...this.origin.slice(start)];
        this.legacy = false;
      } else {
        this.messages = [summaryMessage(summaryText(legacy.summary(record.message)))];
        this.origin = [-1];
        this.legacy = true;
      }
    }
    if (record.t === "msg") this.add(record.message);
    else if (record.t === "message") {
      const { message, compaction } = legacy.message(record.message);
      if (!compaction) this.add(message);
      else {
        // The API compacted the conversation during this reply. The reply goes on after its summary.
        this.revision += 1;
        this.messages = [summaryMessage(summaryText(compaction.summary)), withoutThinking(compaction.reply)];
        this.origin = [-1, this.transcript.length];
        this.summarized = this.legacy = true;
        this.record(message);
      }
    } else if (record.t === "tool") this.tools.set(record.tool.id, record.tool);
    else if (record.t === "turn") {
      this.turns.push(record.turn);
      this.title ||= record.turn.prompt;
    } else if (record.t === "name") this.name = record.name;
  }

  private add(message: Message) {
    this.messages.push(message);
    this.origin.push(this.transcript.length);
    this.record(message);
    this.title ||= promptText(message) ?? "";
  }

  // Adds a message to the transcript. Tool results join the entry of the reply they answer.
  private record(message: Message) {
    const last = this.entryIds.at(-1) ?? 0;
    const answers = holdsResults(message) && this.transcript.at(-1)?.role === "assistant";
    this.entryIds.push(answers ? last : last + 1);
    this.transcript.push(message);
  }

  // The entry of each message that is sent. A compaction's summary is entry 0.
  get entries() {
    return this.origin.map((at) => (at < 0 ? 0 : this.entryIds[at]));
  }

  // What a fold after entry `after` replaces, when the step that asks for it starts at `step` in
  // `messages`. `from` is the first message it removes. A range that starts with a prompt keeps
  // that prompt, so a user message still follows the reply before it. Null when nothing folds.
  foldRange(after: number, step: number) {
    const entries = this.entries;
    let from = entries.findIndex((entry) => entry > after);
    if (from < 0 || from >= step) return null;
    if (this.messages[from].role === "user" && !holdsResults(this.messages[from])) from += 1;
    if (from >= step) return null;
    return { from, first: entries[from], last: entries[step - 1], removed: this.messages.slice(from, step) };
  }

  // Replaces every entry after `after` with the step that asked for the fold: its call, and
  // `result` as the call's result. The step is the last two messages.
  private fold(after: number, result: string) {
    const step = this.messages.length - 2;
    const range = this.foldRange(after, step);
    const [call, results] = this.messages.slice(step);
    if (!range || call?.role !== "assistant" || results?.role !== "user" || typeof results.content === "string") return;
    let replaced = false;
    const content = results.content.map((block): UserBlock => {
      if (block.type !== "tool_result" || replaced) return block;
      replaced = true;
      return { ...block, content: result };
    });
    this.revision += 1;
    // The call's thinking was tied to the entries the fold removed.
    this.messages.splice(range.from, this.messages.length, withoutThinking(call), { role: "user", content });
    this.origin.splice(range.from, step - range.from);
  }

  // The entries a drop may remove: steps with tool calls, before the last one. Removing a reply
  // with its results leaves a user message before an assistant one, so the roles still alternate.
  droppable(ids: number[]) {
    const entries = this.entries;
    const current = entries.at(-1);
    return ids.filter((id) => {
      const at = entries.indexOf(id);
      return id !== current && at >= 0 && this.messages[at].role === "assistant" && entries[at + 1] === id;
    });
  }

  private drop(ids: number[]) {
    const gone = new Set(this.droppable(ids));
    const entries = this.entries;
    const first = entries.findIndex((entry) => gone.has(entry));
    if (first < 0) return;
    this.revision += 1;
    const keep = entries.map((entry) => !gone.has(entry));
    // Thinking after the first dropped entry was tied to it.
    this.messages = this.messages.flatMap((message, at) =>
      keep[at] ? [at > first ? withoutThinking(message) : message] : [],
    );
    this.origin = this.origin.filter((_, at) => keep[at]);
  }

  private sink: Bun.FileSink | null = null;
  // The file ends mid-line, so the next record must start on a new one.
  private tornLastLine = false;

  // Appends through Bun's FileSink on a descriptor opened in append mode.
  // (A FileSink on a path writes from the start of the file.)
  private write(record: SessionRecord) {
    if (this.ephemeral) return;
    if (!this.sink) {
      ensureDir(dirname(this.file));
      const isNew = !existsSync(this.file);
      this.sink = Bun.file(openSync(this.file, "a", 0o600)).writer();
      if (isNew) {
        const header: SessionRecord = {
          t: "session",
          id: this.id,
          cwd: this.cwd,
          created: this.created,
          version: VERSION,
          provider: this.provider,
        };
        this.sink.write(`${JSON.stringify(header)}\n`);
        this.records.unshift(header);
      }
    }
    if (this.tornLastLine) {
      this.sink.write("\n");
      this.tornLastLine = false;
    }
    this.sink.write(`${JSON.stringify(record)}\n`);
    // Flush every record: a crash loses at most the line being written.
    this.sink.flush();
  }

  append(record: SessionRecord) {
    this.write(record);
    this.apply(record);
    if (record.t === "turn" && !this.ephemeral) this.touchIndex(record.turn.prompt);
    if (record.t === "name" && !this.ephemeral) this.touchIndex();
    if (this.heldName && record.t === "msg") {
      this.heldName = false;
      this.append({ t: "name", name: this.name! });
    }
  }

  appendMessage(message: Message) {
    this.append({ t: "msg", message });
  }

  // A unique alias for the id, within this session's folder.
  name: string | null = null;
  private heldName = false;

  // A session with no messages has no file yet, so its name waits for the first one.
  rename(name: string) {
    if (this.ephemeral || existsSync(this.file)) return this.append({ t: "name", name });
    this.name = name;
    this.heldName = true;
  }

  // What the session has cost so far. /usage reports the same total.
  get spent() {
    return totalCost(this.turns, this.rewound, this.compactions, this.spends);
  }

  get lastContextSize() {
    return lastContextSize(this.turns, this.compactions);
  }

  // Finds the turn a prompt started. In an older session turns have no position, so the Nth
  // prompt pairs with the Nth turn. Make one finder per pass over the transcript: resume walks
  // every prompt while the JIT is still off, and a search per prompt grows with the square.
  turnFinder() {
    const turns = this.turns;
    const byPosition = new Map<number, TurnRecord>();
    for (let index = 0; index < turns.length; index++) {
      const position = turns[index].transcript;
      if (position !== undefined && !byPosition.has(position)) byPosition.set(position, turns[index]);
    }
    return (transcript: number, prompt: number) => {
      const turn = turns[prompt];
      return byPosition.get(transcript) ?? (turn?.transcript === undefined ? turn : undefined);
    };
  }

  private turnsBefore(transcript: number, prompt: number) {
    return this.turns.filter((turn, position) =>
      turn.transcript === undefined ? position < prompt : turn.transcript < transcript,
    ).length;
  }

  get isEmpty() {
    return this.messages.length === 0;
  }

  // Prompts in what is sent, oldest first. A compaction summarized the earlier ones.
  get rewindPoints() {
    const sent = new Set(this.origin);
    const points: RewindPoint[] = [];
    let prompt = 0;
    const turnOfPrompt = this.turnFinder();
    this.transcript.forEach((message, index) => {
      const text = promptText(message);
      if (text === null) return;
      if (sent.has(index)) {
        points.push({
          text,
          transcript: index,
          turns: this.turnsBefore(index, prompt),
          at: turnOfPrompt(index, prompt)?.startedAt,
        });
      }
      prompt += 1;
    });
    return points;
  }

  // The first prompt brings the opening context. A compaction can summarize it away, and then
  // the next prompt brings it again.
  get needsContext() {
    return this.isEmpty || (this.summarized && !this.messages.some(holdsContext));
  }

  // A crash mid-tool leaves tool calls without results, and the API refuses a new
  // message until each call has one. Appending them keeps the history unchanged.
  closeUnfinishedTools() {
    const last = this.messages.at(-1);
    if (last?.role !== "assistant") return;
    const results = last.content.flatMap((block): ToolResultBlock[] =>
      block.type === "tool_call"
        ? [
            {
              type: "tool_result",
              callId: block.id,
              content:
                "orbit stopped before this tool call finished. It may have partly run, so check before repeating it.",
              isError: true,
            },
          ]
        : [],
    );
    if (results.length) this.appendMessage({ role: "user", content: results });
  }

  private touchIndex(prompt = "") {
    this.core.sessionIndex.add({
      id: this.id,
      cwd: this.cwd,
      name: this.name,
      title: this.title.replace(/\s+/g, " ").slice(0, 160),
      updated: Date.now(),
      prompts: this.turns.length,
      prompt,
    });
  }
}
