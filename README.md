<img src="assets/logo.svg" width="96" height="96" alt="The orbit logo: a blue pixel prompt bar and dot on a dark screen, inside a blue bevelled icon.">

# orbit

[![CI](https://github.com/scmmishra/orbit/actions/workflows/ci.yml/badge.svg)](https://github.com/scmmishra/orbit/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/scmmishra/orbit)](https://github.com/scmmishra/orbit/releases/latest)

orbit is a fast, simple coding agent for Claude, OpenAI's GPT models and Google's Gemini models, in your terminal. It calls each API directly and ships as a single binary. The conversation prints into your terminal's scrollback, like any other command's output.

orbit works to shorten three waits. It's ready in 7.2 ms, resumes a session in 12.4 ms, and adds 5.7 ms of its own before the first token ([benchmarks](benchmarks/README.md)).

**[Read the docs at clue.shivam.dev](https://clue.shivam.dev)**

> orbit is actively developed, so things may change. [CHANGELOG.md](CHANGELOG.md) lists what changed in each version.

## Install

```bash
curl -fsSL https://clue.shivam.dev/install | bash
```

orbit runs on macOS and Linux, on arm64 and x86_64. You don't need Bun to run it. `orbit upgrade` installs the latest release.

orbit calls Claude's API through the API SDK, not the Agent SDK, so it bills per token. On OpenAI, it bills per token with `OPENAI_API_KEY`, or uses your ChatGPT plan after `orbit login openai`. On Google, it bills per token with `GEMINI_API_KEY`. `orbit usage` shows what it has cost.

## Start

```bash
orbit login
cd your-project
orbit
```

Type what you want done and press Enter. `/help` lists the commands and keys.

To use OpenAI's models, sign in with your ChatGPT plan or set `OPENAI_API_KEY`, then pick a GPT model:

```bash
orbit login openai         # opens the browser to sign in to ChatGPT
orbit --model gpt-6.2-sol
```

To use Google's Gemini models, set `GEMINI_API_KEY` to a key from [Google AI Studio](https://aistudio.google.com/apikey), then pick a Gemini model:

```bash
orbit --model gemini-4-neon
```

`orbit login google` signs in to a Google AI plan instead, through the sign-in Google offers third-party apps. Google approves one OAuth client per app for it, and orbit doesn't have one yet. Until it does, the command works only when `ORBIT_GOOGLE_CLIENT_ID` and `ORBIT_GOOGLE_CLIENT_SECRET` name a client Google approved. orbit doesn't use the Gemini CLI's or Antigravity's sign-ins, since their terms forbid other apps from using them.

Each model belongs to one provider, and a session stays on the provider it started on. Once a session has started, `/model` lists only its provider's models. To switch, run `/new`, then pick a model from the other provider.

```bash
orbit "fix the flaky spec"  # start with a prompt
orbit -c                    # continue the last session here
orbit ask "explain this"    # one request, for scripts
orbit doctor                # check your setup
orbit usage                 # cost and cache use across sessions
```

## Docs

| Topic                                                   | Page                                                                                                                                                  |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Install and sign in                                     | [Quick start](https://clue.shivam.dev/docs)                                                                                                           |
| `@` file mentions, images, steering and queued messages | [Prompts](https://clue.shivam.dev/docs/prompts)                                                                                                       |
| Resume, undo and cost across sessions                   | [Sessions](https://clue.shivam.dev/docs/sessions)                                                                                                     |
| `/compact` and long sessions                            | [Compaction](https://clue.shivam.dev/docs/compaction)                                                                                                 |
| `orbit ask` and JSON output                             | [Scripts](https://clue.shivam.dev/docs/scripts)                                                                                                       |
| `ask`, `auto` and `full-access`                         | [Permissions](https://clue.shivam.dev/docs/permissions)                                                                                               |
| `~/.orbit/settings.json`                                | [Settings](https://clue.shivam.dev/docs/settings)                                                                                                     |
| MCP servers                                             | [MCP servers](https://clue.shivam.dev/docs/mcp-servers)                                                                                               |
| Commands, keys and tools                                | [Slash commands](https://clue.shivam.dev/docs/slash-commands), [Keys](https://clue.shivam.dev/docs/keys), [Tools](https://clue.shivam.dev/docs/tools) |

## Develop

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Credits

orbit builds on two projects:

- [pi](https://pi.dev) by Mario Zechner showed that a coding agent needs only a short prompt and a plain loop.
- [fx](https://github.com/vercel-labs/fx) by Vercel Labs shaped orbit's terminal output, tool set, permission modes and MCP commands. orbit's system prompt is adapted from fx's [`system_prompt.md`](https://github.com/vercel-labs/fx/blob/main/src/builtins/system_prompt.md), licensed under Apache-2.0.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
