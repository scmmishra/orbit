import { anthropic } from "./anthropic";
import { google } from "./google";
import { openai } from "./openai";
import type { OAuthClient, ProviderInfo } from "./provider";

// The providers orbit can use. Each one's code lives in a folder of its own beside this file.
export const PROVIDERS = { anthropic, openai, google } satisfies Record<string, ProviderInfo>;

export type ProviderId = keyof typeof PROVIDERS;

// The provider of a model that no provider claims, by its table or its prefix.
export const DEFAULT_PROVIDER: ProviderId = "anthropic";

// What the user calls a provider's model, such as "Claude".
export const providerName = (id: ProviderId) => PROVIDERS[id].name;

// A provider's sign-in to its own plan, or null when it has none.
export const providerSignIn = (id: ProviderId, client?: OAuthClient) =>
  (PROVIDERS[id] as ProviderInfo).signIn?.(client) ?? null;
