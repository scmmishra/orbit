import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

// What a process may do. A child gets its parent's rights or fewer, never more. The operating
// system's sandbox enforces them for commands, and the kernel enforces them for its own work.

// Only macOS has a sandbox so far, through Seatbelt. Elsewhere a command runs as the user, so
// each one meets the permission mode instead.
export const SANDBOX_AVAILABLE = process.platform === "darwin";

const NETS = ["none", "loopback", "internet"] as const;
export type Net = (typeof NETS)[number];

export type Rights = {
  // The folder the process works in, and the only one it may write to.
  cwd: string;
  write: boolean;
  net: Net;
  // The MCP servers it may call.
  mcp: "all" | string[];
  // Dollars it may spend, or null for no limit.
  budget: number | null;
};

export type Narrowing = {
  cwd?: string;
  readOnly?: boolean;
  write?: boolean;
  net?: Net;
  mcp?: string[];
  budget?: number;
};

export function inside(folder: string, path: string) {
  const rel = relative(folder, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

// A path with its symlinks resolved, as far as it exists. The sandbox checks real paths.
export function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(realPath(parent), path.slice(parent.length + 1));
  }
}

// A child's rights: each one is the stricter of the parent's and what the flags ask for. An
// agent starts read-only and without MCP servers, and a command starts with its parent's rights.
// `spent` is what the parent has spent of its own budget.
export function narrow(parent: Rights, flags: Narrowing, agent: boolean, spent = 0): Rights | string {
  const cwd = flags.cwd ? realPath(resolve(parent.cwd, flags.cwd)) : parent.cwd;
  if (flags.cwd && !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) return `No folder at ${flags.cwd}.`;
  const write = parent.write && (agent ? flags.write === true : !flags.readOnly);
  if (write && !inside(parent.cwd, cwd))
    return `--cwd ${flags.cwd} is outside ${parent.cwd}, so the process can't write there.`;
  const left = parent.budget === null ? null : Math.max(0, parent.budget - spent);
  const asked = flags.budget ?? null;
  return {
    cwd,
    write,
    net: NETS[Math.min(NETS.indexOf(parent.net), NETS.indexOf(flags.net ?? "internet"))],
    mcp: agent ? (flags.mcp ?? []).filter((name) => parent.mcp === "all" || parent.mcp.includes(name)) : [],
    budget: left === null ? asked : asked === null ? left : Math.min(left, asked),
  };
}

// Files that hold credentials. A command prints what it reads into the context, and the context
// can leave the machine later, so a sandboxed process can't read these.
const SECRET_PATHS = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".config/gh",
  ".netrc",
  ".docker/config.json",
  "Library/Keychains",
];

// Git folders that run or configure commands outside the sandbox later. No diff shows a change
// to them, so no process may write them.
const gitGuards = (gitDir: string) => [
  `(subpath ${quote(join(gitDir, "hooks"))})`,
  `(literal ${quote(join(gitDir, "config"))})`,
];

const quote = (path: string) => `"${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

// The rights as the text of $ORB/rights, with the sandbox's own rules, so a process can read why
// a write or a read was refused. `limited` is a subagent, which can never leave the sandbox.
export function describeRights(rights: Rights, sandboxed: boolean, limited: boolean) {
  const lines = [
    `cwd: ${rights.cwd}`,
    `write: ${rights.write ? "allow" : "deny"}`,
    `net: ${rights.net}`,
    `mcp: ${rights.mcp === "all" ? "all" : rights.mcp.join(", ") || "none"}`,
    `budget: ${rights.budget === null ? "none" : `$${rights.budget.toFixed(2)}`}`,
    `sandbox: ${sandboxed ? "on" : "off"}`,
  ];
  if (!sandboxed) return lines.join("\n");
  const writable = rights.write ? `${rights.cwd}, $TMPDIR and the package caches` : "$TMPDIR";
  return [
    ...lines,
    `write allowed in: ${writable}`,
    "write denied in: .git/hooks and .git/config, because git runs them outside the sandbox",
    `read denied in: ${SECRET_PATHS.map((path) => `~/${path}`).join(", ")} and orbit's own home`,
    `outside the sandbox: ${limited ? "never" : "a shell call with unsandboxed, after the user approves it"}`,
  ].join("\n");
}

