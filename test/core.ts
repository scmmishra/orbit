import { systemPrompt } from "../src/core/agent/prompt";
import { UndoStack } from "../src/core/agent/undo";
import { Core } from "../src/core/host";
import { Kernel } from "../src/core/kernel/kernel";
import type { ModelRequest } from "../src/core/providers/provider";
import type { Credential } from "../src/core/providers/types";
import { Session } from "../src/core/sessions/session";
import { toolDefinitions } from "../src/core/tools";
import type { ToolContext } from "../src/core/tools/types";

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
  tools: toolDefinitions(),
  ...fields,
});

// The core that in-process tests share. Its home is the throwaway folder from test/setup.ts.
// Scripts that tests spawn inherit that folder through ORBIT_HOME.
export const testCore = new Core({ home: process.env.ORBIT_HOME!, credential: testCredential });

// What a tool runs with, outside the agent loop: a session in `cwd` and its own kernel. The
// sandbox is off unless `sandboxed` is set, as it is for a user in full-access mode.
export function toolContext(cwd: string, sandboxed = false): ToolContext {
  const session = Session.create(testCore, cwd, "anthropic");
  const kernel = new Kernel({ core: testCore, session, mcp: {} as never, unlimited: () => !sandboxed });
  kernel.root.hooks = {
    session,
    approveMcp: async () => null,
    userWaiting: () => false,
    contextShrank: () => {},
    runAgent: async () => ({ text: "", failed: false, usage: null, cost: 0, model: "" }),
  };
  const editStamps: ToolContext["editStamps"] = new Map();
  return {
    core: testCore,
    cwd: session.cwd,
    session,
    signal: new AbortController().signal,
    task: kernel.root,
    editStamps,
    undo: new UndoStack(editStamps),
    seenInstructions: new Set(),
    progress: () => {},
  };
}
