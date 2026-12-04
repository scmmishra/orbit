import { isObject } from "../../fs";
import type { ToolDefinition } from "../types";

// orbit's tools as the Responses API takes them, then its own web search, which orbit knows as web_search.

// Whether the API's strict mode can take a schema: every object lists all its properties as
// required and allows no others. An optional property, as many of orbit's tools have, rules it out.
export function fitsStrict(schema: unknown): boolean {
  if (!isObject(schema)) return true;
  if (Array.isArray(schema.anyOf) && !schema.anyOf.every(fitsStrict)) return false;
  if (schema.items !== undefined && !fitsStrict(schema.items)) return false;
  if (schema.type !== "object") return true;
  const properties = isObject(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  return (
    schema.additionalProperties === false &&
    Object.keys(properties).every((key) => required.includes(key)) &&
    Object.values(properties).every(fitsStrict)
  );
}

export function apiTools(tools: ToolDefinition[]) {
  return [
    ...tools.map((tool) => ({
      type: "function",
      name: tool.name,
      description: tool.description,
      parameters: tool.schema,
      strict: tool.strict && fitsStrict(tool.schema),
    })),
    { type: "web_search" },
  ];
}
