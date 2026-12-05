import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { messageTokens } from "../agent/compaction";
import type { Core } from "../host";
import type { McpManager } from "../mcp/manager";
import type { Message, Usage } from "../providers/types";
import { promptText, steerText, type Session } from "../sessions/session";
import { kill, type Running } from "../tools/processes";
import {
  describeRights,
  narrow,
  realPath,
  SANDBOX_AVAILABLE,
  sandboxEnv,
  seatbeltProfile,
  writeRefusal,
  type Narrowing,
  type Rights,
  type SandboxPaths,
} from "./sandbox";

// orbit as a kernel. The model reads state as files under $ORB and changes it with `orb`, a
// client that reaches the kernel over a Unix socket. The kernel keeps the context valid, tracks
// processes and watches, and holds each process to its rights.

const MAX_AGENTS = 8;
const MAX_DEPTH = 3;
// A watch keeps the last text of a file this small, to report a diff. A larger file gets a notice.
const MAX_WATCHED_BYTES = 512 * 1024;
const MAX_NOTE_CHARS = 4000;
const MAX_REPLY_CHARS = 30_000;
const POLL_MS = 150;

const HELP = `orb: talk to the orbit kernel. State is in files under $ORB.

  orb context fold <id> <result>   replace every entry after <id> with <result>
  orb context drop <ids>           remove earlier tool steps, such as 12 14-18
  orb watch <path>                 report each change to the file with the next step
  orb unwatch <path>
  orb wait <path|time>             block until the file changes or the time passes, such as 30s
  orb run [flags] <command>        run a command with fewer rights
  orb run [flags] agent <task>     run an agent with a fresh context; prints its answer
      --bg                         return the process id at once
      --cwd <dir>                  work in another folder
      --read-only | --write        a command writes unless --read-only; an agent only with --write
      --no-net | --no-internet     no network at all, or loopback only
      --mcp <server>               let an agent call this MCP server
      --budget <usd>               the most an agent may spend
      --model <name> --effort <e>  an agent's model and effort
  orb kill <id>                    stop a process or an agent, with what it started
  orb call                         list MCP servers
  orb call <server>                list a server's tools and their input schemas
  orb call <server> <tool> [json]  call a tool

  $ORB/context/<id>.md   the entries in your context     $ORB/archive/   entries folded or dropped
  $ORB/proc/<id>/        cmd, status, out, cost          $ORB/agents/<id>/   an agent's own state
  $ORB/watches  $ORB/rights  $ORB/meter`;

// What one agent run reports to the kernel.
// `usage` is null when the agent never started.
export type AgentRun = { text: string; failed: boolean; usage: Usage | null; cost: number | null; model: string };
export type AgentChoice = { model?: string; effort?: string };

// What the agent that runs in a task gives the kernel.
export type TaskHooks = {
  session: Session;
  // Null when the call may go ahead, or why it may not.
  approveMcp(server: string, tool: string, args: Record<string, unknown>, signal: AbortSignal): Promise<string | null>;
  // A message from the user waits for the agent.
  userWaiting(): boolean;
  // Entries left the context, so it is about this many tokens smaller.
  contextShrank(tokens: number): void;
  runAgent(
    task: Task,
    prompt: string,
    choice: AgentChoice,
    signal: AbortSignal,
    background: boolean,
    log: (line: string) => void,
  ): Promise<AgentRun>;
};

export type KernelHost = {
  core: Core;
  // The session of the agent the user talks to.
  session: Session;
  mcp: McpManager;
  // The user turned the sandbox off.
  unlimited(): boolean;
};

type Proc = {
  id: string;
  owner: Task;
  cmd: string;
  // The entry that started it.
  entry: number;
  dir: string;
  running(): boolean;
  kill(): void;
  // The task an agent runs in.
  task?: Task;
};

type Watch = { path: string; entry: number; stamp: string; text: string | null };
type Staged = { fold?: { after: number; result: string }; drop?: number[] };
type Reply = { code: number; out: string };
export type MeterStats = { turn: number; context: number; window: number; cost: number; ms: number };

const ok = (out: string): Reply => ({ code: 0, out });
const fail = (out: string): Reply => ({ code: 1, out: `orb: ${out}` });
const shellWord = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
const thousands = (tokens: number) => `${Math.round(tokens / 1000)}K`;

