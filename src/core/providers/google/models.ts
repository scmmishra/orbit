import type { ModelInfo } from "../provider";

// Google's Gemini models on the Interactions API, and what each costs with an API key.
//
// Prices are the Standard tier on aistudio.google.com/docs/pricing, read in December 2026. These
// models cache prompts implicitly, so a cache write costs nothing extra. Context windows are from
// each model's page under aistudio.google.com/docs/models. Left out: gemini-3.8-flash, whose prices
// change on January 1, 2027, and gemini-4-argon, which Google deprecated and routes to Carbon.

// Cost of one Google Search, in dollars: $14 per 1,000 requests on Gemini 3 and newer models.
// Google gives 5,000 a month for free, which orbit doesn't count.
const SEARCH = 0.014;
const CONTEXT = 1_048_576;

export const GEMINI_MODELS: Record<string, ModelInfo> = {
  "gemini-4-neon": {
    label: "neon 4",
    input: 3,
    output: 15,
    cacheRead: 0.15,
    cacheWrite: 0,
    webSearch: SEARCH,
    context: CONTEXT,
  },
  "gemini-4-carbon": {
    label: "carbon 4",
    input: 4,
    output: 20,
    cacheRead: 0.2,
    cacheWrite: 0,
    webSearch: SEARCH,
    context: CONTEXT,
  },
  "gemini-4-hydrogen": {
    label: "hydrogen 4",
    input: 1.5,
    output: 7.5,
    cacheRead: 0.075,
    cacheWrite: 0,
    webSearch: SEARCH,
    context: CONTEXT,
  },
  "gemini-3.5-flash-lite": {
    label: "flash-lite 3.5",
    input: 0.3,
    output: 2.5,
    cacheRead: 0.03,
    cacheWrite: 0,
    // Flash-Lite bills $35 per 1,000 grounded prompts, after 1,500 free a day. orbit counts each
    // search as one prompt.
    webSearch: 0.035,
    context: CONTEXT,
  },
};

// The highest thinking level each model takes. Neon and Hydrogen take xhigh, and Carbon stops at
// high, from their pages under aistudio.google.com/docs/models. Flash-Lite stops at high, from fx's
// model table (vercel-labs/fx, google_gemini_models.zig). A model orbit doesn't know gets high.
const TOP_LEVEL: Record<string, "high" | "xhigh"> = {
  "gemini-4-neon": "xhigh",
  "gemini-4-hydrogen": "xhigh",
};

// orbit's effort as the model's thinking level: the level of the same name, up to the model's highest.
export function thinkingLevel(model: string, effort: string) {
  const top = TOP_LEVEL[model] ?? "high";
  if (effort === "max" || (effort === "xhigh" && top === "high")) return top;
  return effort;
}
