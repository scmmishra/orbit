import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { isObject, type JsonObject } from "../fs";
import { isRuleValue, RULE_VALUES, type PermissionMode, type PermissionRules, type RuleValue } from "../settings";
import { SANDBOX_AVAILABLE } from "../kernel/sandbox";
import { parseCommand } from "./shell-command";
import { fieldOf } from "../tools/types";

// Decides whether an action runs, asks the user, or goes to the reviewer. The sandbox is the
// boundary: a command inside it and an edit inside the project run without a question. The modes
// decide what happens to an action that crosses it, such as a command outside the sandbox, an
// edit outside the project or an MCP call.
//   ask:          the user approves it first
//   auto:         routine commands run; other actions are reviewed by a model
//   full-access:  everything runs, and commands run without the sandbox

// What the rules name. `mcp_call` is not a tool: the kernel asks for it when a process runs `orb call`.
type Named = { name: string };
export const MCP_CALL: Named = { name: "mcp_call" };

export type Decision = { action: "run" | "ask" | "review" | "deny"; reason?: string; subject: string };

// A test for the arguments after a routine prefix. True when they make the command unsafe.
type UnsafeArgs = (args: string[]) => boolean;

const anyArg =
  (pattern: RegExp): UnsafeArgs =>
  (args) =>
    args.some((arg) => pattern.test(arg));
const routine = (commands: string, unsafe: UnsafeArgs | null = null) =>
  commands.split(",").map((command) => [command, unsafe] as const);
const forEach = (programs: string, commands: string) =>
  programs
    .split(" ")
    .flatMap((program) => commands.split(" ").map((command) => `${program} ${command}`))
    .join(",");

// git reads these as prefixes of the long options --output, --ext-diff and --open-files-in-pager.
const GIT_READ = anyArg(/^(--ou|--ext|--op|-O)/);
const PACKAGE_NAME = anyArg(/^[^-]/);
const NOT_A_SCRIPT_NAME: UnsafeArgs = ([name = ""]) => !/^\w[\w:-]*$/.test(name);
// A line range to print, such as sed -n '1,20p' a.ts. GNU sed reads a later -i as an option.
const NOT_A_LINE_RANGE: UnsafeArgs = ([script = "", ...files]) =>
  !/^(\d+|\$)(,(\d+|\$))?p$/.test(script) || files.some((file) => file.startsWith("-"));

