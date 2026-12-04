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
  // fx found Flash-Lite cleared 9 of 23 actions its reviewer must hold, and Hydrogen held all 23
  // (vercel-labs/fx, google_gemini_models.zig).
  quickModel: "gemini-4-hydrogen",
  webTools: ["web_search"],
  load: (credential) => import("./provider").then(({ GoogleProvider }) => new GoogleProvider(credential)),
} satisfies ProviderInfo;
