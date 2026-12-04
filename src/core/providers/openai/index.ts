import type { ProviderInfo } from "../provider";
import { GPT_MODELS } from "./models";

// OpenAI's models, through the Responses API with an API key or a ChatGPT sign-in. Requests load on
// the first model call.
export const openai = {
  name: "OpenAI",
  models: GPT_MODELS,
  defaultModel: "gpt-6.2-sol",
  aliases: {},
  prefix: "gpt-",
  quickModel: "gpt-6-luna",
  webTools: ["web_search"],
  load: (credential) => import("./provider").then(({ OpenAIProvider }) => new OpenAIProvider(credential)),
  // Signs in to a ChatGPT plan, as the Codex CLI does.
  signIn: () => import("./sign-in").then(({ chatgptSignIn }) => chatgptSignIn()),
} satisfies ProviderInfo;
