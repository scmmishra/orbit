# Benchmarks

`bun run bench` measures orbit's three waits: start, resume and first token. Each case runs 30 times after 3 warmups, in a pseudo-terminal, the way a person starts orbit. Times come from `Bun.nanoseconds()`.

Results from 4 December 2026, from one run of `bun run bench:check` on an Apple silicon Mac (darwin-arm64), Bun 1.4.5, version 0.16.2. Rows use the compiled `dist/orbit` binary unless they say otherwise.

## Start

|                                                    | median  | p90     |
| -------------------------------------------------- | ------- | ------- |
| `orbit --version`, start to exit                   | 7.3 ms  | 9.2 ms  |
| `orbit --version` from source (`bun src/main.ts`)  | 25.6 ms | 26.4 ms |
| Start to ready prompt, measured inside the process | 7.2 ms  | 8.0 ms  |
| Start to ready prompt, wall clock including exit   | 12.7 ms | 13.8 ms |
| Start to ready prompt from source                  | 39.6 ms | 40.2 ms |

## Resume

A seeded session of 120 prompts, each with two tool calls. The benchmark first checks that `orbit -c` really shows the session. Before the prompt is ready, orbit prints the whole session into the scrollback, up to its last 1 MB.

|                                                                 | median  | p90     |
| --------------------------------------------------------------- | ------- | ------- |
| `orbit -c` to ready prompt, session printed, inside the process | 12.4 ms | 12.9 ms |
| `orbit -c` wall clock including exit                            | 18.2 ms | 19.0 ms |

Warming the prompt cache runs after the prompt is ready, so it is not part of these numbers.

## First token

These rows use a local stand-in for the API that answers at once, so they measure orbit's own overhead, not the model.

|                                           | median  | p90     |
| ----------------------------------------- | ------- | ------- |
| Prompt sent to first streamed token       | 5.7 ms  | 5.9 ms  |
| `orbit ask` with one tool call, whole run | 39.8 ms | 40.6 ms |

With the real API, the model's own time to first token is added on top.

## Hot paths

|                                                 | median | p90     |
| ----------------------------------------------- | ------ | ------- |
| Render a Markdown reply (`Bun.markdown.render`) | 9.2 µs | 13.4 µs |
| Load a 120-prompt session file (`Bun.JSONL`)    | 45 µs  | 51 µs   |
| Render all of it for resume                     | 63 µs  | 73 µs   |

## Budgets

`bun run bench:check` builds orbit and fails if the p90 inside the process isn't under these limits, which are set in [`budget.ts`](budget.ts). Run it on your own machine. CI doesn't run it, because CI machines are too slow for these limits.

| Wait                                    | Budget      |
| --------------------------------------- | ----------- |
| Start to ready prompt                   | under 10 ms |
| `orbit -c` to ready prompt, 120 prompts | under 15 ms |

## In CI

The Performance workflow runs [`compare.ts`](compare.ts) on every pull request and every push to `main`. It builds the base and the head on one runner, and they take turns over 8 rounds of 10 runs: start to a ready prompt, resume, and orbit's own time to first token. A shared runner is slower and noisier than a laptop, but it slows both builds alike, so the job compares them instead of checking budgets. A wait fails when the head is more than 15% slower and slower in at least 6 of the 8 rounds. On one Mac, a build compared with itself came within 3%.

The job summary shows the table, and each run's samples stay as an artifact for 90 days. To compare two builds yourself: `bun benchmarks/compare.ts --base <binary> --head <binary>`.

## Method notes

- "Inside the process" is the time from process start to the first paint of the input line, as orbit reports it with `ORBIT_BENCH_READY=1`.
- "Wall clock" includes spawning the process, the first paint and exiting.
- On a busy machine, the same build varies by about 10% from run to run. To compare two builds, alternate between them in several rounds.
- The binary is built with `--bytecode`, a launch profile (`--bytecode-order`) and a lazy JIT until the first paint.
- `hyperfine` and `mitata` are the tools Bun recommends. The start-to-ready numbers need a terminal, which `hyperfine` doesn't provide, so this runner uses Bun's own spawn, PTY and clock. For commands that run without a terminal, such as `orbit --version`, `hyperfine` agrees with it within a millisecond.
- "From source" runs the same Bun that runs the benchmark. A version-manager shim such as mise's adds about 28 ms to every `bun` start, and an earlier version of this benchmark measured that by mistake.

## Tools

`bun run bench:tools` calls each tool's `run()` directly, outside the agent loop, against a generated repository: 1,500 source files, 9,000 files in `node_modules`, a `.git` folder and a 20 MB log. Each row is compared with the fastest simple way to do the same job. 50 runs each, medians, from one run on the same Mac and date as above. The table shows a selection of the rows the benchmark prints.

| Tool and case                                     | Median  | Floor                            |
| ------------------------------------------------- | ------- | -------------------------------- |
| `shell`, `echo hi`                                | 8.3 ms  | 3.1 ms, plain pipes, no terminal |
| `shell`, `git status`                             | 23.7 ms | git's own time                   |
| `read_file`, first 50 lines of the 20 MB log      | 101 µs  | 33 µs, reading the first 16 KB   |
| `read_file`, 100 lines from the middle of the log | 7.16 ms | needs to count 150,000 lines     |
| `read_file`, a 200-line source file               | 110 µs  | 33 µs, `Bun.file().text()`       |
| `edit_file`, one change in a 200-line file        | 248 µs  | 111 µs, read, replace, write     |
| `write_file`, a new 5 KB file                     | 209 µs  | 150 µs, `Bun.write`              |
| `capability_search` over 500 MCP tools            | 146 µs  |                                  |
| Permission decision for a command                 | 15 µs   |                                  |
| `buildContext`, git status run now                | 16.8 ms |                                  |
| `buildContext`, git status started while you type | 3.8 ms  |                                  |

What is at its floor:

- **`shell`** runs each command in a pseudo-terminal, so interactive programs behave as they do in the user's shell. That costs about 5 ms more than plain pipes.
- **Small file edits and writes** cost 60 to 140 µs more than a raw write: they check that the file is unchanged and build the diff. That is far below anything a person or a model can notice.
- **A read deep inside a huge file** has to count every line before it.
