import type { ProviderInfo } from "../provider";
import { GEMINI_MODELS } from "./models";

// Google's Gemini models, through the Interactions API with an API key. Requests load on the first
// model call.
export const google = {
  name: "Gemini",
  models: GEMINI_MODELS,
  defaultModel: "gemini-4-neon",
  aliases: {},
  prefix: "gemini-",
  quickModel: "gemini-3.5-flash-lite",
  webTools: ["web_search"],
  load: (credential) => import("./provider").then(({ GoogleProvider }) => new GoogleProvider(credential)),
} satisfies ProviderInfo;