// Commands that only read, or that are a normal part of working on a project, keyed by
// their leading words. Everything else goes to review, so this list stays short.
// Programs that run other programs, such as awk, node or xargs, stay off it.
const ROUTINE_COMMANDS = new Map<string, UnsafeArgs | null>([
  ...routine(
    "ls,pwd,cat,head,tail,wc,echo,printf,which,file,stat,du,df,true,false,cut,tr,cmp,basename,dirname,realpath,readlink,grep,egrep,fgrep,jq",
  ),
  ...routine("nl,rev,seq,paste,column,od,hexdump,md5,md5sum,shasum,sha1sum,sha256sum,id,uname,whoami,test,["),
  ...routine("find", anyArg(/^-(exec|execdir|ok|okdir|delete|fls|fprint|fprint0|fprintf)$/)),
  ...routine("sed -n", NOT_A_LINE_RANGE),
  ...routine("base64", anyArg(/^(-[a-zA-Z]*o|--o)/)),
  ...routine("sort", anyArg(/^(-[a-zA-Z]*o|--o|--c)/)),
  ...routine("uniq", (args) => args.filter((arg) => !arg.startsWith("-")).length > 1),
  ...routine("diff", anyArg(/^--o/)),
  ...routine("rg", anyArg(/^--(pre|hostname-bin)/)),
  ...routine("fd", anyArg(/^(-[a-zA-Z]*[xX]|--exec)/)),
  ...routine("tree", anyArg(/^(-[a-zA-Z]*o|--fromfile)/)),
  ...routine("date", anyArg(/^(-[a-zA-Z]*s|--s)/)),

  ...routine(
    "git status,git diff,git log,git show,git grep,git blame,git ls-files,git rev-parse,git describe,git stash list,git worktree list",
    GIT_READ,
  ),
  ...routine("git branch", anyArg(/^(?!(-a|-r|-v|-vv|--all|--remotes|--verbose|--list|--show-current)$)/)),
  ...routine("git remote -v", anyArg(/./)),
  ...routine("git tag --list,git tag -l", anyArg(/^-/)),
  ...routine("git add,git checkout -b"),
  ...routine("git commit", anyArg(/^(--am|--no-v|-[a-zA-Z]*n)/)),
  ...routine("git switch", anyArg(/^(-f|-C|--f|--d)/)),
  ...routine("git restore --staged", anyArg(/^(-W|--w)/)),
  ...routine("git fetch", anyArg(/^-(?!-all$|-tags$)/)),

  ...routine(forEach("node bun deno npm pnpm yarn python python3 ruby cargo rustc git", "--version"), anyArg(/./)),
  ...routine("node -v,bun -v,npm -v,pnpm -v,yarn -v,go version,zig version", anyArg(/./)),

  ...routine(forEach("npm pnpm yarn bun", "test outdated ls list why")),
  ...routine("bun check,bun fmt"),
  ...routine(forEach("npm pnpm yarn bun", "install i ci"), PACKAGE_NAME),
  ...routine(forEach("npm pnpm yarn bun", "run"), NOT_A_SCRIPT_NAME),
  ...routine(forEach("pnpm yarn", "build lint typecheck format")),
  ...routine(forEach("npx bunx", "tsc vitest jest eslint prettier biome")),

  ...routine("tsc,vitest,jest,eslint,prettier,biome,pytest,rspec,rubocop,ruff,mypy,black,make,ninja"),
  ...routine(
    "python -m pytest,python3 -m pytest,bundle exec rspec,bundle exec rubocop,rails test,gradle test,gradle build,mvn test,zig build",
  ),
  ...routine(forEach("cargo", "test build check clippy fmt")),
  ...routine(forEach("go", "test build vet fmt")),
  ...routine(forEach("swift", "test build")),
  ...routine(forEach("mix", "test compile format")),
  ...routine("docker ps,docker images,docker logs,docker compose ps,docker compose logs"),
]);

// Case doesn't matter: the default macOS disk reads .GIT/config as .git/config.
// .mcp.json holds commands orbit starts for project MCP servers.
const SENSITIVE_PATH =
  /(^|\/)(\.env(\..*)?|\.git\/|\.ssh\/|\.aws\/|\.npmrc|\.netrc|\.gnupg\/|id_rsa|\.orbit\/settings\.json|\.mcp\.json|credentials)/i;

// Variables that change how a command prints or which mode it runs in, never what it runs.
// The value can't hold a path, so LANG or TZ can't point at a file.
const SAFE_VARIABLE =
  /^(CI|NODE_ENV|BUN_ENV|DENO_ENV|RUST_LOG|RUST_BACKTRACE|PYTHONUNBUFFERED|PYTHONDONTWRITEBYTECODE|TERM|COLORTERM|NO_COLOR|FORCE_COLOR|CLICOLOR|CLICOLOR_FORCE|LANG|LC_ALL|LC_CTYPE|TZ)=[\w.,:@=+-]*$/;
const DURATION = /^\d+(\.\d+)?[smhd]?$/;

// The command without the words in front that only set how it runs: safe variables,
// `env` with those or with `-u NAME`, `time`, and `timeout <duration>`.
function unwrap(words: string[]) {
  let start = 0;
  for (;;) {
    const word = words[start];
    if (word === "time" || SAFE_VARIABLE.test(word ?? "")) start += 1;
    else if (word === "timeout" && DURATION.test(words[start + 1] ?? "")) start += 2;
    else if (word === "env") {
      start += 1;
      while (words[start] === "-u" && start + 1 < words.length) start += 2;
    } else return words.slice(start);
  }
}