function write(file: string, text: string) {
  writeFileSync(file, text.endsWith("\n") ? text : `${text}\n`);
}

function blockText(block: Exclude<Message["content"], string>[number]): string {
  switch (block.type) {
    case "text":
      return block.text;
    case "image":
      return "[image]";
    case "tool_call":
      return `call ${block.name} ${JSON.stringify(block.input)}`;
    case "server_call":
      return `server call ${block.name} ${JSON.stringify(block.input)}`;
    case "tool_result": {
      const text = typeof block.content === "string" ? block.content : block.content.map(blockText).join("\n");
      return `result${block.isError ? " (failed)" : ""}:\n${text}`;
    }
    default:
      return "";
  }
}

// One message as the text of an entry file.
function messageText(message: Message) {
  const body = typeof message.content === "string" ? message.content : message.content.map(blockText).filter(Boolean);
  return `## ${message.role}\n\n${typeof body === "string" ? body : body.join("\n\n")}\n`;
}

// What tells one version of a file from the next, or "" when the file is missing.
function stampOf(path: string) {
  const stat = statSync(path, { throwIfNoEntry: false });
  return stat ? `${stat.mtimeMs}:${stat.size}:${stat.ino}` : "";
}

// A file's text, or null when it is missing, binary or large.
function watchedText(path: string) {
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > MAX_WATCHED_BYTES) return null;
  const text = readFileSync(path, "utf8");
  return text.includes("\0") ? null : text;
}

// "30s", "500ms", "2m" or "1h" in milliseconds, or null when the word isn't a time.
function duration(word: string) {
  const match = word.match(/^(\d+(?:\.\d+)?)(ms|s|m|h)$/);
  if (!match) return null;
  return Number(match[1]) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[match[2] as "ms" | "s" | "m" | "h"];
}

// Entry ids from words such as "12" and "14-18".
function idList(words: string[]) {
  const ids: number[] = [];
  for (const word of words.flatMap((item) => item.split(","))) {
    const match = word.match(/^(\d+)(?:-(\d+))?$/);
    if (!match) return null;
    for (let id = Number(match[1]); id <= Number(match[2] ?? match[1]); id++) ids.push(id);
  }
  return ids;
}

// The flags of `orb run`, and the words after them.
function runFlags(words: string[]) {
  const flags: Narrowing & AgentChoice & { bg?: boolean } = {};
  const rest: string[] = [];
  for (let index = 0; index < words.length; index++) {
    const word = words[index];
    const value = () => words[++index] ?? "";
    // A command's own flags start after its first word. An agent's task is one word, so flags may follow it.
    if (rest.length && rest[0] !== "agent") rest.push(word);
    else if (word === "--bg") flags.bg = true;
    else if (word === "--read-only") flags.readOnly = true;
    else if (word === "--write") flags.write = true;
    else if (word === "--no-net") flags.net = "none";
    else if (word === "--no-internet") flags.net ??= "loopback";
    else if (word === "--cwd") flags.cwd = value();
    else if (word === "--mcp") flags.mcp = [...(flags.mcp ?? []), value()];
    else if (word === "--budget") flags.budget = Number(value());
    else if (word === "--model") flags.model = value();
    else if (word === "--effort") flags.effort = value();
    else if (word === "--") {
      rest.push(...words.slice(index + 1));
      break;
    } else if (word.startsWith("--") && !rest.length) return `unknown flag ${word}`;
    else rest.push(word);
  }
  if (flags.budget !== undefined && !(flags.budget > 0)) return "--budget needs dollars, such as 0.50";
  return { flags, rest };
}

// One agent's place in the kernel: its rights, its socket and its state folder. The root task is
// the agent the user talks to. Every other task is a subagent.
export class Task {
  hooks!: TaskHooks;
  private watches = new Map<string, Watch>();
  private staged: Staged | null = null;
  private written = new Map<number, number>();
  // How many tool calls the current step made, and the entry it belongs to.
  private stepCalls = 0;
  entry = 0;
  // Dollars this task has spent, with its finished children.
  spent = 0;
  // The last entry the provider has cached, as far as the kernel can tell.
  cachedTo = 0;
  // The child that borrowed this task's right to write to its folder.
  lentTo: string | null = null;

