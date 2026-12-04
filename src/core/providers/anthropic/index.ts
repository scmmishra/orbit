import type { ProviderInfo } from "../provider";
import { CLAUDE_MODELS, PAIR_ALIASES } from "./models";

// Claude, through the Anthropic API. Requests and the SDK load on the first model call.
export const anthropic = {
  models: CLAUDE_MODELS,
  aliases: PAIR_ALIASES,
  prefix: "claude-",
  load: (client) => import("./provider").then(({ AnthropicProvider }) => new AnthropicProvider(client)),
} satisfies ProviderInfo;
