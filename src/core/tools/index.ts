import type { ToolDefinition } from "../providers/types";
import { editFile, readFile, writeFile } from "./files";
import { capabilitySearch, mcpCall } from "./mcp";
import { askUser, readToolResult, subagent } from "./misc";
import { shell } from "./shell";
import { skillTool } from "./skills";
import type { Tool } from "./types";

// Fixed order: the tool list is part of the cached request prefix.
export const TOOLS: Tool[] = [
  readFile,
  writeFile,
  editFile,
  shell,
  subagent,
  skillTool,
  capabilitySearch,
  mcpCall,
  askUser,
  readToolResult,
];

const SUBAGENT_EXCLUDED = new Set(["subagent", "ask_user_question"]);

export const findTool = (name: string) => TOOLS.find((tool) => tool.name === name);

// The tools a request offers. A subagent can't start another subagent or ask the user.
export function toolDefinitions(options: { subagent?: boolean } = {}): ToolDefinition[] {
  const tools = options.subagent ? TOOLS.filter((tool) => !SUBAGENT_EXCLUDED.has(tool.name)) : TOOLS;
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    schema: tool.schema,
    strict: tool.strict ?? true,
  }));
}