  constructor(
    readonly kernel: Kernel,
    readonly id: string,
    readonly parent: Task | null,
    readonly rights: Rights,
    // The task's $ORB.
    readonly dir: string,
  ) {}

  get depth(): number {
    return this.parent ? this.parent.depth + 1 : 0;
  }

  // A subagent always runs in the sandbox. The root does unless the user turned it off.
  get limited() {
    return this.parent !== null;
  }

  private get socket() {
    return join(this.kernel.scratch, `${this.id}.sock`);
  }

  private sandboxPaths(socket: boolean): SandboxPaths {
    const { core } = this.kernel.host;
    const temp = join(this.kernel.scratch, `tmp-${this.id}`);
    const cache = join(core.paths.cache, Bun.hash(this.kernel.root.rights.cwd).toString(36));
    for (const folder of [temp, cache]) mkdirSync(folder, { recursive: true });
    return {
      temp,
      cache: realPath(cache),
      home: core.paths.home,
      readable: [this.kernel.root.dir, core.paths.skills, core.paths.shellSnapshot, core.paths.agents].map(realPath),
      sockets: this.kernel.scratch,
      socket: socket ? this.socket : null,
    };
  }

  // Starts a command for this task. With `rights`, the command gets those instead of the task's
  // own, and no socket, so it can't ask the kernel for anything.
  async start(command: string, options: { unsandboxed?: boolean; rights?: Rights } = {}): Promise<Running> {
    const narrowed = this.limited || options.rights !== undefined;
    if (narrowed && !SANDBOX_AVAILABLE)
      throw new Error("orbit has no sandbox on this platform, so it can't start a process with fewer rights.");
    if (this.limited && options.unsandboxed) throw new Error("This process can't leave its sandbox.");
    const sandboxed = SANDBOX_AVAILABLE && (narrowed || (!options.unsandboxed && !this.kernel.host.unlimited()));
    const rights = options.rights ?? this.rights;
    const own = options.rights === undefined;
    if (own) this.kernel.listen(this);
    const paths = sandboxed ? this.sandboxPaths(own) : null;
    const env = {
      ...(paths && sandboxEnv(paths)),
      ...(own && { ORB: this.dir, ORB_SOCK: this.socket }),
    };
    const profile = paths && seatbeltProfile(rights, paths);
    const running = await this.kernel.host.core.processes.start(command, rights.cwd, {
      env,
      path: this.kernel.bin,
      wrap: profile ? (argv) => ["/usr/bin/sandbox-exec", "-p", profile, ...argv] : undefined,
    });
    this.kernel.track(this, running);
    return running;
  }

  // Why the edit tool can't write this file for the task, or null.
  writeRefusal(file: string) {
    if (this.lentTo)
      return `the right to write here is lent to agent ${this.lentTo}. Wait for it, or stop it with orb kill ${this.lentTo}`;
    if (!this.limited && this.kernel.host.unlimited()) return null;
    return writeRefusal(this.rights, file, this.limited);
  }

  // The edit tool wrote this file, so its watch must not report the change.
  noteEdit(file: string) {
    const watch = this.watches.get(realPath(file));
    if (watch) Object.assign(watch, { stamp: stampOf(watch.path), text: watchedText(watch.path) });
  }

  // A step with this many tool calls begins. Its reply is the session's last message.
  beginStep(calls: number) {
    this.stepCalls = calls;
    this.staged = null;
    this.entry = this.hooks.session.entries.at(-1) ?? 0;
  }

