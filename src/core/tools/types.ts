import type { UndoStack } from "../agent/undo";
import type { ImageBlock, TextBlock, ToolSchema } from "../providers/types";
import type { Session } from "../sessions/session";
import type { Core } from "../host";
import type { Task } from "../kernel/kernel";

export type ToolResultContent = string | (TextBlock | ImageBlock)[];

export type ToolOutput = {
  content: ToolResultContent;
  isError?: boolean;
  // Full text kept in the session file for ctrl+o.
  full?: string;
  diff?: string;
  added?: number;
  removed?: number;
  // Short outcome appended to the transcript line, such as "12 matches".
  note?: string;
};

// What each file looked like after the edit tool last wrote it, and the entry that wrote it. A
// different file at the next edit means something else changed it.
export type EditStamps = Map<string, { mtime: number; entry: number }>;

export type ToolContext = {
  core: Core;
  cwd: string;
  session: Session;
  signal: AbortSignal;
  // The calling agent's place in the kernel: its rights, processes and watches.
  task: Task;
  editStamps: EditStamps;
  undo: UndoStack;
  seenInstructions: Set<string>;
  progress: (text: string) => void;
};

// Categories for the folded summary line: "3 tool calls  1 edit  2 commands".
export type ToolKind = "edit" | "command";

// `Input` is the shape `validate` lets through. Tools with different inputs share one list
// of `Tool`, whose input is `unknown`. `label` and `run` are methods because TypeScript
// lets a method in that list take a narrower input.
export type Tool<Input = unknown> = {
  name: string;
  description: string;
  // Every object in it sets `additionalProperties: false`, which strict sampling requires.
  schema: ToolSchema;
  kind: ToolKind;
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

// Keeps the head and tail of long output and says where the rest is.
export function clip(text: string, rest: string, max = MAX_RESULT_CHARS) {
  if (text.length <= max) return text;
  const head = text.slice(0, Math.floor(max * 0.6));
  const tail = text.slice(-Math.floor(max * 0.35));
  const omitted = text.length - head.length - tail.length;
  return `${head}\n\n[… ${omitted} characters omitted. ${rest}]\n\n${tail}`;
}
