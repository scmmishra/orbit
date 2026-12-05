import type { ModelInfo } from "./provider";
import { DEFAULT_PROVIDER, PROVIDERS, type ProviderId } from "./registry";
import type { Usage } from "./types";

// Every provider's models: what each is called, its context window and what it costs.

const PROVIDER_IDS = Object.keys(PROVIDERS) as ProviderId[];
const PROVIDER_LIST = Object.values(PROVIDERS);
const MODELS: Record<string, ModelInfo> = Object.assign({}, ...PROVIDER_LIST.map((provider) => provider.models));
const ALIASES: Record<string, string> = Object.assign({}, ...PROVIDER_LIST.map((provider) => provider.aliases));

export const KNOWN_MODELS = Object.keys(MODELS);

export const modelInfo = (id: string): ModelInfo | null => MODELS[id] ?? null;

// The provider that serves a model: the one that lists it, else the one whose prefix it has.
// A model no provider claims goes to the default provider, which reports whether it exists.
export function providerOf(id: string): ProviderId {
  const owner = PROVIDER_IDS.find((provider) => Object.hasOwn(PROVIDERS[provider].models, id));
  return owner ?? PROVIDER_IDS.find((provider) => id.startsWith(PROVIDERS[provider].prefix)) ?? DEFAULT_PROVIDER;
}

// A provider's models, in the order /model lists them.
export const providerModels = (provider: ProviderId) => Object.keys(PROVIDERS[provider].models);

// The model id the API takes: the executor of a pair, or the model itself.
export const apiModel = (id: string) => MODELS[id]?.executor ?? id;

export const advisorOf = (id: string) => MODELS[id]?.advisor ?? null;

// Below medium, the executor of a pair rarely asks its advisor.
export const PAIR_EFFORTS = ["medium", "high", "xhigh", "max"] as const;
export const pairEffort = <E extends string>(model: string, effort: E): E | "medium" =>
  advisorOf(model) && effort === "low" ? "medium" : effort;

// The longest reply orbit asks for. A request keeps room for it, so it isn't part of the usable window.
export const MAX_OUTPUT_TOKENS = 64_000;
// For a model orbit doesn't know: where orbit compacts, the Anthropic API's old default.
export const DEFAULT_COMPACT_AT = 150_000;

// Where orbit compacts a conversation on this model: 95% of the window left after the longest
// reply, about 889k tokens of 1M. The model folds its own context before that, and the meter
// shows it the size. This is only for a context that still fills up.
export function compactAt(id: string) {
  const info = MODELS[id] ?? MODELS[apiModel(id)];
  if (!info) return DEFAULT_COMPACT_AT;
  return Math.round((info.context - MAX_OUTPUT_TOKENS) * 0.95);
}

// A model's short name. For a model no provider lists, its id without the provider's prefix.
export const modelLabel = (id: string) => {
  if (MODELS[id]) return MODELS[id].label;
  const prefix = PROVIDER_LIST.find((provider) => id.startsWith(provider.prefix))?.prefix ?? "";
  return id.slice(prefix.length);
};

// A name as resolveModel compares it: lower case, with dashes for spaces and dots.
const normal = (name: string) => name.trim().toLowerCase().replace(/\s+/g, "-").replace(/\./g, "-");
const BY_NORMAL = new Map(KNOWN_MODELS.map((id) => [normal(id), id]));

// Accepts short names like "opus", "sonnet-5.5" or "sol" as well as full model ids.
export function resolveModel(name: string) {
  const wanted = normal(name);
  const exact = BY_NORMAL.get(wanted) ?? ALIASES[wanted];
  if (exact) return exact;
  for (const { prefix } of PROVIDER_LIST) {
    const prefixed = wanted.startsWith(prefix) ? wanted : `${prefix}${wanted}`;
    if (BY_NORMAL.has(prefixed)) return BY_NORMAL.get(prefixed)!;
    const family = KNOWN_MODELS.find((id) => normal(id).startsWith(prefixed));
    if (family) return family;
  }
  // A model whose family isn't in its id, such as "luna" for gpt-6-luna, is found by its label.
  return KNOWN_MODELS.find((id) => normal(MODELS[id].label).startsWith(wanted)) ?? name.trim();
}

export const emptyUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, webSearches: 0 });

// The price of one request's usage on a model. A long prompt, counted with its cache tokens,
// takes the long prompt's rates on models that have them.
export function cost(model: string, usage: Usage): number | null {
  const info = MODELS[model];
  if (!info) return null;
  const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
  const rates = info.longPrompt && prompt > info.longPrompt.over ? info.longPrompt : info;
  const tokens =
    usage.input * rates.input +
    usage.output * rates.output +
    usage.cacheRead * rates.cacheRead +
    usage.cacheWrite * rates.cacheWrite;
  return tokens / 1_000_000 + usage.webSearches * info.webSearch;
}
