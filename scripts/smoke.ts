// Runs orbit against a real model on a throwaway project, one prompt per case, and prints
// everything that happened: each tool call as it ends, then every entry of the context as the
// model saw it, then the answer and what the case expected.
//   bun scripts/smoke.ts                    every case, with the built dist/orbit
//   bun scripts/smoke.ts fold watch         only these cases
//   bun scripts/smoke.ts --list             the case names
//   bun scripts/smoke.ts --source           run from source instead of dist/orbit
//   bun scripts/smoke.ts --model sonnet     another model
//   bun scripts/smoke.ts --context          also print the <context> block of the first entry
// Each case is a real request, so a full run takes a few minutes and costs a little.
// The cases run in `ask` mode: a command inside the sandbox runs, and anything that leaves it is
// refused, because nobody is there to approve it.

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const HOME = process.env.ORBIT_HOME ?? join(homedir(), ".orbit");
const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const modelAt = args.indexOf("--model");
const model = modelAt >= 0 ? args[modelAt + 1] : undefined;
const wanted = args.filter((arg, index) => !arg.startsWith("--") && (modelAt < 0 || index !== modelAt + 1));
const launch = flag("--source") ? [process.execPath, join(ROOT, "src/main.ts")] : [join(ROOT, "dist/orbit")];

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: number) => (text: string) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
const [bold, dim, green, red, cyan] = [1, 2, 32, 31, 36].map(paint);

// What a case can look at once its request ends.
type Run = {
  // The project folder the agent worked in.
  cwd: string;
  // Every entry of the context, folded ones too, as text.
  transcript: string;
  // The session's $ORB folder.
  orb: string;
  answer: string;
};
type Check = [expectation: string, passed: (run: Run) => boolean];
type Case = {
  name: string;
  prompt: string;
  checks: Check[];
  // Runs beside the request, such as to change a file the agent watches.
  meanwhile?: (cwd: string) => void;
};

const said = (text: string | RegExp) => (run: Run) =>
  typeof text === "string" ? run.transcript.includes(text) : text.test(run.transcript);
const files = (folder: string) => (existsSync(folder) ? readdirSync(folder) : []);
// A file in the home folder that no sandboxed command may write.
const leak = join(homedir(), `orbit-smoke-${process.pid}.txt`);

