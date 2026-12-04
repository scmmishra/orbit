import type { ModelInfo } from "../provider";

// What each Claude model supports, and what it costs.

type ClaudeModel = ModelInfo & {
  // Progress notes between tool calls (thinking display "updates").
  progressNotes: boolean;
  // web_search_20260209 / web_fetch_20260209 with dynamic filtering.
  dynamicWebTools: boolean;
  // Server-side fallback on refusal.
  fallbacks: boolean;
};

// Cost of one web search, in dollars.
const WEB_SEARCH = 0.01;

export const CLAUDE_MODELS: Record<string, ClaudeModel> = {
  "claude-fable-5-1": {
    label: "fable 5.1",
    input: 10,
    output: 50,
    cacheRead: 0.25,
    cacheWrite: 12.5,
    webSearch: WEB_SEARCH,
    progressNotes: true,
    dynamicWebTools: true,
    fallbacks: true,
    context: 1_000_000,
  },
  "claude-fable-5": {
    label: "fable 5",
    input: 10,
    output: 50,
    cacheRead: 1,
    cacheWrite: 12.5,
    webSearch: WEB_SEARCH,
    progressNotes: true,
    dynamicWebTools: true,
    fallbacks: false,
    context: 1_000_000,
  },
  "claude-opus-5-5": {
    label: "opus 5.5",
    input: 4,
    output: 20,
    cacheRead: 0.2,
    cacheWrite: 5,
    webSearch: WEB_SEARCH,
    progressNotes: true,
    dynamicWebTools: true,
    fallbacks: true,
    context: 1_000_000,
  },
  "claude-opus-5": {
    label: "opus 5",
    input: 5,
    output: 25,
    cacheRead: 0.5,
    cacheWrite: 6.25,
    webSearch: WEB_SEARCH,
    progressNotes: false,
    dynamicWebTools: true,
    fallbacks: true,
    context: 1_000_000,
  },
  "claude-sonnet-5-5": {
    label: "sonnet 5.5",
    input: 2,
    output: 10,
    cacheRead: 0.1,
    cacheWrite: 2.5,
    webSearch: WEB_SEARCH,
    progressNotes: true,
    dynamicWebTools: true,
    fallbacks: true,
    context: 1_000_000,
  },
  "claude-sonnet-5": {
    label: "sonnet 5",
    input: 2,
    output: 10,
    cacheRead: 0.2,
    cacheWrite: 2.5,
    webSearch: WEB_SEARCH,
    progressNotes: false,
    dynamicWebTools: true,
    fallbacks: false,
    context: 1_000_000,
  },
  "claude-haiku-5-5": {
    label: "haiku 5.5",
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    cacheWrite: 0.125,
    webSearch: WEB_SEARCH,
    // Five times the rates for a prompt over 100K tokens.
    longPrompt: { over: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 },
    progressNotes: false,
    dynamicWebTools: false,
    fallbacks: false,
    context: 1_000_000,
  },
};

// Pairs take the executor's prices. The provider prices the advisor's tokens at its own.
const pair = (executor: string, advisor: string, label: string): ClaudeModel => ({
  ...CLAUDE_MODELS[executor],
  label,
  executor,
  advisor,
});
// Each pair is one the advisor tool accepts: the advisor is at least as capable as the executor.
CLAUDE_MODELS["claude-sonnet-5-5+opus-5-5"] = pair("claude-sonnet-5-5", "claude-opus-5-5", "sonnet 5.5 + opus");
CLAUDE_MODELS["claude-opus-5-5+fable-5-1"] = pair("claude-opus-5-5", "claude-fable-5-1", "opus 5.5 + fable");
CLAUDE_MODELS["claude-haiku-5-5+sonnet-5-5"] = pair("claude-haiku-5-5", "claude-sonnet-5-5", "haiku 5.5 + sonnet");

// Short names for pairs, such as --model sonnet+opus.
export const PAIR_ALIASES: Record<string, string> = {
  "sonnet+opus": "claude-sonnet-5-5+opus-5-5",
  "opus+fable": "claude-opus-5-5+fable-5-1",
  "haiku+sonnet": "claude-haiku-5-5+sonnet-5-5",
};
