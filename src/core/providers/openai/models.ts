import type { ModelInfo } from "../provider";

// OpenAI's models on the Responses API, and what each costs with an API key. A ChatGPT plan covers
// its own use, so a session signed in with ChatGPT costs nothing.
//
// Prices are the standard tier on developers.openai.com/api/docs/pricing, read in December 2026.
// A cache write is billed at the 30-minute rate, the default lifetime on these models. Context
// windows are from the Codex CLI's models.json (openai/codex, codex-rs/models-manager), which
// also lists these models for ChatGPT plans.

// Cost of one web search, in dollars: $10 per 1,000 calls.
const WEB_SEARCH = 0.01;
// Over this many prompt tokens, a request takes the model's long-context rates. A model whose
// window is this size never reaches them.
const LONG_PROMPT = 272_000;

export const GPT_MODELS: Record<string, ModelInfo> = {
  "gpt-6.2-sol": {
    label: "sol 6.2",
    input: 2,
    output: 10,
    cacheRead: 0.1,
    cacheWrite: 2.5,
    webSearch: WEB_SEARCH,
    longPrompt: { over: LONG_PROMPT, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 },
    context: 500_000,
  },
  "gpt-6.2-astra": {
    label: "astra 6.2",
    input: 8,
    output: 40,
    cacheRead: 0.4,
    cacheWrite: 10,
    webSearch: WEB_SEARCH,
    context: 272_000,
  },
  "gpt-6.1-terra": {
    label: "terra 6.1",
    input: 1,
    output: 5,
    cacheRead: 0.05,
    cacheWrite: 1.25,
    webSearch: WEB_SEARCH,
    longPrompt: { over: LONG_PROMPT, input: 2, output: 7.5, cacheRead: 0.1, cacheWrite: 2.5 },
    context: 500_000,
  },
  "gpt-6-luna": {
    label: "luna 6",
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    cacheWrite: 0.125,
    webSearch: WEB_SEARCH,
    context: 272_000,
  },
};
