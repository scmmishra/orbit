import { systemPrompt } from "../src/core/agent/prompt";
import { Core } from "../src/core/host";
import type { ModelRequest } from "../src/core/providers/provider";
import type { Credential } from "../src/core/providers/types";
import { toolDefinitions } from "../src/core/tools";

// Read for each request, so a test that points ANTHROPIC_BASE_URL and ANTHROPIC_API_KEY at its own
// mock server reaches that server. The key is never a real one.
export const testCredential = async (): Promise<Credential> => ({
  type: "api_key",
  key: process.env.ANTHROPIC_API_KEY ?? "sk-ant-test",
  ...(process.env.ANTHROPIC_BASE_URL && { baseUrl: process.env.ANTHROPIC_BASE_URL }),
});

// A model request with orbit's system prompt and tools, as the loop sends one on Anthropic.
export const modelRequest = (fields: Pick<ModelRequest, "model" | "effort" | "messages"> & Partial<ModelRequest>) => ({
  system: systemPrompt("anthropic"),
  tools: toolDefinitions("anthropic", { subagent: fields.subagent }),
  ...fields,
});

// The core that in-process tests share. Its home is the throwaway folder from test/setup.ts.
// Scripts that tests spawn inherit that folder through ORBIT_HOME.
export const testCore = new Core({ home: process.env.ORBIT_HOME!, credential: testCredential });