  // Applies what the step staged, once its results are in the session. A fold or a drop only
  // applies when its command succeeded.
  endStep(succeeded: boolean) {
    const staged = this.staged;
    this.staged = null;
    if (!staged || !succeeded) return;
    const { session } = this.hooks;
    if (staged.fold) {
      const range = session.foldRange(staged.fold.after, session.messages.length - 2);
      if (!range) return;
      const users = range.removed.flatMap((message) => promptText(message) ?? steerText(message) ?? []);
      const active = [
        ...this.kernel
          .running(this)
          .filter((proc) => proc.entry >= range.first)
          .map((proc) => `proc/${proc.id}`),
        ...[...this.watches.values()]
          .filter((watch) => watch.entry >= range.first)
          .map((watch) => `watch ${watch.path}`),
      ];
      const head = `[folded entries ${range.first}-${range.last}. They are in ${join(this.dir, "archive")}.${active.length ? ` Still active: ${active.join(", ")}.` : ""}]`;
      const kept = users.length
        ? `\n\nUser messages from the folded entries:\n${users.map((text) => `- ${text}`).join("\n")}`
        : "";
      session.append({ t: "fold", after: staged.fold.after, result: `${head}\n${staged.fold.result}${kept}` });
      this.hooks.contextShrank(range.removed.reduce((sum, message) => sum + messageTokens(message), 0));
      this.cachedTo = Math.min(this.cachedTo, staged.fold.after);
    }
    if (staged.drop) {
      const entries = session.entries;
      const gone = new Set(staged.drop);
      const removed = session.messages.filter((_, at) => gone.has(entries[at]));
      session.append({ t: "drop", ids: staged.drop });
      this.hooks.contextShrank(removed.reduce((sum, message) => sum + messageTokens(message), 0));
      this.cachedTo = Math.min(this.cachedTo, Math.min(...staged.drop) - 1);
    }
  }

  // Writes one file per entry in the context, and moves the files of entries that left it to the archive.
  sync() {
    const { session } = this.hooks;
    const live = new Map<number, Message[]>();
    session.entries.forEach((id, at) => live.set(id, [...(live.get(id) ?? []), session.messages[at]]));
    const context = join(this.dir, "context");
    const archive = join(this.dir, "archive");
    for (const folder of [context, archive]) mkdirSync(folder, { recursive: true });
    for (const name of readdirSync(context)) {
      const id = Number.parseInt(name, 10);
      if (live.has(id)) continue;
      renameSync(join(context, name), join(archive, name));
      this.written.delete(id);
    }
    const last = session.entries.at(-1);
    for (const [id, messages] of live) {
      if (this.written.get(id) === messages.length && id !== last) continue;
      write(join(context, `${id}.md`), messages.map(messageText).join("\n"));
      this.written.set(id, messages.length);
    }
    const sandboxed = SANDBOX_AVAILABLE && (this.limited || !this.kernel.host.unlimited());
    write(join(this.dir, "rights"), describeRights(this.rights, sandboxed, this.limited));
  }

  // What changed in the watched files since the last report, for the next step.
  changes() {
    return [...this.watches.values()].flatMap((watch) => this.change(watch) ?? []);
  }

  private change(watch: Watch) {
    const stamp = stampOf(watch.path);
    if (stamp === watch.stamp) return null;
    const before = watch.text;
    const existed = watch.stamp !== "";
    watch.stamp = stamp;
    watch.text = watchedText(watch.path);
    const name = relative(this.rights.cwd, watch.path).startsWith("..")
      ? watch.path
      : relative(this.rights.cwd, watch.path);
    if (!stamp) return `watch ${name}: deleted`;
    const after = watch.text;
    if (after === null) return `watch ${name}: ${existed ? "changed" : "created"} (binary or large, no diff)`;
    if (after === before) return null;
    let body: string;
    if (!existed || before === null) body = after;
    else if (after.startsWith(before)) return this.note(`watch ${name}: appended`, after.slice(before.length));
    else {
      const old = join(this.kernel.scratch, `watch-${this.id}.old`);
      writeFileSync(old, before);
      const diff = Bun.spawnSync(["diff", "-u", "--label", `a/${name}`, "--label", `b/${name}`, old, watch.path]);
      rmSync(old, { force: true });
      body = diff.stdout.toString();
    }
    return this.note(`watch ${name}: ${existed ? "changed" : "created"}`, body);
  }

  // A report with its body, or with the start of a long body and the file that holds all of it.
  private note(head: string, body: string) {
    if (body.length <= MAX_NOTE_CHARS) return `${head}\n${body.trimEnd()}`;
    const folder = join(this.dir, "watch");
    mkdirSync(folder, { recursive: true });
    const file = join(folder, `${Date.now().toString(36)}.txt`);
    writeFileSync(file, body);
    return `${head}\n${body.slice(0, MAX_NOTE_CHARS).trimEnd()}\n[… ${body.length - MAX_NOTE_CHARS} more characters in ${file}]`;
  }