// Any variable assignment, and shell words that start a command inside a loop, an if or a group.
const ASSIGNMENT = /^[A-Za-z_]\w*=/;
const COMMAND_STARTS = new Set(["time", "do", "then", "else", "elif", "{", "!"]);

// The command a deny or an ask rule checks. Wider than unwrap: a rule that names a program
// holds however the command sets up its environment, since a missed deny can't fail safe.
function ruleWords(words: string[]) {
  let start = 0;
  for (;;) {
    const word = words[start] ?? "";
    if (COMMAND_STARTS.has(word) || ASSIGNMENT.test(word)) start += 1;
    else if (word === "timeout" && DURATION.test(words[start + 1] ?? "")) start += 2;
    else if (word === "env") {
      start += 1;
      while ((words[start] ?? "").startsWith("-")) start += /^-[uCS]$/.test(words[start] ?? "") ? 2 : 1;
    } else return words.slice(start);
  }
}

// `cd` to the project or a folder in it. A relative path can't climb, so this holds
// after an earlier `cd` in the same line too. A path that starts with ~ is in the home folder.
function cdStaysInProject(args: string[], cwd?: string) {
  const [path = ""] = args;
  if (args.length !== 1 || path === "" || /^[-+~]|[*?[]/.test(path)) return false;
  if (!path.startsWith("/")) return !path.split("/").includes("..");
  if (!cwd) return false;
  const rel = relative(cwd, path);
  return !rel.startsWith("..") && !isAbsolute(rel);
}

// A word that names a file with secrets, such as ~/.ssh/id_rsa or --env-file=.env.
const namesSensitivePath = (word: string) => word.split("=").some((part) => SENSITIVE_PATH.test(part));

function wordsAreRoutine(words: string[], cwd?: string) {
  const command = unwrap(words);
  if (command.slice(1).some(namesSensitivePath)) return false;
  if (command[0] === "cd") return cdStaysInProject(command.slice(1), cwd);
  for (let length = command.length; length > 0; length--) {
    const prefix = command.slice(0, length).join(" ");
    if (ROUTINE_COMMANDS.has(prefix)) return !ROUTINE_COMMANDS.get(prefix)?.(command.slice(length));
  }
  return false;
}

// cwd is the project folder, for `cd` with an absolute path.
export function commandIsRoutine(command: string, cwd?: string) {
  const commands = parseCommand(command);
  return commands !== null && commands.length > 0 && commands.every((words) => wordsAreRoutine(words, cwd));
}

function insideProject(cwd: string, path: string) {
  const target = resolve(cwd, path.replace(/^~(?=\/)/, homedir()));
  const rel = relative(cwd, target);
  return rel !== "" && !rel.startsWith("..") && !resolve(rel).startsWith("..");
}

// A path in the project as the project-relative path, so `./a` and `/project/a` match a rule for `a`.
function projectPath(cwd: string, path: string) {
  const rel = relative(cwd, resolve(cwd, path));
  return rel === "" || rel.split(sep)[0] === ".." || isAbsolute(rel) ? null : rel;
}

// The rule for a file tool: the stricter of the path as written and as project-relative.
function pathRule(rules: PermissionRules, toolName: string, cwd: string, path: string) {
  const rel = projectPath(cwd, path);
  const values = [ruleFor(rules, toolName, path), ...(rel && rel !== path ? [ruleFor(rules, toolName, rel)] : [])];
  return strictest(values) ?? (values.includes("allow") ? "allow" : null);
}

// The text a shell interact call types into a running process, or "".
function typedText(input: unknown) {
  const typed = fieldOf(input, "action") === "interact" ? fieldOf(input, "input") : undefined;
  return typeof typed === "string" && typed.trim() !== "" ? typed : "";
}

// The text rules match against: the command, the file path, or "server.tool".
export function subjectOf(tool: Named, input: unknown): string {
  const field = (key: string) => fieldOf(input, key);
  const action = field("action");
  if (tool.name === "shell") {
    if (!action || action === "run") return String(field("command") ?? "");
    const typed = typedText(input);
    return `${String(action)} ${String(field("id"))}${typed ? ` ${JSON.stringify(typed)}` : ""}`;
  }
  if (tool.name === "mcp_call") return `${String(field("server"))}.${String(field("tool"))}`;
  if (field("path")) return String(field("path"));
  return "";
}

// A trailing " *" also matches the bare command, so "git push *" covers `git push`.
// `*` matches newlines too, such as in a quoted commit message.
const globToRegex = (pattern: string) => {
  const bare = pattern.endsWith(" *");
  const body = (bare ? pattern.slice(0, -2) : pattern)
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${body}${bare ? "( .*)?" : ""}$`, "s");
};

// The stricter of several rules: a deny, then an ask, else null.
const strictest = (values: (RuleValue | null)[]) =>
  values.includes("deny") ? "deny" : values.includes("ask") ? "ask" : null;

// The last matching rule wins: a tool-wide value, then patterns in order. A value that isn't
// allow, ask or deny is skipped, so a typo can't cancel an earlier deny. Startup warns about it.
export function ruleFor(rules: PermissionRules, toolName: string, subject: string): RuleValue | null {
  let result: RuleValue | null = null;
  const apply = (value: RuleValue | Record<string, RuleValue> | undefined) => {
    if (!value) return;
    if (typeof value === "string") {
      if (isRuleValue(value)) result = value;
      return;
    }
    for (const [pattern, ruleValue] of Object.entries(value)) {
      if (isRuleValue(ruleValue) && globToRegex(pattern).test(subject)) result = ruleValue;
    }
  };
  apply(rules["*"]);
  apply(rules[toolName]);
  return result;
}

// What a rule can name: a tool, MCP calls, or "*" for all of them.
const RULE_TOOLS = new Set(["*", "shell", "edit", MCP_CALL.name]);

// What's wrong with a set of rules, such as the `permission` group of a settings file. A rule
// that names no tool or has a mistyped value matches nothing, so a deny would silently stop working.
export function ruleProblems(permission: JsonObject) {
  const values = RULE_VALUES.join(", ");
  return Object.entries(permission).flatMap(([tool, rule]) => {
    const problems = RULE_TOOLS.has(tool) ? [] : [`permission.${tool} isn't a tool`];
    if (isObject(rule)) {
      for (const [pattern, value] of Object.entries(rule))
        if (!isRuleValue(value))
          problems.push(`permission.${tool} ${JSON.stringify(pattern)} must be one of ${values}`);
    } else if (!isRuleValue(rule))
      problems.push(`permission.${tool} must be one of ${values}, or an object of patterns`);
    return problems;
  });
}

