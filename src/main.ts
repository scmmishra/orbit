#!/usr/bin/env bun
// orbit's entry point. It does as little as possible before the first paint:
// parse flags, and answer --version and help without loading anything else.
// Every other command loads cli.ts, which reads settings and hands off.

import { VERSION } from "./version";

const HELP = `orbit ${VERSION}: a coding agent for the terminal

Usage
  orbit [prompt]             start a session in this folder
  orbit -c                   continue the latest session in this folder
  orbit -r [id|name]         pick a session from this folder, or resume any one by id or name
  orbit ask [prompt]         one request; prompt from arguments or stdin
  orbit login | logout       save or remove Claude credentials
  orbit login openai         sign in with a ChatGPT plan; logout openai removes it
  orbit login google         sign in with a Google AI plan; needs ORBIT_GOOGLE_CLIENT_ID
  orbit mcp <command>        manage MCP servers (list, add, remove, login, ...)
  orbit config <command>     show or change settings (show, path, edit, set, unset)
  orbit upgrade              install the latest release
  orbit doctor               check credentials, settings, MCP servers and the terminal
  orbit usage                cost and cache use across sessions; --here for this folder, --since 30d

Options
  --model <id>               model for this run, such as sonnet, gpt-6.2-sol or gemini-4-neon
  --effort <level>           low, medium, high, xhigh or max
  --permission-mode <mode>   ask, auto or full-access
  --full-access              shorthand for --permission-mode full-access
  --name <name>              open the session with this name in this folder, or create it
  --json                     with ask: print a JSON result
  -v, --version              print the version
`;

export type Parsed = { command: string; positional: string[]; flags: Record<string, string | boolean> };

function parse(argv: string[]): Parsed {
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];
  const takesValue = new Set(["model", "effort", "permission-mode", "resume", "name", "since"]);
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    // `orbit mcp` and `orbit config` have their own arguments, such as `--project` and `--`. They reach them untouched.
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

async function main() {
  // `orb` is the kernel's client. A command inside a session runs it, with its own flags.
  if (process.argv[2] === "orb") return (await import("./core")).orb(process.argv.slice(3));
  const parsed = parse(process.argv.slice(2));
  if (parsed.flags.version || parsed.command === "version") return console.log(VERSION);
  if (parsed.flags.help || parsed.command === "help") return process.stdout.write(HELP);
  const { run } = await import("./cli");
  return run(parsed);
}

main().catch((error) => {
  process.stderr.write(`orbit: ${(error as Error)?.stack ?? error}\n`);
  process.exit(1);
});
