import type { ToolDefinition } from "../types";

// orbit's tools as the Interactions API takes them, then Google Search, which orbit knows as
// web_search. Gemini 3 and 4 models take Search and function calls in one request
// (aistudio.google.com/docs/function-calling).
//
// `parameters` takes a JSON Schema. orbit's tools use only keywords the API documents (type,
// properties, required, items, enum, description), plus additionalProperties and minItems, which
// structured output documents. So the schemas go as they are.
export function apiTools(tools: ToolDefinition[]) {
  return [
    ...tools.map((tool) => ({
      type: "function",
      name: tool.name,
      description: tool.description,
      parameters: tool.schema,
    })),
    { type: "google_search" },
  ];
}
