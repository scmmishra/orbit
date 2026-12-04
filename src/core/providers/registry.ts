import { anthropic } from "./anthropic";
import type { ProviderInfo } from "./provider";

// The providers clue can use. Each one's code lives in a folder of its own beside this file.
export const PROVIDERS = { anthropic } satisfies Record<string, ProviderInfo>;

export type ProviderId = keyof typeof PROVIDERS;

// The provider a new session uses.
export const DEFAULT_PROVIDER: ProviderId = "anthropic";

// What the user calls a provider's model, such as "Claude".
export const providerName = (id: ProviderId) => PROVIDERS[id].name;
