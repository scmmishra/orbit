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

## Method notes

- "Inside the process" is the time from process start to the first paint of the input line, as orbit reports it with `ORBIT_BENCH_READY=1`.
- "Wall clock" includes spawning the process, the first paint and exiting.
- On a busy machine, the same build varies by about 10% from run to run. To compare two builds, alternate between them in several rounds.
- The binary is built with `--bytecode`, a launch profile (`--bytecode-order`) and a lazy JIT until the first paint.
- `hyperfine` and `mitata` are the tools Bun recommends. The start-to-ready numbers need a terminal, which `hyperfine` doesn't provide, so this runner uses Bun's own spawn, PTY and clock. For commands that run without a terminal, such as `orbit --version`, `hyperfine` agrees with it within a millisecond.
- "From source" runs the same Bun that runs the benchmark. A version-manager shim such as mise's adds about 28 ms to every `bun` start, and an earlier version of this benchmark measured that by mistake.
