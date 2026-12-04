#!/usr/bin/env bun
// clue's entry point. It does as little as possible before the first paint:
// parse flags, read settings, and hand off. Everything slow loads afterwards.

import { existsSync } from "node:fs";
import { getClient } from "./client";
import { CLUE_HOME, loadSettings, settingsWarnings, type ClueSettings } from "./config";
import { Core } from "./core/host";
import { EFFORTS, PERMISSION_MODES, type Effort, type PermissionMode } from "./core/settings";
import { VERSION } from "./core/version";
import {
  latestSessionFile,
  nameFormatProblem,
  realFolder,
  resolveSession,
  sessionFile,
  sessionNamedIn,
} from "./core/sessions/lookup";
import { Session } from "./core/sessions/session";
import type { SessionMeta } from "./core/sessions/session-index";

const HELP = `clue ${VERSION}: a coding agent for the terminal

Usage
  clue [prompt]              start a session in this folder
  clue -c                    continue the latest session in this folder
  clue -r [id|name]          pick a session from this folder, or resume any one by id or name
  clue ask [prompt]          one request; prompt from arguments or stdin
  clue login | logout        save or remove Claude credentials
  clue mcp <command>         manage MCP servers (list, add, remove, login, ...)
  clue config <command>      show or change settings (show, path, edit, set, unset)
  clue upgrade               install the latest release
  clue doctor                check credentials, settings, MCP servers and the terminal
  clue usage                 cost and cache use across sessions; --here for this folder, --since 30d

Options
  --model <id>               model for this run, such as sonnet or claude-opus-5-5
  --effort <level>           low, medium, high, xhigh or max
  --permission-mode <mode>   ask, auto or full-access
  --full-access              shorthand for --permission-mode full-access
  --name <name>              open the session with this name in this folder, or create it
  --json                     with ask: print a JSON result
  -v, --version              print the version
`;

type Parsed = { command: string; positional: string[]; flags: Record<string, string | boolean> };

function parse(argv: string[]): Parsed {
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];
  const takesValue = new Set(["model", "effort", "permission-mode", "resume", "name", "since"]);
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    // `clue mcp` and `clue config` have their own arguments, such as `--project` and `--`. They reach them untouched.
    if ((arg === "mcp" || arg === "config") && positional.length === 0) {
      positional.push(...argv.slice(index));
      break;
    }
    if (arg === "--") {
      positional.push(...argv.slice(index + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const [name, inline] = arg.slice(2).split("=", 2);
      if (inline !== undefined) flags[name] = inline;
      else if (takesValue.has(name) && argv[index + 1] && !argv[index + 1].startsWith("-")) flags[name] = argv[++index];
      else flags[name] = true;
    } else if (arg === "-c") flags.continue = true;
    else if (arg === "-r") {
      flags.pick = true;
      if (argv[index + 1] && !argv[index + 1].startsWith("-")) flags.resume = argv[++index];
    } else if (arg === "-v") flags.version = true;
    else if (arg === "-h") flags.help = true;
    else positional.push(arg);
  }
  const commands = new Set([
    "ask",
    "login",
    "logout",
    "mcp",
    "config",
    "upgrade",
    "doctor",
    "usage",
    "help",
    "version",
  ]);
  const command = positional[0] && commands.has(positional[0]) ? positional.shift()! : "";
  return { command, positional, flags };
}

function fail(message: string): never {
  process.stderr.write(`clue: ${message}\n`);
  process.exit(2);
}

function settingsFrom(flags: Parsed["flags"]): ClueSettings {
  const overrides: Partial<ClueSettings> = {};
  const envMode = process.env.CLUE_PERMISSION_MODE;
  if (envMode && !PERMISSION_MODES.includes(envMode as PermissionMode))
    fail(`CLUE_PERMISSION_MODE must be one of ${PERMISSION_MODES.join(", ")}`);
  if (typeof flags.model === "string") overrides.model = flags.model;
  if (typeof flags.effort === "string") {
    if (!EFFORTS.includes(flags.effort as Effort)) fail(`--effort must be one of ${EFFORTS.join(", ")}`);
    overrides.effort = flags.effort as Effort;
  }
  if (typeof flags["permission-mode"] === "string") {
    if (!PERMISSION_MODES.includes(flags["permission-mode"] as PermissionMode))
      fail(`--permission-mode must be one of ${PERMISSION_MODES.join(", ")}`);
    overrides.permission_mode = flags["permission-mode"] as PermissionMode;
  }
  if (flags["full-access"]) overrides.permission_mode = "full-access";
  return loadSettings(overrides);
}

// Loads a session by id or name, for a person at the prompt.
function sessionByReference(core: Core, reference: string): Session {
  const matches = resolveSession(core, reference, realFolder(process.cwd()));
  if (matches.length === 0) fail(`no session named ${reference} or with that id. Run clue -r to pick one.`);
  if (matches.length > 1)
    fail(
      `several sessions are named ${reference}. Resume one by id:\n${matches.map((meta) => `  ${meta.id}  ${meta.cwd}`).join("\n")}`,
    );
  return openSession(core, matches[0]);
}

