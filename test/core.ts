import { Core } from "../src/core/host";

// A new client for each request, so a test that points ANTHROPIC_BASE_URL and ANTHROPIC_API_KEY at
// its own mock server reaches that server. The SDK reads both when the client is made.
export async function testClient() {
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  return new Anthropic({ maxRetries: 3 });
}

// The core that in-process tests share. Its home is the throwaway folder from test/setup.ts.
// Scripts that tests spawn inherit that folder through CLUE_HOME.
export const testCore = new Core({ home: process.env.CLUE_HOME!, client: testClient });
