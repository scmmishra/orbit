# Contributing

```bash
bun install
bun run dev          # run from source
bun test             # tests, against a local stand-in for the API
bun run fmt          # format src, test, scripts and benchmarks
bun run build        # dist/orbit for this machine; --all for every platform
bun run build:watch  # rebuild dist/orbit when src or prompts change
bun run build:aot    # dist/orbit compiled to machine code; needs Bun canary
bun run bench        # start, resume and first-token benchmarks
bun run bench:check  # build, then fail if start or resume is over budget
bun run bench:tools  # each tool on its own, outside the agent loop
```

CI runs the type check, the tests and a build on macOS and Linux for every push and pull request. It also installs that build with `install.sh`.

The AOT workflow builds orbit with Bun's ahead-of-time compiler, which is only in Bun canary, on macOS and Linux. It runs `bun check --aot`, then the benchmarks against the build, and lists the regular expressions that can't be compiled ahead of time in the run's summary. Canary changes daily, so this workflow is separate from CI. It runs on pushes to `main` and weekly, not on pull requests.

## Core

`src/core/` holds the agent loop, sessions, tools, permissions, MCP servers and skills. Other programs import it as `orbit/core`. orbit's terminal app and `orbit ask` are two hosts of it.

- A host builds a `Core` from a `CoreHost`: the folder the core keeps its files in, and a credential for each provider. Every part of the core takes that `Core`. Two hosts in one process share nothing.
- `src/core/index.ts` lists what a host may use. The app imports the core only through it.
- The core imports only runtime modules, npm packages, `prompts/` and `package.json`. It never prints, exits or reads the terminal. `test/core-boundary.test.ts` checks the imports.

### Providers

A provider is one model API: Anthropic's Messages API, OpenAI's Responses API or Google's Interactions API. `src/core/providers/` holds what every provider shares, and one folder per provider.

- `types.ts` holds orbit's own types: messages and their blocks, tool definitions, stream events, stop reasons, usage, credentials and `ModelError`. The loop, sessions, compaction, tools and the app use only these.
- Every block has a `native` slot. A provider keeps there what orbit has no name for, such as a thinking signature, and gets it back unchanged. A block orbit can't read at all is `opaque`. Only the provider that made it reads `native`.
- `provider.ts` is the interface. `stream()` sends one request and yields orbit's events, ending with the reply. The provider builds the request, retries what it can before the reply starts, and turns its API's errors into a `ModelError`. `conversation()` holds what the provider keeps between requests, such as Anthropic's message thread. `quick()` asks a fast model for a short JSON answer, for the permission reviewer. `warmCache()` is optional.
- `registry.ts` lists the providers, and is the only file that imports a provider's folder. Each entry gives its name for the user, its model table, short names, its model prefix, the default and fast models, the web tools it has, a `load()` that imports its code on the first model call, and an optional `signIn()`.
- `models.ts` reads every provider's model table: labels, prices, long-prompt rates, context windows and pairs. Each model belongs to one provider. `providerOf()` finds it from the table, then from the prefix, else it is Anthropic's.
- `sse.ts` reads a server-sent event stream, and `oauth.ts` holds PKCE, a random state, a token request and a token's claims. A provider that needs them imports them from there.
- A provider's folder is the only place that imports its SDK. Features only one API has, such as Anthropic's advisor and prompt caching, stay in its folder. A provider maps its server tools to orbit's names (`web_search`, `web_fetch`, `advisor`) and keeps any other in an opaque block. The OpenAI and Google folders use `fetch` and no SDK. `http.ts` holds what they share: retries before a reply starts, and reading a reply's events as JSON.
- The system prompt and the tool definitions depend on the provider: `systemPrompt(provider)` names only the web tools it has, and `toolDefinitions(provider)` offers the subagent only its models. Anthropic's are the same as before OpenAI was added.
- The host gives a credential for a provider id. The provider asks for it before each request and makes a new client when it changes. `connect()` loads the client and opens the connection while the user types.
- A sign-in is split in two. The provider's `signIn()` knows the protocol: the authorize URL, the code exchange and the refresh. It does no terminal I/O and stores nothing. The host opens the browser, takes the redirect, keeps the tokens in the keychain or a private file, and refreshes them before they expire. The host's half is `src/commands/login.ts` and `PlanTokens` in `src/auth.ts`. A sign-in that ships no OAuth client, such as Google's, takes the host's through `signIn(client)`. `SignInTokens.native` holds what only the sign-in reads, such as the key Google binds its tokens to.
- `HOSTS` in `src/auth.ts` is what the host knows per provider: the variable that holds its key, its login command, its plan sign-in if it has one, where its credential comes from and the credential itself. `orbit login`, `orbit logout`, `orbit doctor` and the error messages read it. A new provider is one entry there.
- A session's header names its provider, and the session keeps it for its life. A new session takes the provider of the chosen model. A subagent runs on its parent's provider. Sessions from before orbit had its own types hold Anthropic's messages in `message` records and name no provider. They load as Anthropic sessions, and the Anthropic folder converts them as they load. `test/old-session.test.ts` keeps one such file.

## Syntax highlighting

Each language in `src/ui/highlight/languages/` compiles to a few regular expressions. `src/ui/highlight/precompiled.ts` holds them as literals, because an AOT build compiles a regex literal to machine code but runs a regex built at run time in an interpreter. After changing a language, run `bun scripts/highlight.ts`. `test/highlight.test.ts` fails while the file is out of date.

## Benchmarks

orbit measures three waits: from `orbit` to a ready prompt, from `orbit -c` to a ready prompt with your last session on screen, and from Enter to the first word of the reply. A change that makes one slower needs a reason. [`benchmarks/`](benchmarks/) holds the benchmark for each wait, and its README has the latest numbers.

## Prompts

The system prompt is in `prompts/system.md`, the reviewer's prompt is in `prompts/review.yaml`, and the prompt that asks for a compaction's summary is in `prompts/compact.md`. Bun embeds them in the binary at build time. Tool descriptions stay in the code, next to each tool's parameters.

## Release

The version in `package.json` is orbit's only version number. `orbit --version` reads it at build time.

Changes are listed in [CHANGELOG.md](CHANGELOG.md), under `## Unreleased` until they ship.

To release:

1. Rename `## Unreleased` in `CHANGELOG.md` to the new version, such as `## 0.2.0`.
2. Change the version in `package.json` to match.
3. Push both to `main`.

The release workflow then:

1. Reads the changelog section for the version. If the section is missing or empty, the release stops.
2. Runs the type check and the tests.
3. Builds the binary for each platform.
4. Creates the tag `v<version>` and a GitHub release with the binaries and `SHA256SUMS`. The changelog section becomes the release notes.

CI checks on every push that the version in `package.json` has a changelog section, so a missing entry fails before the release does.

If the tag already exists, the workflow skips the release. A change to `package.json` that keeps the version, such as a dependency update, publishes nothing.
