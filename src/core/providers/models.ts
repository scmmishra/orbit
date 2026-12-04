import type { ModelInfo } from "./provider";
import { PROVIDERS } from "./registry";
import type { Usage } from "./types";

// Every provider's models: what each is called, its context window and what it costs.

const PROVIDER_LIST = Object.values(PROVIDERS);
const MODELS: Record<string, ModelInfo> = Object.assign({}, ...PROVIDER_LIST.map((provider) => provider.models));
const ALIASES: Record<string, string> = Object.assign({}, ...PROVIDER_LIST.map((provider) => provider.aliases));

export const KNOWN_MODELS = Object.keys(MODELS);

export const modelInfo = (id: string): ModelInfo | null => MODELS[id] ?? null;

// The model id the API takes: the executor of a pair, or the model itself.
export const apiModel = (id: string) => MODELS[id]?.executor ?? id;

export const advisorOf = (id: string) => MODELS[id]?.advisor ?? null;

// Below medium, the executor of a pair rarely asks its advisor.
export const PAIR_EFFORTS = ["medium", "high", "xhigh", "max"] as const;
export const pairEffort = <E extends string>(model: string, effort: E): E | "medium" =>
  advisorOf(model) && effort === "low" ? "medium" : effort;

// The longest reply clue asks for. A request keeps room for it, so it isn't part of the usable window.
export const MAX_OUTPUT_TOKENS = 64_000;
// For a model clue doesn't know: where clue compacts, the Anthropic API's old default.
export const DEFAULT_COMPACT_AT = 150_000;

// Where a conversation compacts on this model: 80% of the window left after the longest reply,
// about 749k tokens of 1M.
export function compactAt(id: string) {
  const info = MODELS[id] ?? MODELS[apiModel(id)];
  if (!info) return DEFAULT_COMPACT_AT;
  return Math.round((info.context - MAX_OUTPUT_TOKENS) * 0.8);
}

// A model's short name. For a model no provider lists, its id without the provider's prefix.
export const modelLabel = (id: string) => {
  if (MODELS[id]) return MODELS[id].label;
  const prefix = PROVIDER_LIST.find((provider) => id.startsWith(provider.prefix))?.prefix ?? "";
  return id.slice(prefix.length);
};

// Accepts short names like "opus" or "sonnet-5.5" as well as full model ids.
export function resolveModel(name: string) {
  const wanted = name.trim().toLowerCase().replace(/\s+/g, "-").replace(/\./g, "-");
  if (MODELS[wanted]) return wanted;
  if (ALIASES[wanted]) return ALIASES[wanted];
  for (const { prefix } of PROVIDER_LIST) {
    const prefixed = wanted.startsWith(prefix) ? wanted : `${prefix}${wanted}`;
    if (MODELS[prefixed]) return prefixed;
    const family = KNOWN_MODELS.find((id) => id.startsWith(prefixed));
    if (family) return family;
  }
  return name.trim();
}

export const emptyUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, webSearches: 0 });

// The price of one request's usage on a model. A long prompt, counted with its cache tokens,
// takes the higher rate card on models that have one.
export function cost(model: string, usage: Usage): number | null {
  const info = MODELS[model];
  if (!info) return null;
  const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
  const card = info.longPrompt && prompt > info.longPrompt.over ? info.longPrompt.multiplier : 1;
  const tokens =
    usage.input * info.input +
    usage.output * info.output +
    usage.cacheRead * info.cacheRead +
    usage.cacheWrite * info.cacheWrite;
  return (tokens * card) / 1_000_000 + usage.webSearches * info.webSearch;
}