// A line that can't be parsed, cut at anything that could start a command. Quoted text is
// cut too, which can only add matches.
const roughCommands = (line: string) =>
  line
    .replace(/\\\r?\n/g, " ")
    .split(/&&|\|\||\$\(|[;|&\n\r()`]/)
    .map((part) =>
      part
        .trim()
        .split(/\s+/)
        .map((word) => word.replace(/^["']+|["']+$/g, "")),
    )
    .filter((words) => words[0]);

// The rule for a shell command line. Each command in a chain gets its own rule, so a deny
// can't hide behind `cd x &&`, and an allow can't carry a second command along. Deny and ask
// rules also see the command past `time`, `env` and variables. A line that can't be parsed
// can match a deny or an ask, but never an allow.
function shellRule(rules: PermissionRules, line: string): RuleValue | null {
  const strict = (words: string[]) =>
    strictest([ruleFor(rules, "shell", words.join(" ")), ruleFor(rules, "shell", ruleWords(words).join(" "))]);
  const commands = parseCommand(line);
  if (!commands?.length) return strictest([ruleFor(rules, "shell", line), ...roughCommands(line).map(strict)]);
  const values = commands.map((words) => strict(words) ?? ruleFor(rules, "shell", words.join(" ")));
  if (values.includes("deny")) return "deny";
  if (values.includes("ask")) return "ask";
  return values.every((value) => value === "allow") ? "allow" : null;
}

// The question an approval prompt asks, such as "Run git push origin main?".
export function approvalQuestion(tool: Named, input: unknown) {
  const subject = subjectOf(tool, input);
  switch (tool.name) {
    case "shell":
      return `Run ${subject}${fieldOf(input, "unsandboxed") === true ? " outside the sandbox" : ""}?`;
    case "edit":
      return `Edit ${subject}?`;
    case "mcp_call":
      return `Call ${subject}?`;
    default:
      return `Allow ${tool.name}${subject ? ` ${subject}` : ""}?`;
  }
}

export class Permissions {
  // "Always allow" answers from this session, keyed by tool name.
  private grants = new Map<string, string[]>();

  constructor(
    public mode: PermissionMode,
    private rules: PermissionRules,
    private cwd: string,
  ) {}

  grant(toolName: string, pattern: string) {
    this.grants.set(toolName, [...(this.grants.get(toolName) ?? []), pattern]);
  }

  // The pattern an "always allow" answer saves: the command's program, or the whole tool.
  // The program is the one past `time`, `env` and safe variables, never the wrapper.
  static grantPattern(tool: Named, subject: string) {
    if (tool.name === "shell") {
      const parsed = parseCommand(subject)?.[0];
      const unwrapped = parsed && unwrap(parsed);
      const words = unwrapped?.length ? unwrapped : subject.trim().split(/\s+/);
      return words[0] === "git" || words[0] === "npm" || words[0] === "bun"
        ? `${words.slice(0, 2).join(" ")} *`
        : `${words[0]} *`;
    }
    if (tool.name === "mcp_call") return subject;
    return "*";
  }

  // An "always allow" answer must cover every command in a chain.
  private granted(toolName: string, subject: string, runsCommand: boolean) {
    const patterns = this.grants.get(toolName) ?? [];
    const matches = (text: string) => patterns.some((pattern) => globToRegex(pattern).test(text));
    if (!runsCommand) return matches(subject);
    const commands = parseCommand(subject);
    return commands !== null && commands.length > 0 && commands.every((words) => matches(unwrap(words).join(" ")));
  }

  decide(tool: Named, input: unknown): Decision {
    const subject = subjectOf(tool, input);
    const action = fieldOf(input, "action");
    const runsCommand = tool.name === "shell" && (action ?? "run") === "run";
    // Text typed into a running process meets the rules for commands. It isn't reviewed.
    const typed = tool.name === "shell" ? typedText(input) : "";
    const rule = runsCommand
      ? shellRule(this.rules, subject)
      : typed
        ? shellRule(this.rules, typed.trim())
        : fieldOf(input, "path")
          ? pathRule(this.rules, tool.name, this.cwd, subject)
          : ruleFor(this.rules, tool.name, subject);
    if (rule === "deny") return { action: "deny", subject, reason: "a deny rule in the user's permission settings" };
    if (rule === "allow") return { action: "run", subject };
    if (this.granted(tool.name, subject, runsCommand)) return { action: "run", subject };
    if (this.mode === "full-access") return { action: "run", subject };
    if (rule === "ask") return { action: "ask", subject };
    if (tool.name === "shell") {
      // Input to a process, or stopping one, stays inside what that process may already do.
      if (!runsCommand) return { action: "run", subject };
      if (SANDBOX_AVAILABLE && fieldOf(input, "unsandboxed") !== true) return { action: "run", subject };
      if (this.mode === "ask") return { action: "ask", subject };
      return commandIsRoutine(subject, this.cwd)
        ? { action: "run", subject }
        : { action: "review", subject, reason: "unrecognized command" };
    }
    if (tool.name === "edit") {
      // An edit in the project is reversible, and the user sees it in the diff.
      if (insideProject(this.cwd, subject) && !SENSITIVE_PATH.test(subject)) return { action: "run", subject };
      if (this.mode === "ask") return { action: "ask", subject };
      return {
        action: "review",
        subject,
        reason: insideProject(this.cwd, subject) ? "sensitive file" : "outside the project",
      };
    }
    if (this.mode === "ask") return { action: "ask", subject };
    return { action: "review", subject, reason: "MCP tool call" };
  }
}
