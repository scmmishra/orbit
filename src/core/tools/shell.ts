import type { UserShell } from "./user-shell";
import { checkFields, fieldOf, type Tool } from "./types";

// Runs commands in a pseudo-terminal, through the user's shell. A command still running after its
// wait goes on in the background, and later calls read its output, write to it or stop it.

const IGNORE_HUP = "trap '' HUP";
const DEFAULT_WAIT_MS = 120_000;
const MAX_BUFFER = 2_000_000;
const DRAIN_MAX_TURNS = 40;
// How long commands get to stop on SIGTERM when clue exits.
const EXIT_GRACE_MS = 300;

type Running = {
  id: string;
  command: string;
  proc: Bun.Subprocess;
  terminal: Bun.Terminal;
  // True when background children outlived the shell, so its process group is still alive.
  orphaned: boolean;
  output: string;
  read: number;
  exitCode: number | null;
  exited: Promise<void>;
  startedAt: number;
};

const processes = new Map<string, Running>();
let nextId = 1;

// Terminal output, as plain text: no escape codes, and progress bars redrawn
// with carriage returns keep only their final state.
function plain(chunk: string) {
  return Bun.stripANSI(chunk)
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.slice(line.lastIndexOf("\r") + 1))
    .join("\n");
}

// Commands run in a real pseudo-terminal, so interactive programs and tools
// that check for a TTY behave as they do in the user's own shell.
//
// The Terminal is built here and passed in as an object. Bun's inline
// `terminal: { ... }` option makes every spawn wait about 16 ms for the PTY to
// close; a Terminal object costs 0.4 ms to build and spawns as fast as pipes.
async function start(userShell: UserShell, command: string, cwd: string): Promise<Running> {
  const { shell, script, env: shellEnv } = await userShell.prepare(command);
  const env = {
    ...shellEnv,
    AI_AGENT: "clue",
    PAGER: "cat",
    GIT_PAGER: "cat",
    NO_COLOR: "1",
    FORCE_COLOR: "0",
  };
  const decoder = new TextDecoder();
  const running = {
    id: String(nextId++),
    command,
    output: "",
    read: 0,
    exitCode: null,
    orphaned: false,
    startedAt: Date.now(),
  } as Running;
  const append = (text: string) => {
    running.output += text;
    if (running.output.length > MAX_BUFFER) {
      const cut = running.output.length - MAX_BUFFER;
      running.output = running.output.slice(cut);
      running.read = Math.max(0, running.read - cut);
    }
  };
  const terminal = new Bun.Terminal({
    cols: 160,
    rows: 48,
    data: (_terminal, data) => append(plain(decoder.decode(data, { stream: true }))),
  });
  running.terminal = terminal;
  try {
    // detached makes the command lead its own process group. Without it a PTY command
    // stays in clue's group, so stop could only kill the wrapper shell, not its children.
    // When the shell exits, the PTY sends SIGHUP to its group. bash and sh don't shield
    // background children from it, so `npm run dev &` would die with the shell. The trap
    // makes the children ignore SIGHUP. It has to run inside the user's shell: zsh restores
    // SIGHUP for its children when it starts with the signal already ignored. stop uses SIGTERM.
    running.proc = Bun.spawn([shell, "-c", `${IGNORE_HUP}\n${script}`], { cwd, env, terminal, detached: true });
  } catch (error) {
    terminal.close();
    running.output = (error as Error).message;
    running.exitCode = 127;
    running.exited = Promise.resolve();
    return running;
  }
  running.exited = running.proc.exited.then(async (code) => {
    running.exitCode = code ?? 1;
    // Output written just before exit can land a moment later. Wait until it stops
    // growing, up to a cap, since a background child may keep writing forever.
    let seen = -1;
    for (let turn = 0; turn < DRAIN_MAX_TURNS && running.output.length !== seen; turn++) {
      seen = running.output.length;
      await Bun.sleep(1);
    }
    // A child that outlives the shell, such as `server &`, keeps the PTY open until stopAllProcesses.
    running.orphaned = groupAlive(running.proc.pid);
    if (!running.orphaned) running.terminal.close();
  });
  processes.set(running.id, running);
  return running;
}

// True while any process of the command's group, including its background children, is alive.
function groupAlive(pid: number) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

// A finished command has nothing to stop, unless background children outlived its shell.
// Only then is the pid still ours: a group's id can't be reused while the group exists.
const stillRunning = (running: Running) =>
  running.exitCode === null || (running.orphaned && groupAlive(running.proc.pid));

function kill(running: Running) {
  if (!stillRunning(running)) return;
  // The command leads its own group (detached), so its pid is the group id.
  try {
    process.kill(-running.proc.pid, "SIGTERM");
  } catch {
    running.proc.kill("SIGTERM");
  }
  setTimeout(() => {
    if (running.exitCode !== null && !groupAlive(running.proc.pid)) return;
    try {
      process.kill(-running.proc.pid, "SIGKILL");
    } catch {
      running.proc.kill("SIGKILL");
    }
  }, 2000).unref();
}