  // The one line the kernel adds after each step. It states facts and gives no advice.
  meter(stats: MeterStats) {
    const running = this.kernel.running(this).length;
    const minutes = Math.round(stats.ms / 60_000);
    const parts = [
      `turn ${stats.turn}, entry ${this.hooks.session.entries.at(-1) ?? 0}`,
      `context ${thousands(stats.context)}/${thousands(stats.window)}, cached to entry ${this.cachedTo}`,
      `$${stats.cost.toFixed(2)}`,
      minutes ? `${minutes}m` : `${Math.round(stats.ms / 1000)}s`,
      ...(running ? [`${running} running`] : []),
      ...(this.watches.size ? [`${this.watches.size} watching`] : []),
    ];
    const line = `[${parts.join(" | ")}]`;
    mkdirSync(this.dir, { recursive: true });
    write(join(this.dir, "meter"), line);
    return line;
  }

  // Answers one `orb` command. `cwd` is the folder the client ran in.
  async handle(argv: string[], cwd: string, signal: AbortSignal): Promise<Reply> {
    const [command, ...args] = argv;
    const path = (word: string) =>
      realPath(isAbsolute(word) ? word : resolve(cwd, word.replace(/^\$ORB(?=\/|$)/, this.dir)));
    switch (command) {
      case undefined:
      case "help":
      case "--help":
        return ok(HELP);
      case "context":
        return this.context(args);
      case "watch": {
        if (!args[0]) return fail("watch needs a path");
        const file = path(args[0]);
        this.watches.set(file, { path: file, entry: this.entry, stamp: stampOf(file), text: watchedText(file) });
        this.writeWatches();
        return ok(`watching ${file}`);
      }
      case "unwatch": {
        if (!this.watches.delete(path(args[0] ?? ""))) return fail(`no watch on ${args[0]}`);
        this.writeWatches();
        return ok(`stopped watching ${args[0]}`);
      }
      case "wait":
        return this.wait(args[0] ?? "", path, signal);
      case "run":
        return this.run(args, signal);
      case "kill": {
        const proc = this.kernel.proc(args[0] ?? "");
        if (!proc || !this.owns(proc)) return fail(`no process ${args[0]}`);
        proc.kill();
        return ok(`stopped ${proc.id}`);
      }
      case "call":
        return this.call(args, signal);
      default:
        return fail(`unknown command ${command}. Run orb help.`);
    }
  }

  private owns(proc: Proc) {
    for (let owner: Task | null = proc.owner; owner; owner = owner.parent) if (owner === this) return true;
    return false;
  }

  // Whether this task may read, write to or stop the process with this id.
  reaches(id: string) {
    const proc = this.kernel.proc(id);
    return proc !== undefined && this.owns(proc);
  }

  private writeWatches() {
    write(join(this.dir, "watches"), [...this.watches.keys()].join("\n"));
  }

  private context(args: string[]): Reply {
    const { session } = this.hooks;
    const [action, ...rest] = args;
    // Reading needs no command: the entries are files.
    if (action !== "fold" && action !== "drop")
      return fail(`context takes fold or drop. To read your context, list the files in ${join(this.dir, "context")}.`);
    // The command changes the entries its own step sits on, so nothing else may run beside it.
    if (this.stepCalls !== 1) return fail(`context ${action} must be the only tool call of its step`);
    if (action === "fold") {
      const after = Number(rest[0]);
      const result = rest.slice(1).join(" ").trim();
      if (!Number.isInteger(after) || !result) return fail("usage: orb context fold <id> <result>");
      const range = session.foldRange(after, session.messages.length - 1);
      if (!range) return fail(`there is nothing to fold after entry ${after}. This step is entry ${this.entry}.`);
      this.staged = { fold: { after, result } };
      return ok(`Entries ${range.first}-${range.last} fold into your result when this step ends.`);
    }
    const ids = idList(rest);
    if (!ids?.length) return fail("usage: orb context drop <ids>, such as 12 14-18");
    const drop = session.droppable(ids);
    if (!drop.length) return fail("none of these is a finished tool step in your context");
    this.staged = { drop };
    return ok(`Entries ${drop.join(", ")} leave your context when this step ends.`);
  }