// The main repository's .git folder when `cwd` is a git worktree, where .git is a file.
function worktreeGitDir(cwd: string) {
  try {
    const file = join(cwd, ".git");
    if (!statSync(file).isFile()) return null;
    const gitDir = readFileSync(file, "utf8").match(/^gitdir: (.+)$/m)?.[1];
    // <main>/.git/worktrees/<name>
    return gitDir ? realPath(resolve(cwd, gitDir, "..", "..")) : null;
  } catch {
    return null;
  }
}

export type SandboxPaths = {
  // The process's own temp folder.
  temp: string;
  // The project's cache folder, for package managers and compilers.
  cache: string;
  // orbit's home, which holds credentials and sessions.
  home: string;
  // What a process may read in orbit's home: its state folder, skills and the shell snapshot.
  readable: string[];
  // The folder that holds every kernel socket, and the one socket this process may reach.
  sockets: string;
  socket: string | null;
};

// A Seatbelt profile for these rights. A later rule wins over an earlier one.
export function seatbeltProfile(rights: Rights, paths: SandboxPaths) {
  const home = homedir();
  const lines = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    `(allow file-write* (subpath "/dev") (subpath ${quote(paths.temp)}))`,
  ];
  if (rights.write) {
    const mainGit = worktreeGitDir(rights.cwd);
    lines.push(`(allow file-write* (subpath ${quote(rights.cwd)}) (subpath ${quote(paths.cache)}))`);
    if (mainGit) lines.push(`(allow file-write* (subpath ${quote(mainGit)}))`);
    const guards = [join(rights.cwd, ".git"), ...(mainGit ? [mainGit] : [])].flatMap(gitGuards);
    lines.push(`(deny file-write* ${guards.join(" ")})`);
  }
  const secrets = [...SECRET_PATHS.map((path) => join(home, path)), paths.home].filter(existsSync).map(realPath);
  if (secrets.length) lines.push(`(deny file-read* ${secrets.map((path) => `(subpath ${quote(path)})`).join(" ")})`);
  const readable = [paths.cache, ...paths.readable].map((path) => `(subpath ${quote(path)})`);
  lines.push(`(allow file-read* ${readable.join(" ")})`);
  if (rights.net !== "internet") lines.push("(deny network*)");
  if (rights.net === "loopback") lines.push('(allow network* (local ip "localhost:*") (remote ip "localhost:*"))');
  // A process reaches the kernel only through its own socket, so it can't act with another's rights.
  lines.push(`(deny network-outbound (remote unix-socket (subpath ${quote(paths.sockets)})))`);
  if (paths.socket) lines.push(`(allow network-outbound (remote unix-socket (path-literal ${quote(paths.socket)})))`);
  return lines.join("\n");
}

// Where a sandboxed process keeps temp files and caches, since it can't write the usual folders.
export function sandboxEnv(paths: SandboxPaths) {
  return {
    TMPDIR: paths.temp,
    // zsh writes here-documents to a temp file under this prefix.
    TMPPREFIX: join(paths.temp, "zsh"),
    XDG_CACHE_HOME: paths.cache,
    BUN_INSTALL_CACHE_DIR: join(paths.cache, "bun"),
    npm_config_cache: join(paths.cache, "npm"),
    YARN_CACHE_FOLDER: join(paths.cache, "yarn"),
    PIP_CACHE_DIR: join(paths.cache, "pip"),
    UV_CACHE_DIR: join(paths.cache, "uv"),
    GOCACHE: join(paths.cache, "go"),
  };
}

// Why this file can't be written with these rights, or null. The kernel writes files for the edit
// tool outside the sandbox, so it applies the sandbox's rules itself, on the real path.
// Known gap: a command can swap a symlink in between this check and the write.
export function writeRefusal(rights: Rights, file: string, limited: boolean) {
  const real = realPath(file);
  if (limited && !rights.write) return "this process is read-only";
  if (limited && !inside(rights.cwd, real)) return `it is outside ${rights.cwd}`;
  const git = join(realPath(rights.cwd), ".git");
  if (inside(join(git, "hooks"), real) || real === join(git, "config")) return "git runs it outside the sandbox";
  return null;
}
