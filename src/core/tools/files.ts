import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { nestedInstructions } from "../agent/context";
import { snapshotFile } from "../agent/undo";
import type { ImageBlock } from "../providers/types";
import { checkFields, fieldOf, type Tool, type ToolContext } from "./types";

const MAX_IMAGE_EDGE = 1568;
export const MAX_IMAGE_BYTES = 3_500_000;
const MEDIA_TYPES: Partial<Record<Bun.Image.Format, "image/png" | "image/jpeg" | "image/gif" | "image/webp">> = {
  png: "image/png",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

export const absolute = (cwd: string, path: string) => (isAbsolute(path) ? path : resolve(cwd, path));
export const display = (cwd: string, path: string) => {
  const rel = relative(cwd, absolute(cwd, path));
  return rel && !rel.startsWith("..") ? rel : path;
};

const mtime = (file: string) => statSync(file).mtimeMs;

// Claude scales images above about 1568 px anyway, so shrinking here sends fewer bytes and tokens.
export const isLargeImage = (width: number, height: number) => Math.max(width, height) > MAX_IMAGE_EDGE;
export const shrinkImage = (image: Bun.Image) =>
  image
    .resize(MAX_IMAGE_EDGE, MAX_IMAGE_EDGE, { fit: "inside", withoutEnlargement: true })
    .webp({ quality: 85 })
    .toBase64();

// An image as the model receives it.
export async function encodeImage(file: string, size: number) {
  const image = Bun.file(file).image();
  const { width, height, format } = await image.metadata();
  // The bytes decide the type: the API refuses a wrong one, and the block stays in the session.
  const type = MEDIA_TYPES[format];
  const large = !type || isLargeImage(width, height) || size > MAX_IMAGE_BYTES;
  const data = large ? await shrinkImage(image) : Buffer.from(await Bun.file(file).bytes()).toString("base64");
  const block: ImageBlock = { type: "image", mediaType: large ? "image/webp" : type!, data };
  return { block, width, height, large };
}

function withNestedInstructions(context: ToolContext, path: string, text: string) {
  const notes = nestedInstructions(context.cwd, path, context.seenInstructions);
  return notes.length ? `${text}\n\n${notes.join("\n\n")}` : text;
}

// A unified-style diff of one replacement, with a little context.
// One replacement as a hunk. Line numbers come from the text around it in each version.
function replacementDiff(before: string, after: string, span: Span, afterIndex: number) {
  const oldStart = before.slice(0, span.start).split("\n").length;
  const newStart = after.slice(0, afterIndex).split("\n").length;
  const oldLines = before.slice(span.start, span.end).split("\n");
  const newLines = span.text.split("\n");
  const beforeLines = before.split("\n");
  const afterLines = after.split("\n");
  const CONTEXT = 2;
  const out: string[] = [];
  for (let line = Math.max(1, oldStart - CONTEXT); line < oldStart; line++)
    out.push(`  ${line} ${beforeLines[line - 1]}`);
  oldLines.forEach((text, offset) => out.push(`- ${oldStart + offset} ${text}`));
  newLines.forEach((text, offset) => out.push(`+ ${newStart + offset} ${text}`));
  const resume = newStart + newLines.length;
  for (let line = resume; line < resume + CONTEXT && line <= afterLines.length; line++)
    out.push(`  ${line} ${afterLines[line - 1]}`);
  return { lines: out, added: newLines.length, removed: oldLines.length };
}

type Edit = { old_string: string; new_string: string };
// A range of the original file and the text that replaces it.
type Span = { start: number; end: number; text: string };

// Where one edit applies in the file, or why it can't.
function locate(before: string, edit: Edit, path: string): Span | string {
  if (edit.old_string === "") return "old_string is empty. Only a single edit may have an empty old_string.";
  if (edit.old_string === edit.new_string) return "old_string and new_string are the same.";
  const start = before.indexOf(edit.old_string);
  if (start === -1) return `old_string was not found in ${path}. Check whitespace and look at the file again.`;
  const count = before.split(edit.old_string).length - 1;
  if (count > 1) return `old_string appears ${count} times in ${path}. Add surrounding lines to make it unique.`;
  return { start, end: start + edit.old_string.length, text: edit.new_string };
}

// Creates the file, or replaces all of it.
function writeWhole(input: { path: string }, content: string, file: string, context: ToolContext, changed: string) {
  const exists = existsSync(file);
  const before = exists ? readFileSync(file, "utf8") : "";
  const previous = snapshotFile(file);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  wrote(file, previous, context);
  const added = content.split("\n").length;
  return {
    content: withNestedInstructions(
      context,
      file,
      `${exists ? "Replaced" : "Created"} ${input.path} (${added} lines).${changed}`,
    ),
    diff: content
      .split("\n")
      .map((line, index) => `+ ${index + 1} ${line}`)
      .join("\n"),
    added,
    removed: exists ? before.split("\n").length : 0,
  };
}

// After every write: the undo stack, the stamp that shows a later change from outside, and the
// file's watch, which must not report the tool's own write.
function wrote(file: string, previous: ReturnType<typeof snapshotFile>, context: ToolContext) {
  context.undo.record(file, previous);
  context.editStamps.set(file, { mtime: mtime(file), entry: context.task.entry });
  context.task.noteEdit(file);
}

export const edit: Tool<{ path: string; edits: Edit[] }> = {
  name: "edit",
  description:
    "Change a file by replacing exact text. Put every change to one file in one call. Each old_string must match the file exactly, including whitespace, and must be unique. Each edit matches against the original file, so edits can't overlap or build on each other. If one edit fails, the file stays unchanged. To create a file, or to replace a whole file, send one edit with an empty old_string and the full contents as new_string.",
  schema: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path, relative to the working folder or absolute." },
      edits: {
        type: "array",
        description: "The replacements to make.",
        minItems: 1,
        items: {
          type: "object",
          properties: {
            old_string: { type: "string", description: "Exact text to replace. Empty to write the whole file." },
            new_string: { type: "string", description: "Replacement text." },
          },
          required: ["old_string", "new_string"],
          additionalProperties: false,
        },
      },
    },
    required: ["path", "edits"],
    additionalProperties: false,
  },
  kind: "edit",
  label: (input, done) => `${done ? "Edited" : "Editing"} ${input.path}`,
  validate: (input) => {
    const problem = checkFields(input, { path: "string", edits: "array" });
    if (problem) return problem;
    const edits = fieldOf(input, "edits") as unknown[];
    if (edits.length === 0) return "edits needs at least one edit.";
    for (const edit of edits) {
      const invalid = checkFields(edit, { old_string: "string", new_string: "string" });
      if (invalid) return invalid;
    }
    return null;
  },
  async run(input, context) {
    const file = absolute(context.cwd, input.path);
    const refusal = context.task.writeRefusal(file);
    if (refusal) return { content: `orbit can't write ${input.path}: ${refusal}.`, isError: true };
    // The model has no read tool, so the kernel only knows the file as its own last write left it.
    const stamp = context.editStamps.get(file);
    const changed =
      stamp && existsSync(file) && stamp.mtime !== mtime(file)
        ? ` This file changed outside since entry ${stamp.entry}.`
        : "";
    const whole = input.edits.length === 1 && input.edits[0].old_string === "";
    if (whole) return writeWhole(input, input.edits[0].new_string, file, context, changed);
    if (!existsSync(file))
      return {
        content: `No file at ${input.path}. Send one edit with an empty old_string to create it.`,
        isError: true,
      };
    const before = readFileSync(file, "utf8");
    const spans: Span[] = [];
    for (const [index, edit] of input.edits.entries()) {
      const located = locate(before, edit, input.path);
      if (typeof located === "string") {
        return { content: input.edits.length > 1 ? `Edit ${index + 1}: ${located}` : located, isError: true };
      }
      spans.push(located);
    }
    spans.sort((a, b) => a.start - b.start);
    if (spans.some((span, index) => index > 0 && span.start < spans[index - 1].end)) {
      return { content: `Edits overlap in ${input.path}. Merge them into one edit.`, isError: true };
    }
    let after = "";
    let position = 0;
    const starts = spans.map((span) => {
      after += before.slice(position, span.start);
      const start = after.length;
      after += span.text;
      position = span.end;
      return start;
    });
    after += before.slice(position);
    const previous = snapshotFile(file);
    writeFileSync(file, after);
    wrote(file, previous, context);
    const hunks = spans.map((span, index) => replacementDiff(before, after, span, starts[index]));
    const places = spans.length > 1 ? ` (${spans.length} places)` : "";
    return {
      content: withNestedInstructions(context, file, `Edited ${input.path}${places}.${changed}`),
      diff: hunks.flatMap((hunk) => hunk.lines).join("\n"),
      added: hunks.reduce((sum, hunk) => sum + hunk.added, 0),
      removed: hunks.reduce((sum, hunk) => sum + hunk.removed, 0),
    };
  },
};