  private async wait(target: string, path: (word: string) => string, signal: AbortSignal): Promise<Reply> {
    if (!target) return fail("wait needs a path or a time, such as 30s");
    const ms = duration(target);
    const file = ms === null ? path(target) : null;
    const watch = file && { path: file, entry: this.entry, stamp: stampOf(file), text: watchedText(file) };
    // A process that already ended will never change its status again.
    if (watch && /\/proc\/[^/]+\/status$/.test(watch.path) && watch.text && !watch.text.startsWith("running"))
      return ok(watch.text.trim());
    const deadline = ms === null ? Infinity : Date.now() + ms;
    while (Date.now() < deadline) {
      if (signal.aborted) return fail("the wait was stopped");
      if (this.hooks.userWaiting()) return ok("event: user_message");
      const report = watch && this.change(watch);
      if (report) return ok(report);
      await Bun.sleep(Math.min(POLL_MS, Math.max(0, deadline - Date.now())));
    }
    return ok(`${target} passed`);
  }

  private async run(args: string[], signal: AbortSignal): Promise<Reply> {
    const parsed = runFlags(args);
    if (typeof parsed === "string") return fail(parsed);
    const { flags, rest } = parsed;
    if (!rest.length) return fail("run needs a command, or agent and a task");
    if (rest[0] === "agent") return this.runAgent(rest.slice(1).join(" "), flags, signal);
    const rights = narrow(this.rights, flags, false, this.spent);
    if (typeof rights === "string") return fail(rights);
    const command = rest.length === 1 ? rest[0] : rest.map(shellWord).join(" ");
    let running: Running;
    try {
      running = await this.start(command, { rights });
    } catch (error) {
      return fail((error as Error).message);
    }
    const out = join(this.dir, "proc", running.id, "out");
    if (flags.bg) return ok(`started process ${running.id}. Its output is in ${out}`);
    signal.addEventListener("abort", () => kill(running), { once: true });
    await running.exited;
    const text = running.output.trimEnd() || "(no output)";
    const clipped =
      text.length > MAX_REPLY_CHARS ? `[… the start is in ${out}]\n${text.slice(-MAX_REPLY_CHARS)}` : text;
    return { code: running.exitCode ?? 1, out: clipped };
  }

  private async runAgent(prompt: string, flags: Narrowing & AgentChoice & { bg?: boolean }, signal: AbortSignal) {
    if (!prompt.trim()) return fail("run agent needs a task");
    if (this.depth + 1 > MAX_DEPTH) return fail(`agents can nest ${MAX_DEPTH} deep, and this one is at that depth`);
    if (this.kernel.agents() >= MAX_AGENTS) return fail(`${MAX_AGENTS} agents are running. Wait for one, or stop one.`);
    if (this.rights.budget !== null && this.spent >= this.rights.budget) return fail("this agent's budget is spent");
    const rights = narrow(this.rights, flags, true, this.spent);
    if (typeof rights === "string") return fail(rights);
    if (rights.write && rights.cwd === this.rights.cwd && this.lentTo)
      return fail(`agent ${this.lentTo} holds the right to write here. Give this one its own --cwd.`);
    const id = this.kernel.host.core.processes.newId();
    const child = new Task(this.kernel, id, this, rights, join(this.dir, "agents", id));
    const dir = join(this.dir, "proc", id);
    mkdirSync(dir, { recursive: true });
    const out = join(dir, "out");
    write(join(dir, "cmd"), `agent: ${prompt}`);
    write(join(dir, "status"), "running");
    writeFileSync(out, "");
    const controller = new AbortController();
    let state: "running" | "killed" | "done" = "running";
    // One agent writes to a folder at a time, so its edits and the parent's can't cross.
    const borrows = rights.write && rights.cwd === this.rights.cwd;
    if (borrows) this.lentTo = id;
    const proc: Proc = {
      id,
      owner: this,
      cmd: `agent: ${prompt}`,
      entry: this.entry,
      dir,
      task: child,
      running: () => state === "running",
      kill: () => {
        if (state !== "running") return;
        state = "killed";
        controller.abort();
        // The lock goes before the kill returns, so the parent's next edit never waits on it.
        if (borrows) this.lentTo = null;
        for (const started of this.kernel.running(child)) started.kill();
        write(join(dir, "status"), "killed");
      },
    };
    this.kernel.add(proc);
    const log = (line: string) => appendFileSync(out, `${line}\n`);
    const finished = this.hooks
      .runAgent(child, prompt, flags, controller.signal, flags.bg === true, log)
      .then(
        (run) => {
          this.kernel.spend(run);
          this.spent += run.cost ?? 0;
          write(join(dir, "cost"), run.cost === null ? "unknown" : run.cost.toFixed(4));
          appendFileSync(out, `\n${run.text}\n`);
          return run;
        },
        (error): AgentRun => {
          appendFileSync(out, `\nThe agent failed: ${(error as Error).message}\n`);
          return {
            text: `The agent failed: ${(error as Error).message}`,
            failed: true,
            usage: null,
            cost: 0,
            model: "",
          };
        },
      )
      .then((run) => {
        if (borrows && this.lentTo === id) this.lentTo = null;
        // What the agent started and left running now belongs to its parent.
        if (state === "running") this.kernel.adopt(child, this);
        if (state === "running") write(join(dir, "status"), `exited ${run.failed ? 1 : 0}`);
        state = state === "killed" ? "killed" : "done";
        this.kernel.close(child);
        return run;
      });
    if (flags.bg)
      return ok(`started agent ${id}. Its status is in ${join(dir, "status")} and its answer will be in ${out}`);
    signal.addEventListener("abort", () => proc.kill(), { once: true });
    const run = await finished;
    return { code: run.failed ? 1 : 0, out: run.text };
  }

