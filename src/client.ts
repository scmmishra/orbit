import type Anthropic from "@anthropic-ai/sdk";
import { resolveAuth } from "./auth";

// The Anthropic client clue gives the core: one per process, made with the credentials auth.ts finds.

const API_ORIGIN = process.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com";

// Opens the TLS connection while the user types, so the first request skips the handshake.
export function preconnect() {
  try {
    fetch.preconnect(API_ORIGIN);
  } catch {}
}

export class MissingCredentials extends Error {
  constructor() {
    super("No Claude credentials. Run `clue login`, or set ANTHROPIC_API_KEY.");
  }
}

let clientPromise: Promise<Anthropic> | null = null;

// The SDK loads on the first call. A failed attempt is forgotten, so a later `clue login` takes effect.
export function getClient(): Promise<Anthropic> {
  clientPromise ??= (async () => {
    const [{ default: AnthropicClient }, auth] = await Promise.all([import("@anthropic-ai/sdk"), resolveAuth()]);
    if (auth.source === "none") throw new MissingCredentials();
    return new AnthropicClient({ apiKey: auth.apiKey, maxRetries: 3 });
  })();
  clientPromise.catch(() => (clientPromise = null));
  return clientPromise;
}