// A session runs in its own folder, wherever it was resumed from.
function openSession(core: Core, meta: SessionMeta): Session {
  if (!existsSync(meta.cwd)) fail(`session ${meta.id} belongs to ${meta.cwd}, which no longer exists.`);
  const session = Session.load(core, sessionFile(core, meta));
  if (!session) fail(`session ${meta.id} could not be read.`);
  return session;
}

async function readStdin() {
  if (process.stdin.isTTY) return "";
  return (await Bun.stdin.text()).trim();
}

async function main() {
  const { command, positional, flags } = parse(process.argv.slice(2));
  if (flags.version || command === "version") return console.log(VERSION);
  if (flags.help || command === "help") return process.stdout.write(HELP);
  const core = new Core({ home: CLUE_HOME, client: getClient });

  if (command === "config") {
    const { runConfig } = await import("./commands/config");
    return runConfig(positional);
  }

  if (command === "upgrade") {
    const { upgrade } = await import("./commands/upgrade");
    return upgrade();
  }

  if (command === "doctor") {
    const { doctor } = await import("./commands/doctor");
    return doctor(core);
  }

  if (command === "usage") {
    const { runUsage } = await import("./commands/usage");
    const result = runUsage(core, flags, realFolder(process.cwd()));
    if ("error" in result) fail(result.error!);
    const text = `${result.lines.join("\n")}\n`;
    // A report piped to a file or a pager reads better without color codes.
    return process.stdout.write(process.stdout.isTTY ? text : Bun.stripANSI(text));
  }

  if (command === "login" || command === "logout") {
    const { login, logout } = await import("./commands/login");
    return command === "login" ? login() : logout();
  }

  if (command === "mcp") {
    const [{ mcpCommand }, { McpManager }] = await Promise.all([
      import("./commands/mcp"),
      import("./core/mcp/manager"),
    ]);
    const manager = new McpManager(core, process.cwd());
    manager.startAll();
    await mcpCommand(positional, manager, (lines) => process.stdout.write(`${lines.join("\n")}\n`));
    await manager.closeAll();
    process.exit(0);
  }

  if (flags.name !== undefined) {
    if (command === "ask") fail("--name doesn't work with clue ask.");
    if (flags.name === true) fail("--name needs a name.");
    if (flags.continue || flags.pick || flags.resume)
      fail("--name only works for a new session. Use /rename after resuming.");
    const problem = nameFormatProblem(String(flags.name));
    if (problem) fail(problem);
  }

  const settings = settingsFrom(flags);
  const { pairEffort, resolveModel } = await import("./core/agent/models");
  settings.model = resolveModel(settings.model);
  settings.effort = pairEffort(settings.model, settings.effort);

  const warnings = settingsWarnings();

  if (command === "ask") {
    for (const warning of warnings) process.stderr.write(`clue: ${warning}\n`);
    const prompt = [positional.join(" "), await readStdin()].filter(Boolean).join("\n\n");
    if (!prompt) fail("clue ask needs a prompt, as arguments or on stdin.");
    if (flags.resume !== undefined) fail("clue ask starts a new session. Use clue -r <id> to continue one.");
    const session = Session.create(core, process.cwd());
    const { runAsk } = await import("./commands/ask");
    return runAsk(core, prompt, settings, session, flags.json === true);
  }

  if (!process.stdin.isTTY || !process.stdout.isTTY)
    fail("the interactive shell needs a terminal. Use `clue ask` in scripts.");

  let session: Session | null = null;
  let resumed = false;
  if (typeof flags.resume === "string") {
    session = sessionByReference(core, flags.resume);
    resumed = true;
  } else if (flags.continue) {
    const file = latestSessionFile(core, process.cwd());
    session = file ? Session.load(core, file) : null;
    resumed = session !== null && !session.isEmpty;
    if (!session) process.stderr.write("clue: no earlier session in this folder. Starting a new one.\n");
  }

  const { App } = await import("./app");
  if (flags.pick && !session) {
    // clue -r with no id: pick first, then start.
    const [{ Screen, Keyboard }, { pickSession }] = await Promise.all([import("./ui/screen"), import("./ui/picker")]);
    const screen = new Screen();
    const keyboard = new Keyboard();
    keyboard.start();
    const choice = await pickSession(core, screen, keyboard, process.cwd());
    keyboard.stop();
    if (!choice) process.exit(0);
    session = openSession(core, choice);
    resumed = true;
  }
  const name = typeof flags.name === "string" ? flags.name : null;
  const existing = name ? sessionNamedIn(core, realFolder(process.cwd()), name) : null;
  if (existing) {
    session = openSession(core, existing);
    resumed = true;
  }
  session ??= Session.create(core, process.cwd());
  if (name && !existing) session.rename(name);
  if (session.cwd !== process.cwd()) process.chdir(session.cwd);
  const prompt = positional.join(" ");
  const app = new App({
    core,
    settings,
    session,
    resumed,
    // An existing named session already had its first prompt, so a repeat of the command must not run it again.
    prompt: existing ? undefined : prompt,
    droppedPrompt: Boolean(existing && prompt),
    warnings,
    benchReady: process.env.CLUE_BENCH_READY === "1",
  });
  await app.start();
}

main().catch((error) => {
  process.stderr.write(`clue: ${(error as Error)?.stack ?? error}\n`);
  process.exit(1);
});