  private async call(args: string[], signal: AbortSignal): Promise<Reply> {
    const { mcp } = this.kernel.host;
    const allowed = (server: string) => this.rights.mcp === "all" || this.rights.mcp.includes(server);
    const [server, tool, ...json] = args;
    await mcp.settle();
    if (!server) {
      const lines = [...mcp.servers.values()]
        .filter((state) => allowed(state.entry.name))
        .map((state) => `${state.entry.name}  ${state.status}${state.error ? `: ${state.error}` : ""}`);
      return ok(lines.join("\n") || "no MCP servers");
    }
    if (!allowed(server)) return fail(`this process has no right to call ${server}`);
    if (!tool) {
      const tools = mcp.tools().filter((item) => item.server === server);
      if (!tools.length) return fail(`${server} has no tools, or is not connected. Run orb call.`);
      return ok(
        tools
          .map((item) => `${item.name}\n  ${item.description}\n  input: ${JSON.stringify(item.inputSchema)}`)
          .join("\n\n"),
      );
    }
    let input: Record<string, unknown> = {};
    try {
      if (json.length) input = JSON.parse(json.join(" "));
    } catch {
      return fail("the arguments must be one JSON object");
    }
    const refusal = await this.hooks.approveMcp(server, tool, input, signal);
    if (refusal) return fail(refusal);
    try {
      const result = await mcp.call(server, tool, input, signal);
      const blocks = (result.content ?? []) as { type: string; text?: string; mimeType?: string }[];
      const text = blocks
        .map((block) =>
          block.type === "text" ? block.text : `[${block.type}${block.mimeType ? ` ${block.mimeType}` : ""}]`,
        )
        .join("\n");
      const structured = result.structuredContent ? `\n${JSON.stringify(result.structuredContent, null, 2)}` : "";
      return { code: result.isError === true ? 1 : 0, out: (text || "(no content)") + structured };
    } catch (error) {
      return fail((error as Error).message);
    }
  }
}

export class Kernel {
  readonly root: Task;
  private procs = new Map<string, Proc>();
  private listeners = new Map<Task, { stop(): void }>();
  private folder: string | null = null;

  constructor(readonly host: KernelHost) {
    const rights: Rights = { cwd: realPath(host.session.cwd), write: true, net: "internet", mcp: "all", budget: null };
    this.root = new Task(this, "0", null, rights, join(host.core.paths.run, host.session.id));
  }

  // A private folder for the sockets and each task's temp files. Socket paths must stay short.
  get scratch() {
    if (!this.folder) {
      this.folder = realPath(mkdtempSync(join(tmpdir(), "orb-")));
      chmodSync(this.folder, 0o700);
    }
    return this.folder;
  }

