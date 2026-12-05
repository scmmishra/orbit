import type { ToolDefinition } from "../providers/types";
import { edit } from "./files";
import { shell } from "./shell";
import type { Tool } from "./types";

// The model has two tools. Everything else is a program it runs through the shell, or a file it
// reads there. Fixed order: the tool list is part of the cached request prefix.
export const TOOLS: Tool[] = [shell, edit];

export const findTool = (name: string) => TOOLS.find((tool) => tool.name === name);

// The tools every request offers.
export const toolDefinitions = (): ToolDefinition[] =>
  TOOLS.map((tool) => ({ name: tool.name, description: tool.description, schema: tool.schema, strict: true }));