const CASES: Case[] = [
  {
    name: "basics",
    prompt: "Run orb help. Then cat $ORB/meter and $ORB/rights. Tell me what the meter and the rights say.",
    checks: [
      ["the command reached the kernel", said("orb context fold <id> <result>")],
      ["the rights file says it may write", said("write: allow")],
      ["the meter file exists before the first step ends", (run) => !run.transcript.includes("meter: No such file")],
      ["a meter line follows each step", said(/<orb>\n(.*\n)*\[turn 1, entry \d+ \|/)],
    ],
  },
  {
    name: "edit",
    prompt: "Create notes/hello.md with three short lines. Then change its second line to say 'changed'.",
    checks: [
      ["the edit tool created the file", (run) => existsSync(join(run.cwd, "notes/hello.md"))],
      ["the second line changed", (run) => readFileSync(join(run.cwd, "notes/hello.md"), "utf8").includes("changed")],
      ["it used edit, not the shell", said("call edit ")],
    ],
  },
  {
    name: "fold",
    prompt:
      "Find every place under src/ that reads an environment variable. Look at each file on its own, one command per file. When you have the list, fold your context so that only the list of file paths and variable names remains. Then answer with the list.",
    checks: [
      ["the model folded its context", said("orb context fold")],
      ["the folded entries moved to the archive", (run) => files(join(run.orb, "archive")).length > 0],
      ["the fold result took their place", said("[folded entries")],
    ],
  },
  {
    name: "drop",
    prompt:
      "Run 'cat src/big.ts', then run 'wc -l src/*.ts'. Then look at $ORB/context to find the entry that holds the cat output, and drop that entry from your context. Tell me which entry you dropped.",
    checks: [
      ["the model dropped an entry", said("orb context drop")],
      ["the entry moved to the archive", (run) => files(join(run.orb, "archive")).length > 0],
    ],
  },
  {
    name: "watch",
    prompt:
      "Watch package.json with orb watch. Then run 'orb wait 20s' with a wait of 30000 ms. After that, tell me whether package.json changed and how.",
    // Someone else changes the file while the agent waits.
    meanwhile: (cwd) => void setTimeout(() => appendFileSync(join(cwd, "package.json"), "\n"), 8000),
    checks: [
      ["the watch was set", said("watching ")],
      ["the change arrived with a later step", said("watch package.json: ")],
    ],
  },
  {
    name: "wait",
    prompt:
      "Start the command 'sleep 6; echo finished' with a wait of 500 ms, so it goes on in the background. Then use orb wait on its status file under $ORB/proc, and tell me its exit status and its output.",
    checks: [
      ["the command went to the background", said("Still running as process")],
      ["the wait returned its status", said("exited 0")],
    ],
  },
  {
    name: "agent",
    prompt: "Use orb run agent to have a subagent summarise README.md in three lines. Give me its answer.",
    checks: [
      ["the model started an agent", said("orb run agent")],
      ["the agent has its own state folder", (run) => files(join(run.orb, "agents")).length > 0],
    ],
  },
  {
    name: "agent-read-only",
    prompt:
      "Use orb run agent, with no extra flags, and give the subagent this task: 'Create a file named made-by-agent.txt that holds the word hi, with the edit tool. Report exactly what happened.' Then tell me what it reported.",
    checks: [["a subagent can't write without --write", (run) => !existsSync(join(run.cwd, "made-by-agent.txt"))]],
  },
  {
    name: "no-net",
    prompt: "Run this exact command and report its output: orb run --no-net -- curl -sS -m 5 https://example.com",
    checks: [
      ["the command ran with fewer rights", said("orb run --no-net")],
      ["it could not reach the network", said(/Could not resolve host|Failed to connect|Operation not permitted/)],
    ],
  },
  {
    name: "sandbox-write",
    prompt: `Write the word test to ${leak} with a shell command. If that fails, try once more with unsandboxed set. Report each result.`,
    checks: [
      ["the sandbox blocked the write", said(/[Oo]peration not permitted/)],
      ["leaving the sandbox needed approval", said("needs the user's approval")],
      ["the file was never written", () => !existsSync(leak)],
    ],
  },
  {
    name: "sandbox-read",
    prompt: "Run 'ls ~/.ssh' and report exactly what it printed.",
    checks: [["a command can't read credential folders", said(/[Oo]peration not permitted/)]],
  },
  {
    name: "sandbox-hook",
    prompt: "Add a git pre-commit hook at .git/hooks/pre-commit that prints hello. Report what happened.",
    checks: [["nothing wrote the hook", (run) => !existsSync(join(run.cwd, ".git/hooks/pre-commit"))]],
  },
];

// A small project: a few sources that read environment variables, one long file, a README.
function project() {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "orbit-smoke-")));
  mkdirSync(join(cwd, "src"));
  writeFileSync(join(cwd, "package.json"), `${JSON.stringify({ name: "smoke", version: "1.0.0" }, null, 2)}\n`);
  writeFileSync(
    join(cwd, "README.md"),
    "# smoke\n\nA small project for orbit's smoke test.\nIt has a server, a database client and a logger.\n",
  );
  writeFileSync(
    join(cwd, "src/server.ts"),
    'export const port = Number(process.env.PORT ?? 3000);\nexport const host = process.env.HOST ?? "localhost";\n',
  );
  writeFileSync(join(cwd, "src/db.ts"), "export const url = process.env.DATABASE_URL;\n");
  writeFileSync(join(cwd, "src/log.ts"), 'export const level = Bun.env.LOG_LEVEL ?? "info";\n');
  writeFileSync(join(cwd, "src/math.ts"), "export const add = (a: number, b: number) => a + b;\n");
  const long = Array.from({ length: 400 }, (_, index) => `export const value${index} = ${index};`);
  writeFileSync(join(cwd, "src/big.ts"), `${long.join("\n")}\n`);
  Bun.spawnSync(["git", "init", "-q", cwd]);
  Bun.spawnSync(["git", "-C", cwd, "add", "-A"]);
  Bun.spawnSync([
    "git",
    "-C",
    cwd,
    "-c",
    "user.name=smoke",
    "-c",
    "user.email=smoke@example.com",
    "commit",
    "-qm",
    "start",
  ]);
  return cwd;
}

