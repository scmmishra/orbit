import { kill, type Running } from "./processes";
import { join } from "node:path";
import { checkFields, clip, fieldOf, type Tool, type ToolContext } from "./types";

// Runs commands in a pseudo-terminal, through the user's shell. A command still running after its
// wait goes on in the background, and later calls read its output, write to it or stop it. The
// kernel starts each command, so it runs with the calling agent's rights.

const DEFAULT_WAIT_MS = 120_000;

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

// The new output, with the file that holds all of it when the output is long or still growing.
function report(running: Running, fresh: string, context: ToolContext) {
  const out = join(context.task.dir, "proc", running.id, "out");
  const status =
    running.exitCode === null
      ? `[Still running as process ${running.id}. Its output goes to ${out}. Use action "interact" with id "${running.id}" to send input, or "stop" to end it.]`
      : `[Exit code ${running.exitCode}]`;
  return `${clip(fresh.trimEnd() || "(no output)", `All of it is in ${out}`)}\n\n${status}`;
}

type ShellInput = {
  action?: "run" | "interact" | "stop";
  command?: string;
  id?: string;
  input?: string;
  wait_ms?: number;
  unsandboxed?: boolean;
};

export const shell: Tool<ShellInput> = {
  name: "shell",
  description: [
    "Run commands in the user's shell, in the working folder.",
    "A command runs in a sandbox: it can write only the working folder and its temp folder, and it can't read credential files.",
    "Set unsandboxed to run a command that needs more, such as a push or an install outside the project. The user approves it first.",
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
      unsandboxed: { type: "boolean", description: 'Run outside the sandbox, for action "run".' },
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
      unsandboxed: "boolean?",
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
      const running = await context.task.start(input.command!, { unsandboxed: input.unsandboxed });
      const limit = Math.max(500, input.wait_ms ?? DEFAULT_WAIT_MS);
      const done = await exitedWithin(running, limit, context.signal);
      if (context.signal.aborted && !done) kill(running);
      const fresh = takeOutput(running);
      const failed = running.exitCode !== null && running.exitCode !== 0;
      return {
        content: report(running, fresh, context),
        full: `$ ${running.command}\n${running.output}`,
        isError: failed,
        note: running.exitCode === null ? `running as ${running.id}` : failed ? `exit ${running.exitCode}` : undefined,
      };
    }
    // A process belongs to the agent that started it, or to one of that agent's subagents.
    const running = context.task.reaches(input.id!) ? context.core.processes.get(input.id!) : undefined;
    if (!running) return { content: `No process with id ${input.id}.`, isError: true };
    if (action === "stop") {
      kill(running);
      await exitedWithin(running, 3000, context.signal);
      return { content: report(running, takeOutput(running), context) };
    }
    if (input.input && running.exitCode === null) running.terminal.write(input.input);
    await exitedWithin(running, Math.max(100, input.wait_ms ?? 1500), context.signal);
    return { content: report(running, takeOutput(running), context) };
  },
};
