import type { ProviderInfo } from "../provider";
import { legacy } from "./messages";
import { CLAUDE_MODELS, PAIR_ALIASES } from "./models";

// Claude, through the Anthropic API. Requests and the SDK load on the first model call.
const info = {
  models: CLAUDE_MODELS,
  aliases: PAIR_ALIASES,
  prefix: "claude-",
  quickModel: "claude-haiku-5-5",
  load: (credential) => import("./provider").then(({ AnthropicProvider }) => new AnthropicProvider(credential)),
} satisfies ProviderInfo;

// Sessions saved before clue had its own message types are all Anthropic's, so only this provider
// reads them.
export const anthropic = { ...info, legacy };
