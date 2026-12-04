import type Anthropic from "@anthropic-ai/sdk";
import { join } from "node:path";
import { AnthropicProvider } from "./providers/anthropic";
import { SessionIndex } from "./sessions/session-index";
import { Processes } from "./tools/processes";
import { ShellEnv } from "./tools/shell-env";

// What a program that runs the core gives it.
export type CoreHost = {
  // The folder the core keeps its own files in: sessions, skills, MCP servers and their logins,
  // project approvals and caches.
  home: string;
  // The Anthropic client every model call uses. The host decides the credentials, and whether it
  // keeps one client or makes a new one each time.
  client(): Promise<Anthropic>;
};

// The files the core keeps under a host's home.
export function corePaths(home: string) {
  return {
    home,
    agents: join(home, "AGENTS.md"),
    skills: join(home, "skills"),
    sessions: join(home, "sessions"),
    sessionIndex: join(home, "sessions", "index.db"),
    mcp: join(home, "mcp.json"),
    approvals: join(home, "mcp-approvals.json"),
    mcpAuth: join(home, "mcp-auth"),
    shellEnv: join(home, "shell-env.json"),
    shellSnapshot: join(home, "shell-snapshot.sh"),
  };
}

export type CorePaths = ReturnType<typeof corePaths>;

// The core for one host: where its files are, and the state it keeps for that host. Every part
// that reads a file or keeps state takes one. Two hosts in one process share nothing.
// Building one reads no file, so a host can build it before its first paint.
export class Core {
  readonly paths: CorePaths;
  readonly provider: AnthropicProvider;
  readonly sessionIndex: SessionIndex;
  readonly shellEnv: ShellEnv;
  readonly processes: Processes;

  constructor(host: CoreHost) {
    this.paths = corePaths(host.home);
    this.provider = new AnthropicProvider(host.client);
    this.sessionIndex = new SessionIndex(this.paths.sessionIndex);
    this.shellEnv = new ShellEnv(this.paths);
    this.processes = new Processes(this.shellEnv);
  }
}
