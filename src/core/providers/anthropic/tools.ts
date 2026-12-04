import type Anthropic from "@anthropic-ai/sdk";
import type { ToolDefinition } from "../types";
import { CLAUDE_MODELS } from "./models";

type ApiTool = Anthropic.Beta.Messages.BetaToolUnion;

// orbit's tools as the API takes them, then the API's own server tools: web search and web fetch.
export function apiTools(tools: ToolDefinition[], model: string): ApiTool[] {
  const client: ApiTool[] = tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.schema,
    // Large inputs, such as file contents, stream as they are generated.
    eager_input_streaming: true,
    strict: tool.strict,
  }));
  const dynamic = CLAUDE_MODELS[model]?.dynamicWebTools ?? false;
  const server = (
    dynamic
      ? [
          { type: "web_search_20260209", name: "web_search" },
          { type: "web_fetch_20260209", name: "web_fetch" },
        ]
      : [
          { type: "web_search_20250305", name: "web_search" },
          { type: "web_fetch_20250910", name: "web_fetch" },
        ]
  ) as ApiTool[];
  return [...client, ...server];
}