// clue exits right after this, so no timer would be left to send SIGKILL.
export async function stopAllProcesses() {
  const all = [...processes.values()];
  all.forEach(kill);
  const alive = () => all.filter((running) => stillRunning(running) && groupAlive(running.proc.pid));
  const deadline = Date.now() + EXIT_GRACE_MS;
  while (alive().length && Date.now() < deadline) await Bun.sleep(10);
  for (const running of alive()) {
    try {
      process.kill(-running.proc.pid, "SIGKILL");
    } catch {}
  }
  for (const running of all) if (!running.terminal.closed) running.terminal.close();
}

// Resolves after `ms` or when the signal aborts. Call cancel() when done, so a
// finished command doesn't leave a long timer behind.
function waitFor(ms: number, signal: AbortSignal) {
  let timer: ReturnType<typeof setTimeout>;
  let onAbort = () => {};
  const promise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return {
    promise,
    cancel: () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    },
  };
}

// Waits for the process to exit, or for the timeout. True when it exited.
async function exitedWithin(running: Running, ms: number, signal: AbortSignal) {
  const timeout = waitFor(ms, signal);
  const exited = await Promise.race([running.exited.then(() => true), timeout.promise.then(() => false)]);
  timeout.cancel();
  return exited;
}

function takeOutput(running: Running) {
  const fresh = running.output.slice(running.read);
  running.read = running.output.length;
  return fresh;
}

function report(running: Running, fresh: string) {
  const status =
    running.exitCode === null
      ? `[Still running as process ${running.id}. Use action "interact" with id "${running.id}" to read more output or send input, or "stop" to end it.]`
      : `[Exit code ${running.exitCode}]`;
  return `${fresh.trimEnd() || "(no output)"}\n\n${status}`;
}

type ShellInput = {
  action?: "run" | "interact" | "stop";
  command?: string;
  id?: string;
  input?: string;
  wait_ms?: number;
};

export const shell: Tool<ShellInput> = {
  name: "shell",
  description: [
    "Run commands in the user's shell, in the project folder.",
    'action "run" (default) starts command and waits until it exits or wait_ms passes (default 120000).',
    "A command still running after wait_ms keeps running in the background: use a short wait_ms for dev servers and watchers.",
    'action "interact" reads new output from a running process and optionally writes input to its stdin.',
    'action "stop" ends a running process.',
    "Commands run in a pseudo-terminal, so interactive programs work; output comes back as plain text with no colors or pager.",
  ].join(" "),
  schema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["run", "interact", "stop"] },
      command: { type: "string", description: 'Command to run, for action "run".' },
      id: { type: "string", description: 'Process id from an earlier "run", for "interact" and "stop".' },
      input: { type: "string", description: 'Text to write to stdin, for "interact". Include "\\n" to press Enter.' },
      wait_ms: { type: "number", description: "How long to wait for output, in milliseconds." },
    },
    additionalProperties: false,
  },
  kind: "command",
  label: (input, done) => {
    if (input.action === "stop") return `${done ? "Stopped" : "Stopping"} process ${input.id}`;
    if (input.action === "interact") return `${done ? "Checked" : "Checking"} process ${input.id}`;
    return `${done ? "Ran" : "Running"} ${input.command ?? ""}`;
  },
  validate(input) {
    const error = checkFields(input, {
      action: "string?",
      command: "string?",
      id: "string?",
      input: "string?",
      wait_ms: "number?",
    });
    if (error) return error;
    // checkFields made action a string, when present.
    const action = String(fieldOf(input, "action") ?? "run");
    if (action === "run" && !fieldOf(input, "command")) return 'action "run" needs a command.';
    if (action !== "run" && !fieldOf(input, "id")) return `action "${action}" needs an id.`;
    return null;
  },
  async run(input, context) {
    const action = input.action ?? "run";
    if (action === "run") {
      context.undo.noteShell();
      const running = await start(context.core.shell, input.command!, context.cwd);
      const limit = Math.max(500, input.wait_ms ?? DEFAULT_WAIT_MS);
      const done = await exitedWithin(running, limit, context.signal);
      if (context.signal.aborted && !done) kill(running);
      const fresh = takeOutput(running);
      const failed = running.exitCode !== null && running.exitCode !== 0;
      return {
        content: report(running, fresh),
        full: `$ ${running.command}\n${running.output}`,
        isError: failed,
        note: running.exitCode === null ? `running as ${running.id}` : failed ? `exit ${running.exitCode}` : undefined,
      };
    }
    const running = processes.get(input.id!);
    if (!running) return { content: `No process with id ${input.id}.`, isError: true };
    if (action === "stop") {
      kill(running);
      await exitedWithin(running, 3000, context.signal);
      return { content: report(running, takeOutput(running)) };
    }
    if (input.input && running.exitCode === null) running.terminal.write(input.input);
    await exitedWithin(running, Math.max(100, input.wait_ms ?? 1500), context.signal);
    return { content: report(running, takeOutput(running)) };
  },
};
