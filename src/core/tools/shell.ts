import { kill, type Running } from "./processes";
import { checkFields, fieldOf, type Tool } from "./types";

// Runs commands in a pseudo-terminal, through the user's shell. A command still running after its
// wait goes on in the background, and later calls read its output, write to it or stop it.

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
      const running = await context.core.processes.start(input.command!, context.cwd);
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
    const running = context.core.processes.get(input.id!);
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