  // The folder that holds `orb`, for the PATH of every command.
  get bin() {
    const bin = join(this.root.dir, "bin");
    const file = join(bin, "orb");
    if (!existsSync(file)) {
      mkdirSync(bin, { recursive: true });
      // Run from source by bun, the client is a script. In a built executable, it is the
      // `orb` command of that executable.
      const fromSource = basename(process.execPath).startsWith("bun");
      const launch = fromSource ? [process.execPath, join(import.meta.dir, "client.ts")] : [process.execPath, "orb"];
      writeFileSync(file, `#!/bin/sh\nexec ${launch.map(shellWord).join(" ")} "$@"\n`, { mode: 0o755 });
    }
    return bin;
  }

  // Opens the task's socket. Each request is one line of JSON, and so is the reply.
  listen(task: Task) {
    if (this.listeners.has(task)) return;
    type State = { text: string; controller: AbortController; pending: Buffer | null };
    const socketPath = join(this.scratch, `${task.id}.sock`);
    const flush = (socket: Bun.Socket<State>) => {
      const { pending } = socket.data;
      if (!pending) return;
      const sent = socket.write(pending);
      if (sent < pending.length) socket.data.pending = pending.subarray(Math.max(0, sent));
      else {
        socket.data.pending = null;
        socket.end();
      }
    };
    const listener = Bun.listen<State>({
      unix: socketPath,
      socket: {
        open(socket) {
          socket.data = { text: "", controller: new AbortController(), pending: null };
        },
        data(socket, chunk) {
          socket.data.text += chunk.toString();
          const end = socket.data.text.indexOf("\n");
          if (end < 0) return;
          const line = socket.data.text.slice(0, end);
          socket.data.text = "";
          let request: { argv?: string[]; cwd?: string };
          try {
            request = JSON.parse(line);
          } catch {
            request = {};
          }
          const cwd = request.cwd ?? task.rights.cwd;
          task
            .handle(request.argv ?? [], cwd, socket.data.controller.signal)
            .catch((error): Reply => fail((error as Error).message))
            .then((reply) => {
              socket.data.pending = Buffer.from(`${JSON.stringify(reply)}\n`);
              flush(socket);
            });
        },
        drain: flush,
        // The client went away, such as when its command was stopped. Its request stops too.
        close(socket) {
          socket.data.controller.abort();
        },
        error() {},
      },
    });
    this.listeners.set(task, listener);
  }

  // Closes a task's socket when its agent ends.
  close(task: Task) {
    this.listeners.get(task)?.stop();
    this.listeners.delete(task);
  }

  // Closes every socket and removes the scratch folder. The host calls it when the session ends.
  shutdown() {
    for (const listener of this.listeners.values()) listener.stop();
    this.listeners.clear();
    if (this.folder) rmSync(this.folder, { recursive: true, force: true });
    this.folder = null;
  }

  add(proc: Proc) {
    this.procs.set(proc.id, proc);
  }

  proc(id: string) {
    return this.procs.get(id);
  }

  // The running processes a task started.
  running(task: Task) {
    return [...this.procs.values()].filter((proc) => proc.owner === task && proc.running());
  }

  agents() {
    return [...this.procs.values()].filter((proc) => proc.task && proc.running()).length;
  }

  adopt(from: Task, to: Task) {
    for (const proc of this.procs.values()) if (proc.owner === from) proc.owner = to;
  }

  // A command as a process: its files under the owner's $ORB/proc, written as it runs.
  track(owner: Task, running: Running) {
    const dir = join(owner.dir, "proc", running.id);
    mkdirSync(dir, { recursive: true });
    const out = join(dir, "out");
    write(join(dir, "cmd"), running.command);
    write(join(dir, "status"), running.exitCode === null ? "running" : `exited ${running.exitCode}`);
    writeFileSync(out, running.output);
    running.onOutput = (text) => appendFileSync(out, text);
    let killed = false;
    void running.exited.then(() => write(join(dir, "status"), killed ? "killed" : `exited ${running.exitCode}`));
    this.add({
      id: running.id,
      owner,
      cmd: running.command,
      entry: owner.entry,
      dir,
      running: () => running.exitCode === null,
      kill: () => {
        killed = running.exitCode === null;
        kill(running);
      },
    });
  }

  // A subagent's cost goes on the root session, whenever the agent ends.
  spend(run: AgentRun) {
    if (run.usage)
      this.host.session.append({ t: "spend", usage: run.usage, cost: run.cost, model: run.model, at: Date.now() });
  }
}
