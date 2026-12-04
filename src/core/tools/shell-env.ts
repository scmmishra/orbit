import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { ensureDir } from "../fs";
import type { CorePaths } from "../host";

// Commands run in the user's shell with this launch's environment, plus the variables, aliases
// and functions their startup files add. Startup files run once. The result is cached until one
// changes, so a slow .zshrc doesn't slow every command.

const SHELL = process.env.SHELL || "/bin/sh";
const SHELL_NAME = basename(SHELL);
const MAX_SNAPSHOT_BYTES = 1_000_000;
const USER_STARTUP_FILES = [
  ".zshenv",
  ".zprofile",
  ".zshrc",
  ".zlogin",
  ".bash_profile",
  ".bash_login",
  ".bashrc",
  ".profile",
];
const SYSTEM_STARTUP_FILES = [
  "/etc/zshenv",
  "/etc/zprofile",
  "/etc/zshrc",
  "/etc/zlogin",
  "/etc/profile",
  "/etc/bashrc",
];
// Prints aliases and functions as shell code. Names starting with _ are completions. A name that
// is also a program stays out: Claude writes `grep` and `ls` for the standard tools, and an alias
// to rg or exa would quietly change their flags and output.
const DUMP_DEFINITIONS: Record<string, string> = {
  zsh: 'for name in ${(k)aliases}; do (( ${+commands[$name]} )) || alias -L -- "$name"; done; for name in ${(k)functions:#_*}; do (( ${+commands[$name]} )) || functions -- "$name"; done',
  bash: 'for name in $(compgen -a); do type -P "$name" >/dev/null || alias "$name"; done; for name in $(compgen -A function | grep -v \'^_\'); do type -P "$name" >/dev/null || declare -f "$name"; done',
};
// An alias takes effect on code parsed after it is defined, and `-c` parses its whole string at
// once. So the command goes through eval, which parses it after the snapshot has loaded.
const LOAD_DEFINITIONS: Record<string, (snapshot: string) => string> = {
  zsh: (snapshot) => `. ${shellCode(snapshot)} 2>/dev/null`,
  bash: (snapshot) => `shopt -s expand_aliases\n. ${shellCode(snapshot)} 2>/dev/null`,
};
// A change to any of these files means the cached result may be out of date. A file that one of
// them sources isn't covered, because finding those would mean running the shell.
function startupStamp(zdotdir?: string) {
  const folders = new Set([homedir(), process.env.ZDOTDIR, zdotdir].filter((folder) => folder !== undefined));
  const files = [
    ...[...folders].flatMap((folder) => USER_STARTUP_FILES.map((name) => join(folder, name))),
    ...SYSTEM_STARTUP_FILES,
  ];
  const stamps = files.map((file) => {
    if (!existsSync(file)) return "";
    const { mtimeMs, size } = statSync(file);
    return `${file}:${mtimeMs}:${size}`;
  });
  return stamps.join("|") + SHELL;
}

const shellCode = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

// `startup` is what the startup files give a shell from CAPTURE_BASE. What this launch inherited
// stays out of it, because the next launch can differ, such as with another AWS_PROFILE.
type ShellState = { startup: Record<string, string>; hasSnapshot: boolean };

const CAPTURE_KEEP = ["HOME", "USER", "LOGNAME", "SHELL", "TERM", "ZDOTDIR", "TMPDIR", "LANG"];
const CAPTURE_PATH = "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

// The same every launch, so the cached result doesn't depend on which launch filled it.
const captureBase = () => ({
  ...Object.fromEntries(CAPTURE_KEEP.flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : []))),
  PATH: CAPTURE_PATH,
});

// This launch wins. On PATH, its folders come first, then the ones the startup files add.
function commandEnv(startup: Record<string, string>) {
  const env = { ...startup, ...process.env } as Record<string, string>;
  const folders = [process.env.PATH, startup.PATH].flatMap((path) => path?.split(":") ?? []);
  env.PATH = [...new Set(folders)].join(":");
  return env;
}

// Where the captured state is cached, under the host's home.
type ShellFiles = Pick<CorePaths, "home" | "shellEnv" | "shellSnapshot">;

async function captureState(paths: ShellFiles): Promise<ShellState> {
  try {
    // orbit wrote this file itself, in the shape below.
    const cached = JSON.parse(readFileSync(paths.shellEnv, "utf8")) as Partial<ShellState> & { stamp?: string };
    if (
      cached.startup &&
      cached.stamp === startupStamp(cached.startup.ZDOTDIR) &&
      (!cached.hasSnapshot || existsSync(paths.shellSnapshot))
    ) {
      return { startup: cached.startup, hasSnapshot: Boolean(cached.hasSnapshot) };
    }
  } catch {}
  try {
    const marker = "__ORBIT_ENV__";
    const dump = DUMP_DEFINITIONS[SHELL_NAME];
    const proc = Bun.spawn([SHELL, "-ilc", `printf '${marker}'; env -0; printf '${marker}'; ${dump ?? ""}`], {
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
      env: captureBase(),
      // An interactive shell takes the terminal's foreground while it starts. Without its own
      // session it would do that to the host's terminal, and a key pressed then would suspend the host.
      detached: true,
    });
    const timer = setTimeout(() => proc.kill(), 10_000);
    const text = await new Response(proc.stdout).text();
    clearTimeout(timer);
    const [, body = "", definitions = ""] = text.split(marker);
    const startup: Record<string, string> = {};
    for (const entry of body.split("\0")) {
      const split = entry.indexOf("=");
      if (split > 0) startup[entry.slice(0, split)] = entry.slice(split + 1);
    }
    if (Object.keys(startup).length > 3) {
      ensureDir(paths.home);
      const hasSnapshot = Boolean(dump) && definitions.trim().length > 0 && definitions.length <= MAX_SNAPSHOT_BYTES;
      if (hasSnapshot) writeFileSync(paths.shellSnapshot, definitions, { mode: 0o600 });
      const stamp = startupStamp(startup.ZDOTDIR);
      writeFileSync(paths.shellEnv, JSON.stringify({ stamp, startup, hasSnapshot }), { mode: 0o600 });
      return { startup, hasSnapshot };
    }
  } catch {}
  return { startup: {}, hasSnapshot: false };
}

export class ShellEnv {
  private state: Promise<ShellState> | null = null;

  constructor(private paths: ShellFiles) {}

  // Starts capturing the shell environment in the background.
  warm() {
    return (this.state ??= captureState(this.paths));
  }

  // The shell, the script and the environment that run a command the way the user's shell would.
  async prepare(command: string) {
    const { startup, hasSnapshot } = await this.warm();
    const load = hasSnapshot ? LOAD_DEFINITIONS[SHELL_NAME]?.(this.paths.shellSnapshot) : undefined;
    return { shell: SHELL, script: load ? `${load}\neval ${shellCode(command)}` : command, env: commandEnv(startup) };
  }
}
