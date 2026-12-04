// Runs a orbit command: reads settings, builds the core, and starts the command or the app.

import { existsSync } from "node:fs";
import { credential, HOSTS } from "./auth";
import { ORBIT_HOME, loadSettings, settingsWarnings, type OrbitSettings } from "./config";
import {
  Core,
  EFFORTS,
  latestSessionFile,
  McpManager,
  nameFormatProblem,
  pairEffort,
  PERMISSION_MODES,
  providerName,
  providerOf,
  realFolder,
  resolveModel,
  resolveSession,
  Session,
  sessionFile,
  sessionNamedIn,
  type Effort,
  type PermissionMode,
  type ProviderId,
  type SessionMeta,
} from "./core";
import type { Parsed } from "./main";

function fail(message: string): never {
  process.stderr.write(`orbit: ${message}\n`);
  process.exit(2);
}

function settingsFrom(flags: Parsed["flags"]): OrbitSettings {
  const overrides: Partial<OrbitSettings> = {};
  const envMode = process.env.ORBIT_PERMISSION_MODE;
  if (envMode && !PERMISSION_MODES.includes(envMode as PermissionMode))
    fail(`ORBIT_PERMISSION_MODE must be one of ${PERMISSION_MODES.join(", ")}`);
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
  if (matches.length === 0) fail(`no session named ${reference} or with that id. Run orbit -r to pick one.`);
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

// Runs every command but --version and help, which main.ts answers without loading this.
export async function run({ command, positional, flags }: Parsed) {
  const core = new Core({ home: ORBIT_HOME, credential });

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
    const provider = positional[0] ?? "anthropic";
    const providers = new Intl.ListFormat("en", { type: "disjunction" }).format(Object.keys(HOSTS));
    if (!Object.hasOwn(HOSTS, provider)) fail(`orbit ${command} takes ${providers}.`);
    const { login, logout } = await import("./commands/login");
    return command === "login" ? login(provider as ProviderId) : logout(provider as ProviderId);
  }

  if (command === "mcp") {
    const { mcpCommand } = await import("./commands/mcp");
    const manager = new McpManager(core, process.cwd());
    manager.startAll();
    await mcpCommand(positional, manager, (lines) => process.stdout.write(`${lines.join("\n")}\n`));
    await manager.closeAll();
    process.exit(0);
  }

  if (flags.name !== undefined) {
    if (command === "ask") fail("--name doesn't work with orbit ask.");
    if (flags.name === true) fail("--name needs a name.");
    if (flags.continue || flags.pick || flags.resume)
      fail("--name only works for a new session. Use /rename after resuming.");
    const problem = nameFormatProblem(String(flags.name));
    if (problem) fail(problem);
  }

  const settings = settingsFrom(flags);
  settings.model = resolveModel(settings.model);
  settings.effort = pairEffort(settings.model, settings.effort);

  const warnings = settingsWarnings();

  if (command === "ask") {
    for (const warning of warnings) process.stderr.write(`orbit: ${warning}\n`);
    const prompt = [positional.join(" "), await readStdin()].filter(Boolean).join("\n\n");
    if (!prompt) fail("orbit ask needs a prompt, as arguments or on stdin.");
    if (flags.resume !== undefined) fail("orbit ask starts a new session. Use orbit -r <id> to continue one.");
    const session = Session.create(core, process.cwd(), providerOf(settings.model));
    const { runAsk } = await import("./commands/ask");
    return runAsk(core, prompt, settings, session, flags.json === true);
  }

  if (!process.stdin.isTTY || !process.stdout.isTTY)
    fail("the interactive shell needs a terminal. Use `orbit ask` in scripts.");

  let session: Session | null = null;
  let resumed = false;
  if (typeof flags.resume === "string") {
    session = sessionByReference(core, flags.resume);
    resumed = true;
  } else if (flags.continue) {
    const file = latestSessionFile(core, process.cwd());
    session = file ? Session.load(core, file) : null;
    resumed = session !== null && !session.isEmpty;
    if (!session) process.stderr.write("orbit: no earlier session in this folder. Starting a new one.\n");
  }

  const { App } = await import("./app");
  if (flags.pick && !session) {
    // orbit -r with no id: pick first, then start.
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
  // A resumed session keeps its provider, so a model asked for by name must be one of its provider's.
  if (session && resumed && typeof flags.model === "string" && providerOf(settings.model) !== session.provider)
    fail(`this session runs on ${providerName(session.provider)}, and ${settings.model} isn't one of its models.`);
  session ??= Session.create(core, process.cwd(), providerOf(settings.model));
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
    benchReady: process.env.ORBIT_BENCH_READY === "1",
  });
  await app.start();
}
