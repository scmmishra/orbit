import type { UndoStack } from "../agent/undo";
import type { ProviderId } from "../providers/registry";
import type { ImageBlock, TextBlock, ToolSchema } from "../providers/types";
import type { Session, SubagentInfo } from "../sessions/session";
import type { Core } from "../host";
import type { McpManager } from "../mcp/manager";
import type { Skill } from "../skills";

export type ToolResultContent = string | (TextBlock | ImageBlock)[];

export type ToolOutput = {
  content: ToolResultContent;
  isError?: boolean;
  // Full text kept in the session file for ctrl+o and read_tool_result.
  full?: string;
  diff?: string;
  added?: number;
  removed?: number;
  // Short outcome appended to the transcript line, such as "12 matches".
  note?: string;
  subagent?: SubagentInfo;
};

// A model and an effort the subagent call picked. Each one left out is the parent's.
export type SubagentChoice = { model?: string; effort?: string };

export type Question = { question: string; options: { label: string; description?: string }[]; multiple?: boolean };

export type ToolContext = {
  core: Core;
  cwd: string;
  session: Session;
  signal: AbortSignal;
  mcp: McpManager;
  skills: () => Skill[];
  // Modification time of each file when the model last read it.
  readStamps: Map<string, number>;
  undo: UndoStack;
  seenInstructions: Set<string>;
  ask: (question: Question) => Promise<string | null>;
  progress: (text: string) => void;
  subagent: (task: string, description: string, signal: AbortSignal, choice?: SubagentChoice) => Promise<ToolOutput>;
  interactive: boolean;
};

// Categories for the folded summary line: "3 tool calls  1 read  2 commands".
export type ToolKind =
  "read" | "search" | "edit" | "write" | "command" | "web" | "subagent" | "skill" | "mcp" | "question" | "result";

// `Input` is the shape `validate` lets through. Tools with different inputs share one list
// of `Tool`, whose input is `unknown`. `label` and `run` are methods because TypeScript
// lets a method in that list take a narrower input.
export type Tool<Input = unknown> = {
  name: string;
  // A tool that differs between providers, such as subagent with its models, describes itself
  // for the session's provider.
  description: string | ((provider: ProviderId) => string);
  // Every object in it sets `additionalProperties: false`, which strict sampling requires.
  schema: ToolSchema | ((provider: ProviderId) => ToolSchema);
  // Strict sampling keeps the input valid against `schema`, so the model can't write broken JSON.
  // Default true. A tool sets it to false when its schema can't be strict.
  strict?: boolean;
  kind: ToolKind;
  // Runs without permission checks in every mode.
  readOnly?: boolean;
  // Present-tense label while running and past-tense label once done. It also draws the
  // input still streaming in, so a field can be missing.
  label(input: Input, done: boolean): string;
  // Returns an error message when the input is unusable.
  validate: (input: unknown) => string | null;
  run(input: Input, context: ToolContext): Promise<ToolOutput>;
};

// A field of input nobody has checked yet, such as a tool call's arguments.
export function fieldOf(input: unknown, key: string): unknown {
  return input !== null && typeof input === "object" ? (input as Record<string, unknown>)[key] : undefined;
}

// Checks that every required field exists and has the declared primitive type.
export function checkFields(
  input: unknown,
  fields: Record<
    string,
    "string" | "number" | "boolean" | "object" | "array" | "string?" | "number?" | "boolean?" | "object?" | "array?"
  >,
) {
  if (!input || typeof input !== "object") return "Input must be a JSON object.";
  for (const [key, spec] of Object.entries(fields)) {
    const optional = spec.endsWith("?");
    const type = spec.replace("?", "");
    const value = fieldOf(input, key);
    if (value === undefined || value === null) {
      if (optional) continue;
      return `Missing required field "${key}".`;
    }
    const actual = Array.isArray(value) ? "array" : typeof value;
    if (actual !== type) return `Field "${key}" must be a ${type}.`;
  }
  return null;
}

export const MAX_RESULT_CHARS = 30_000;

// Keeps the head and tail of long output and says how to read the rest.
export function clip(text: string, toolUseId: string, max = MAX_RESULT_CHARS) {
  if (text.length <= max) return text;
  const head = text.slice(0, Math.floor(max * 0.6));
  const tail = text.slice(-Math.floor(max * 0.35));
  const omitted = text.length - head.length - tail.length;
  return `${head}\n\n[… ${omitted} characters omitted. Read them with read_tool_result id="${toolUseId}" and an offset.]\n\n${tail}`;
}