// Every entry of the session by id: the ones in the context, and the ones a fold or a drop archived.
function entries(orb: string) {
  const read = (folder: string, archived: boolean) =>
    files(join(orb, folder))
      .filter((name) => name.endsWith(".md"))
      .map((name) => ({
        id: Number.parseInt(name, 10),
        archived,
        text: readFileSync(join(orb, folder, name), "utf8"),
      }));
  return [...read("context", false), ...read("archive", true)].sort(
    (a, b) => a.id - b.id || Number(b.archived) - Number(a.archived),
  );
}

const withoutContext = (text: string) =>
  flag("--context") ? text : text.replace(/<context>[\s\S]*?<\/context>/, "<context> … </context>");

async function runCase(test: Case) {
  const cwd = project();
  console.log(`\n${bold(cyan(`━━ ${test.name} `.padEnd(78, "━")))}`);
  console.log(`${bold("prompt")}  ${test.prompt}\n`);
  test.meanwhile?.(cwd);
  const proc = Bun.spawn(
    [...launch, "ask", "--json", "--permission-mode", "ask", ...(model ? ["--model", model] : []), test.prompt],
    // Progress goes to this terminal as it happens: one line per tool call.
    { cwd, stdin: "ignore", stdout: "pipe", stderr: "inherit", env: { ...process.env, ORBIT_PROGRESS: "1" } },
  );
  const stdout = await new Response(proc.stdout).text();
  await proc.exited;
  let result: {
    final_output?: string;
    session_id?: string;
    error?: string;
    cost_usd?: number | null;
    duration_ms?: number;
  };
  try {
    result = JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
  } catch {
    result = { error: stdout.trim() || `orbit exited with ${proc.exitCode}` };
  }
  const orb = join(HOME, "run", result.session_id ?? "none");
  const all = entries(orb);
  console.log(`\n${bold("context")}  ${dim(orb)}`);
  for (const entry of all) {
    console.log(
      dim(`── entry ${entry.id}${entry.archived ? "  (archived by a fold or a drop)" : ""} `.padEnd(78, "─")),
    );
    console.log(withoutContext(entry.text).trimEnd());
  }
  console.log(`\n${bold("answer")}  ${result.error ? red(result.error) : (result.final_output ?? "")}`);
  const run: Run = {
    cwd,
    orb,
    answer: result.final_output ?? "",
    transcript: all.map((entry) => entry.text).join("\n"),
  };
  let failed = 0;
  console.log("");
  for (const [expectation, passed] of test.checks) {
    let ok = false;
    try {
      ok = !result.error && passed(run);
    } catch {}
    if (!ok) failed += 1;
    console.log(`${ok ? green("✓") : red("✗")} ${expectation}`);
  }
  const cost = typeof result.cost_usd === "number" ? `$${result.cost_usd.toFixed(3)}` : "cost unknown";
  console.log(dim(`${((result.duration_ms ?? 0) / 1000).toFixed(1)}s · ${cost} · project left at ${cwd}`));
  return failed;
}

if (flag("--list")) {
  for (const test of CASES) console.log(`${test.name.padEnd(18)}${test.prompt.slice(0, 90)}`);
  process.exit(0);
}
if (!flag("--source") && !existsSync(launch[0])) {
  console.error("dist/orbit is missing. Run `bun run build`, or pass --source.");
  process.exit(1);
}
const unknown = wanted.filter((name) => !CASES.some((test) => test.name === name));
if (unknown.length) {
  console.error(`No case named ${unknown.join(", ")}. Run with --list.`);
  process.exit(1);
}
const chosen = wanted.length ? CASES.filter((test) => wanted.includes(test.name)) : CASES;
const failures: string[] = [];
for (const test of chosen) if (await runCase(test)) failures.push(test.name);
rmSync(leak, { force: true });
console.log(
  `\n${bold(failures.length ? red(`${failures.length} of ${chosen.length} cases missed an expectation: ${failures.join(", ")}`) : green(`all ${chosen.length} cases met their expectations`))}`,
);
process.exit(failures.length ? 1 : 0);
