import type { ShellEnv } from "./shell-env";

// The commands one host started, each in its own pseudo-terminal. A command still running after
// its wait stays here, so a later call can read its output, write to it or stop it. Every agent
// of the host shares them, so a subagent's dev server outlives the subagent.

const IGNORE_HUP = "trap '' HUP";
const MAX_BUFFER = 2_000_000;
const DRAIN_MAX_TURNS = 40;
// How long commands get to stop on SIGTERM when the host exits.
const EXIT_GRACE_MS = 300;

export type Running = {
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
  // Gets each piece of output as it arrives.
  onOutput?: (text: string) => void;
};

export type StartOptions = {
  // Variables to add to the command's environment.
  env?: Record<string, string>;
  // A folder to put first on the command's PATH.
  path?: string;
  // Changes the program and arguments that run the command, such as to run them in a sandbox.
  wrap?: (argv: string[]) => string[];
};

// Terminal output, as plain text: no escape codes, and progress bars redrawn
// with carriage returns keep only their final state.
function plain(chunk: string) {
  return Bun.stripANSI(chunk)
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.slice(line.lastIndexOf("\r") + 1))
    .join("\n");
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

export function kill(running: Running) {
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

export class Processes {
  private running = new Map<string, Running>();
  private nextId = 1;

  constructor(private shellEnv: ShellEnv) {}

  // Commands run in a real pseudo-terminal, so interactive programs and tools
  // that check for a TTY behave as they do in the user's own shell.
  //
  // The Terminal is built here and passed in as an object. Bun's inline
  // `terminal: { ... }` option makes every spawn wait about 16 ms for the PTY to
  // close; a Terminal object costs 0.4 ms to build and spawns as fast as pipes.
  async start(command: string, cwd: string, options: StartOptions = {}): Promise<Running> {
    const { shell, script, env: userEnv } = await this.shellEnv.prepare(command);
    const env = {
      ...userEnv,
      ...options.env,
      ...(options.path && { PATH: `${options.path}:${userEnv.PATH ?? ""}` }),
      AI_AGENT: "orbit",
      PAGER: "cat",
      GIT_PAGER: "cat",
      NO_COLOR: "1",
      FORCE_COLOR: "0",
    };
    const decoder = new TextDecoder();
    const running = {
      id: this.newId(),
      command,
      output: "",
      read: 0,
      exitCode: null,
      orphaned: false,
      startedAt: Date.now(),
    } as Running;
    const append = (text: string) => {
      running.onOutput?.(text);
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
      // stays in the host's group, so stop could only kill the wrapper shell, not its children.
      // When the shell exits, the PTY sends SIGHUP to its group. bash and sh don't shield
      // background children from it, so `npm run dev &` would die with the shell. The trap
      // makes the children ignore SIGHUP. It has to run inside the user's shell: zsh restores
      // SIGHUP for its children when it starts with the signal already ignored. stop uses SIGTERM.
      const argv = [shell, "-c", `${IGNORE_HUP}\n${script}`];
      running.proc = Bun.spawn(options.wrap?.(argv) ?? argv, { cwd, env, terminal, detached: true });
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
      // A child that outlives the shell, such as `server &`, keeps the PTY open until stopAll.
      running.orphaned = groupAlive(running.proc.pid);
      if (!running.orphaned) running.terminal.close();
    });
    this.running.set(running.id, running);
    return running;
  }

  get(id: string) {
    return this.running.get(id);
  }

  // An id for something that isn't a command but sits beside them, such as an agent.
  newId() {
    return String(this.nextId++);
  }

  // The host exits right after this, so no timer would be left to send SIGKILL.
  async stopAll() {
    const all = [...this.running.values()];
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
}
