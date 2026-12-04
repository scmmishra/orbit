import type { ProviderInfo } from "../provider";
import { GEMINI_MODELS } from "./models";

// Google's Gemini models, through the Interactions API with an API key or a Google AI plan sign-in.
// Requests load on the first model call.
export const google = {
  name: "Gemini",
  models: GEMINI_MODELS,
  defaultModel: "gemini-4-neon",
  aliases: {},
  prefix: "gemini-",
  // fx found Flash-Lite cleared 9 of 23 actions its reviewer must hold, and Hydrogen held all 23
  // (vercel-labs/fx, google_gemini_models.zig). Both routes serve Hydrogen.
  quickModel: "gemini-4-hydrogen",
  webTools: ["web_search"],
  load: (credential) => import("./provider").then(({ GoogleProvider }) => new GoogleProvider(credential)),
  // Google approves one OAuth client per app, so the sign-in takes the host's.
  signIn: (client) => {
    if (!client) return Promise.reject(new Error("Google's sign-in needs the host's OAuth client"));
    return import("./sign-in").then(({ googleSignIn }) => googleSignIn(client));
  },
} satisfies ProviderInfo;
