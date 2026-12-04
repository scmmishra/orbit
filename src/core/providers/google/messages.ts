import { isObject } from "../../fs";
import type { AssistantBlock, AssistantMessage, ImageBlock, Message, TextBlock, UserBlock } from "../types";

// orbit's messages to and from the Interactions API's steps. A reply is a list of steps, such as a
// thought, a model output and function calls. Requests set `store: false`, so the API keeps nothing
// between them, and the next request sends every step back. A thought step carries the signature of
// the model's reasoning, and goes back unchanged, as aistudio.google.com/docs/thinking asks.

export type Step = Record<string, unknown>;

// What Google's thought-signature check takes in place of a signature, for function calls whose
// thought is gone, as after a compaction. Learned from fx (vercel-labs/fx, gemini_interactions_protocol.zig),
// which cites Google's thought-signature FAQ.
export const UNSIGNED_THOUGHT: Step = { type: "thought", signature: "skip_thought_signature_validator" };

// The text of a list of content items.
export const textOf = (content: unknown) =>
  Array.isArray(content)
    ? content
        .filter((item) => isObject(item) && item.type === "text")
        .map((item) => String((item as Step).text ?? ""))
        .join("")
    : "";

// What a search looked for, as orbit's web_search input.
export function searchInput(step: Step): { query?: string } {
  const queries = Array.isArray(step.queries) ? step.queries : [];
  const args = isObject(step.arguments) ? step.arguments : {};
  const query = queries[0] ?? (Array.isArray(args.queries) ? args.queries[0] : args.query);
  return typeof query === "string" ? { query } : {};
}

// One step of a reply as orbit's block. A thought and a search keep their whole step, which goes
// back unchanged. A model output whose content is all text keeps only the fields orbit has no name for.
export function fromStep(step: Step, callId: string): AssistantBlock {
  switch (step.type) {
    case "thought":
      return { type: "thinking", text: textOf(step.summary), native: step };
    case "model_output": {
      const content = Array.isArray(step.content) ? step.content : [];
      if (content.some((item) => !isObject(item) || item.type !== "text"))
        return { type: "text", text: textOf(content), native: step };
      const { type: _, content: __, ...fields } = step;
      return { type: "text", text: textOf(content), ...(Object.keys(fields).length && { native: fields }) };
    }
    case "function_call": {
      const { type: _, id: __, name, arguments: input, ...fields } = step;
      return {
        type: "tool_call",
        id: callId,
        name: String(name),
        input: isObject(input) ? input : {},
        ...(Object.keys(fields).length && { native: fields }),
      };
    }
    case "google_search_call":
      return { type: "server_call", id: String(step.id), name: "web_search", input: searchInput(step), native: step };
    default:
      return { type: "opaque", native: step };
  }
}

const contentOf = (blocks: (TextBlock | ImageBlock)[]) =>
  blocks.map((block) =>
    block.type === "text"
      ? { type: "text", text: block.text }
      : { type: "image", mime_type: block.mediaType, data: block.data },
  );

// A user message's steps: its text and images as one user input, and each tool result as a
// function result. A result names the function, which orbit's result doesn't, so `names` gives it
// by call id.
function userSteps(content: string | UserBlock[], names: Map<string, string>): Step[] {
  if (typeof content === "string") return [{ type: "user_input", content: [{ type: "text", text: content }] }];
  const steps: Step[] = [];
  let parts: (TextBlock | ImageBlock)[] = [];
  const flush = () => {
    if (parts.length) steps.push({ type: "user_input", content: contentOf(parts) });
    parts = [];
  };
  for (const block of content) {
    if (block.type === "text" || block.type === "image") parts.push(block);
    else if (block.type === "tool_result") {
      flush();
      const result =
        typeof block.content === "string" ? [{ type: "text", text: block.content }] : contentOf(block.content);
      steps.push({
        type: "function_result",
        call_id: block.callId,
        name: names.get(block.callId) ?? "",
        result,
        ...(block.isError && { is_error: true }),
      });
    } else {
      flush();
      steps.push(block.native as Step);
    }
  }
  flush();
  return steps;
}

// A reply's steps, in the order they came. Gemini refuses a function call without a thought before
// it, so a reply whose thoughts a compaction dropped sends the placeholder before its first call.
function assistantSteps(content: AssistantBlock[]): Step[] {
  const signed = content.some((block) => block.type === "thinking" && block.native);
  let placed = signed;
  return content.flatMap((block): Step[] => {
    const native = block.native as Step | undefined;
    switch (block.type) {
      case "thinking":
        return native ? [native] : [];
      case "text":
        if (native?.content) return [native];
        return [{ type: "model_output", content: [{ type: "text", text: block.text }], ...native }];
      case "tool_call": {
        const call = { type: "function_call", id: block.id, name: block.name, arguments: block.input, ...native };
        if (placed) return [call];
        placed = true;
        return [UNSIGNED_THOUGHT, call];
      }
      case "server_call":
      case "opaque":
        return [native!];
    }
  });
}

export function toInput(messages: Message[]): Step[] {
  const names = new Map<string, string>();
  return messages.flatMap((message) => {
    if (message.role === "user") return userSteps(message.content, names);
    for (const block of message.content) if (block.type === "tool_call") names.set(block.id, block.name);
    return assistantSteps(message.content);
  });
}

export const fromSteps = (steps: { step: Step; callId: string }[]): AssistantMessage => ({
  role: "assistant",
  content: steps.map(({ step, callId }) => fromStep(step, callId)),
});
