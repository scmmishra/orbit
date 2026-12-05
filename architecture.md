# orbit architecture

## Summary

This document proposes an architecture for orbit as a Unix-like agent harness. orbit acts as a kernel. The model reads state as plain files and changes it through a few checked commands. The model makes the decisions about the task. The kernel does the bookkeeping, supplies the defaults and enforces the limits. Status on 5 December 2026: a first version is built on the branch `feat/orb-kernel`. Section 13 lists what it builds and what it leaves out.

## Context

The design follows one idea from the post [Augmentative Scaffolding](https://shivam.dev/blog/augmentative-scaffolding). The post splits harness code into two kinds:

> Prescriptive scaffolding makes decisions on behalf of the model. Augmentative scaffolding expands the space in which it can make decisions.

It gives one test for harness code:

> If the intelligence beneath this abstraction were to become dramatically more capable tomorrow, would the abstraction become more useful, or less necessary?

Every part of this design must pass that test or protect the user.

The post cites Microsoft's [Freehand paper](https://arxiv.org/abs/2612.02442). Freehand is a harness with a 200-word prompt, one `bash` tool, a conversation file the model can edit, and a one-line meter. Its results set the limits of this design:

- On three frontier models, Freehand won all 11 model and benchmark settings. It scored 5.1 points higher on average at 49% lower cost than each model's own harness.
- On three lower-tier models, the vendor harness won by 5.1 to 6.7 points. The paper measured this on Terminal-Bench 4 only.
- Self-managed context did not change the score. Without it, cost rose 7% and 19%. The paper measured this on one model and two benchmarks.
- Every run was headless, in a container or a virtual machine. orbit runs on the user's machine with a person watching. The paper does not cover that case.

## 1. The model decides, and the kernel does the bookkeeping

A decision needs judgment about the task: what to forget, how long to wait, how to split the work. Bookkeeping needs no judgment: keeping the context valid, pairing tool calls with results, escaping a shell command.

Three rules follow:

- **Every lever has a default.** A model that uses no lever gets a normal harness. This is also the plan for weaker models.
- **Every limit is a default the model can change.** The boundaries in sections 6 to 8 are the only exception.
- **Presets live outside the kernel.** Plan mode, task lists, workflows and coding rules are optional programs or skills.

The parts map to Unix as follows:

| Unix | orbit |
|---|---|
| Kernel and userland | orbit, and everything the model runs |
| `/proc` | State as files under `/orb` |
| System calls | `orb` commands |
| Virtual memory | Context the model manages |
| Function call and process | Fold and subagent |
| `select`, signals, `at` | `watch` and `wait` |
| `pledge`, permissions | Rights that only narrow |
| `ulimit` | Budgets and count limits |
| Out-of-memory killer | Fallback compaction |
| `top` | The meter |
| Snapshots (ZFS, APFS) | Undo and rewind |
| Man pages | `orb help` and `--help` |

## 2. What the model sees

The prompt describes the runtime in about 300 words. It prescribes no workflow.

The model has two tools, `bash` and `edit`, and an `orb` command on its PATH:

```
orb context fold <id> <result>   # replace every entry after <id> with <result>
orb context drop <ids>           # remove early entries; rebuilds the cache
orb watch <path>                 # add each change to the next turn
orb unwatch <path>
orb wait <path|time>             # the same as watch, but block until it happens
orb run <cmd|agent> [--bg] [--cwd <dir>] [--read-only] [--write]
                    [--no-net] [--no-internet] [--mcp <server>] [--budget <usd>]
orb kill <id>
orb call <server> <tool>         # MCP tools
orb edit <file>                  # the edit tool, for scripts
```

The model reads all state as files, with `ls`, `cat`, `grep` and `jq`:

```
/orb
  context/     one file per entry of the conversation
  archive/     entries the model folded or dropped
  proc/7/      cmd, status, out, cost, request
  agents/3/    a subagent, with its own context/ and proc/
  watches      the active watches
  rights       what this process may do
  meter        context size, cost, time, limits
```

`/orb` is read-only inside the sandbox. `orb` is a thin client that talks to the kernel over a Unix socket.

After each step the kernel adds one line, the meter. It states facts and never gives advice:

```
[turn 14, entry 42 | context 48K/200K, cached to entry 38 | $1.32 | 6m | 1 running | 1 blocked | 2 watching]
```

Large output goes to a file under `/orb/proc/`. Context gets a preview and the path. The model sets the preview size.

The parts connect like this:

```
model ── tool calls ──▶ kernel (outside the sandbox)
                          │  context, archive, meter
                          │  rights, approval, user hooks
                          │  snapshots
                          ▼
                        sandbox profile, one per set of rights
                          │  bash, commands, subagents
                          └── orb ── socket of that profile ──▶ kernel
```

The command names are sketches, not a final API.

## 3. Context is a stack

A provider caches the start of the context. Removing entries from the end keeps that cache. Removing an early entry rebuilds the cache from that point. In the Freehand paper's price list, cached input for one model costs $0.20 per million tokens and uncached input costs $4.00.

An entry is one complete step: the model's message plus all of its tool results. A fold replaces every entry after a given id with one result the model writes:

```
orb context fold 40 "Tests fail only on Linux. Cause: path casing in src/fs.ts."
```

Entry 40 stays. The folded entries move to `/orb/archive/`, where the model can read them. The result gets a new id, and the kernel never uses an id twice.

Rules for a fold:

- It runs alone. The kernel rejects a fold that shares a step with other tool calls.
- It applies at the end of its step, and only if the command exits 0.
- It keeps every user message in the folded range.
- Its result lists what the folded entries started and what is still active: `[folded 41-50; still active: proc/3, watch src/fs.ts]`.

`orb context drop` removes early entries. It rebuilds the cache, and the meter shows the cost.

Fallback compaction runs only near the real limit of the context window. The limit leaves room for one more step and for the summary request. A preset can lower the threshold for a model that does not fold.

## 4. `watch` and `wait` are one primitive

Both mean "tell me when this changes". Paths cover workspace files, `/orb/proc/7/status`, user messages and timers.

- `orb watch <path>` adds each change to the next turn. For a file, the kernel adds the diff.
- `orb wait <path|time>` does the same, but blocks until the change happens.

Rules for a watch:

- It skips only the `edit` tool's own writes. It reports every other change.
- A large diff goes to a file, with a preview in context.
- It follows the path, not the file, because editors save by writing a temp file and renaming it.
- A binary file gets a notice only. An append-only file gets the new lines only.

Rules for a wait:

- It checks the current state first. If the process has already exited, the wait returns at once.
- A user message always ends a wait.

The model never polls. A wait with a time replaces a fixed timeout.

## 5. Processes and subagents

A shell command and a subagent are both processes. Each has an id, a status, an exit code, an output file and a cost.

A fold and a subagent are the same idea at two sizes:

| | Shares the parent's context | Returns | Unix |
|---|---|---|---|
| Fold | Yes | One result | Function call |
| Subagent | No, it starts fresh | One result | Process |

Defaults of `orb run`:

- It blocks until the process exits. `--bg` returns the process id at once.
- A command gets its parent's rights. An agent is read-only unless the model passes `--write`.
- A plain command still runs through the `bash` tool.

Lifetime and limits:

- On a normal exit, the parent takes over the processes its subagent started.
- `orb kill` stops the subagent and every process it started.
- A child draws from its parent's budget. So a tree of subagents cannot spend more than the root's budget.
- `max_agents` and `max_depth` limit how fast a tree spends.

One agent writes to a directory at a time:

- A subagent with `--write` in the parent's directory borrows the right to write. The parent cannot write until the subagent exits.
- Agents that write in parallel each need their own `--cwd`.
- A read-only agent cannot run a build or tests that write into the workspace.

A fork is a second copy of the workspace, for trying two fixes in parallel. The kernel does not make copies. `git worktree`, or a tool that prepares a copy with dependencies installed, makes one. The kernel only needs `--cwd`, with the sandbox and snapshots scoped to that directory.

## 6. A process holds rights that only narrow

Each process holds a set of rights: paths it can read, paths it can write, network access, MCP servers, secrets and a budget. A child gets a subset of its parent's rights and can never gain more. OpenBSD's `pledge` works this way.

```
orb run agent "Review the diff" --no-net --budget 0.50
```

Each right has one of three values: `allow`, `ask` or `deny`. Narrowing takes the stricter value.

- A flag gives `deny`, never `ask`. So a subagent cannot ask the human to undo its parent's limit.
- `ask` in the foreground agent pauses and asks the user.
- `ask` in a background subagent opens no prompt. Its status becomes `blocked`, and `/orb/proc/3/request` records what it asked for.
- A parent agent can never approve for a child. Only the human approves, or orbit's reviewer in `auto` mode.

The kernel enforces the narrowing:

- It runs outside the sandbox. It intersects the parent's rights with the flags and starts the child under its own sandbox profile.
- It makes one socket for each profile. A process can reach only the socket of its own profile, so it cannot claim another process's rights.
- It never uses its own rights for an agent's request. It does an agent's file work under that agent's profile. Otherwise a symlink inside the workspace could make an edit write outside it.

Rights cover four paths out of the workspace:

| Path | Rule |
|---|---|
| Writes | The workspace and a temp folder are `allow`. Everything else is `ask` or `deny`. |
| Reads | The workspace, system paths and toolchain paths are `allow`. Secret paths such as `~/.ssh` and `~/.aws` are `deny`. Other reads outside the workspace are `ask`. |
| Network | Three levels: `none`, `loopback`, `internet`. `--no-net` gives `none`. `--no-internet` gives `loopback`. |
| MCP | Each server is a right. A subagent gets `deny` unless the parent passes `--mcp <server>`. |

Reads matter because anything a command prints enters the context. It can leave later through an approved push or request.

Verification from outside the model needs only one thing from the kernel. The user's hooks run outside the sandbox before an effect leaves the workspace, like git hooks. They live outside the workspace, so the model cannot edit them. Tests and other checks are programs the model runs.

## 7. Sandbox rules

Every command runs in an operating system sandbox: Seatbelt on macOS, Landlock or bubblewrap on Linux.

Write access to the workspace includes files that run later with the user's rights. The rule depends on whether a diff shows the file:

- **A diff does not show it:** the sandbox denies the write. This covers `.git/hooks/` and `.git/config`.
- **A diff shows it:** the diff review is the control. This covers `package.json` scripts, a `Makefile` and CI workflows.
- **The kernel reads it:** the model needs approval to change it. This covers `.mcp.json`.

In a git worktree, `.git` is a text file that points into the main repository. So the kernel finds the real git folders when a process starts. It grants read on the main `.git/` and write on the worktree's own folder. A commit also writes objects and refs in the main `.git/`.

Toolchains such as `bun`, `cargo` and `npm` write to cache folders outside the workspace. The kernel points their cache variables at a cache folder per project, which persists across sessions. Each agent also gets its own temp folder. A read-only agent can read the project cache but cannot write to it.

## 8. Snapshots and rewind

Edits happen in place, so the user's editor and dev server see them at once. The kernel takes a snapshot each turn. Workspace edits are reversible, so they need no approval before they happen.

A rewind restores only what the agent changed:

- A change during the agent's tool call belongs to the agent. A change between tool calls belongs to someone else.
- A rewind lists the files before it restores them.
- It warns before it overwrites a file that changed after the agent's last write.

Known gap: a file the user saves during a long agent command counts as the agent's change. The list before the restore is the control.

A rewind also keeps the context true. A rewind of files only adds one entry: `[user rewound files to entry 24; restored: src/fs.ts]`. A rewind of files and context also stops the watches and processes started after that entry.

## 9. One edit operation with two entry points

Passing source code through shell quoting is bookkeeping. So the model has a native `edit` tool. `orb edit` calls the same kernel code, for scripts.

- `edit` also creates a file, or replaces a whole file.
- An edit applies if the old text matches exactly once.
- If the file changed outside, the result says so: `this file changed outside since entry 37`.

## 10. Observing live systems

A model cannot reason about what it cannot observe. Most ways to observe a live system are already interactive programs: `lldb`, `bun --inspect`, a browser CLI. The kernel holds such a program open as a process, and the model reads and writes to it.

So the kernel needs no separate subsystem for this. It needs long-lived processes and `watch`. Two adapters remain:

- **MCP:** `orb call` runs a tool on an MCP server.
- **Language server:** it has no command line, so it needs an adapter. This is not part of the first version.

## 11. Providers

This design needs orbit to run its own loop and own the conversation history. orbit's native providers for Anthropic, OpenAI and Google allow that.

A vendor's agent used as a backend, such as an agent SDK, keeps the history and the compaction for itself. It cannot support a fold. If orbit adds such a backend, it is a separate kind of provider with fewer features.

## 12. Rejected designs

| Design | Why it lost |
|---|---|
| About 25 `orb` subcommands, including read, search and outline commands | Each was a guess at what the model needs. Plain files cover every read. |
| Files only. The model edits raw context files. | It pushes bookkeeping onto the model, such as keeping tool calls paired with results. |
| `bash` as the only way to edit files | Exact replacement through shell quoting is bookkeeping. |
| Buffers with unsaved state and an explicit save | Tests and builds read the disk, so they miss unsaved edits. |
| A copy-on-write layer over the workspace, with commit as the approval point | It gates file edits, which are reversible. macOS has no overlay filesystem. The user's editor would not see edits until a commit. |
| `push` and `pop` frames for context | The model must know in advance that an investigation will be noisy. A fold works after the fact. |
| A live view of a file, drawn again at the end of context each turn | The end of the context is never cached, so the whole file costs the uncached price every turn. |
| Refuse a fold across a user message | In a long session, the model could fold nothing before the last user message. |
| Check the caller's process id on one shared socket | `orb` often runs as a grandchild of `bash`. The kernel would have to walk the ancestors. |
| Path checks alone against symlinks | A command can swap the link between the check and the write. |
| A cache folder per session | Every session would start with cold installs. |
| A verification subsystem in the kernel | Tests and checks are programs. The kernel only runs the user's hooks at the boundary. |

## 13. What the first version builds

The branch `feat/orb-kernel` replaces orbit's ten tools and its prompt. It keeps no old behaviour. Three names differ from the sketches above: the tool is `shell`, not `bash`, the state folder is `$ORB`, not `/orb`, and the kernel's note is an `<orb>` block.

| Area | Built | Not built |
|---|---|---|
| Tools | `shell` and `edit`. `edit` also creates and replaces files. | `orb edit` for scripts |
| Prompt | 473 words (`prompts/system.md`) | The 300-word target |
| State | `$ORB/context`, `archive`, `proc`, `agents`, `watches`, `rights`, `meter` | |
| `orb` | A client and one socket for each agent (`src/core/kernel/`) | |
| Meter | One line in an `<orb>` block after each step | `blocked` count |
| Fold and drop | Staged, applied at the end of the step, saved in the session, replayed on resume | A fold can't be undone by a rewind to a prompt it removed |
| Compaction | At 95% of the usable window | A preset for a model that does not fold |
| `watch` and `wait` | Files, with diffs, appended lines and notices. Checked at the end of each step. | Timers and user messages as watch paths. A watch does not wake an idle agent. |
| Subagents | `orb run agent`, as a process, read-only by default, with `--bg`, `--cwd`, `--write`, `--budget`, `--mcp` | A UI row for a running agent |
| Rights | Narrowing for write, network, MCP and budget. `max_agents` 8, `max_depth` 3. One writer for each folder, for the `edit` tool. | `ask` in a background agent acts as `deny`. Reads outside the workspace are `allow`, not `ask`. |
| Sandbox | Seatbelt on macOS, for every command unless the mode is `full-access`. A command leaves it with `unsandboxed`, after approval. | Linux. There, each command meets the permission mode as before. |
| Sandbox rules | `.git/hooks` and `.git/config`, worktrees, secret paths, a cache folder per project, a temp folder per agent | The kernel does an edit itself after a real-path check, not under the agent's profile |
| MCP | `orb call`, approved by the user's rules and the mode | |
| Snapshots | Unchanged from before: undo restores what `edit` wrote | Snapshots of shell changes, and the rewind rules of section 8 |
| Hooks | | User hooks at the boundary |

Removed with the old tools: reading an image file, the question prompt, read-only calls that start while the reply streams, and the tools benchmark. Most of the old test suite still tests the old tools and fails. `test/kernel.test.ts` covers the new parts.

## 14. Order of work

1. **Sandbox.** Everything else depends on it.
2. **Snapshots and rewind.**
3. **`/orb` files, the meter and the `orb` socket.**
4. **Fold, with compaction moved to the limit.**
5. **`watch` and `wait`.**
6. **Subagents as processes, with rights.**

Three things wait for a later version:

- a proxy that passes secrets without showing them to the model
- the language server adapter
- a UI to approve a blocked background subagent

Until then, the rights decide which environment variables a process gets. `ask` in a background subagent acts as `deny`.

## Open questions

1. **Is a buffer a file entry, or its own primitive?** Files plus `watch` cover the first version. Recommendation: file entries, because the model already knows files.
2. **Does `ask` mode approve workspace edits after the fact?** With snapshots, the user reviews a diff of work already done. Today `ask` blocks each edit. Recommendation: after the fact inside the workspace, blocking for everything else.
3. **Do the read and write tools go away?** Recommendation: remove them, keep `edit`, then measure on a weaker model.
4. **Does orbit make workspace copies itself?** Recommendation: no. Add only `--cwd`.
5. **When the main agent finishes and subagents still run, does the kernel stop them?** Recommendation: show them in the UI. The budget is the limit.
6. **Is loopback `allow` or `ask` for the main agent on macOS?** With `allow`, dev servers and tests work, and the agent can also reach a local database. Recommendation: `allow`, because orbit has no sandbox today and already reaches them.

## Checks before a prototype

Checks 1 to 3 passed for Seatbelt on macOS 26.6. The Linux parts and checks 4 to 7 are not tested.

1. A child of a sandboxed shell inherits the Seatbelt profile.
2. Seatbelt and Landlock can limit a process to one socket path.
3. A network namespace on Linux gives a private loopback, and Seatbelt can allow loopback without the internet.
4. The kernel can run an edit under an agent's sandbox profile at a low cost for each edit.
5. The common toolchains honour the cache variables.
6. How orbit approves a project MCP server from `.mcp.json` today.
7. A weaker model does at least as well on this design's defaults as on orbit today.

## Sources

- Blog post: https://shivam.dev/blog/augmentative-scaffolding
- Freehand paper: https://arxiv.org/abs/2612.02442. Read: the main body and Appendices B and C.
- Freehand site and code: https://microsoft.github.io/FreeHand/ and https://github.com/microsoft/FreeHand
- Compos, the source of the buffer idea: https://github.com/svs/compos
