import { isObject } from "../../fs";
import type { AssistantBlock, AssistantMessage, Message, UserBlock } from "../types";

// orbit's messages to and from the Responses API's items. A reply is a list of output items, such as
// reasoning, a message and function calls, and the next request sends them back as input items.
// Requests set `store: false`, so the API keeps nothing between them and every item goes back whole.

export type Item = Record<string, unknown>;

const opaque = (item: Item) => ({ type: "opaque" as const, native: item });

// The fields of an item that orbit has no name for, if there are any.
function rest(item: Item, known: string[]) {
  const fields = Object.fromEntries(Object.entries(item).filter(([key]) => !known.includes(key)));
  return Object.keys(fields).length ? fields : undefined;
}

const partsText = (parts: unknown, type: string) =>
  Array.isArray(parts)
    ? parts
        .filter((part) => isObject(part) && part.type === type)
        .map((part) => String((part as Item).text ?? ""))
        .join("")
    : "";

// The function call's arguments, or null when they aren't a JSON object.
export function callInput(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text || "{}");
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

// What a web search looked for, as orbit's web_search input.
export function searchInput(item: Item): { query?: string } {
  const action = isObject(item.action) ? item.action : {};
  return typeof action.query === "string" ? { query: action.query } : {};
}

// One output item as orbit's block. Reasoning and web searches keep their whole item, which goes
// back unchanged. A message keeps its id and annotations, a call its item id.
export function fromItem(item: Item): AssistantBlock {
  switch (item.type) {
    case "reasoning": {
      const summary = Array.isArray(item.summary) ? (item.summary as Item[]) : [];
      return { type: "thinking", text: summary.map((part) => String(part.text ?? "")).join("\n\n"), native: item };
    }
    case "message": {
      const parts = Array.isArray(item.content) ? (item.content as Item[]) : [];
      const text = partsText(parts, "output_text") || partsText(parts, "refusal");
      const annotations = parts.flatMap((part) => (Array.isArray(part.annotations) ? part.annotations : []));
      const native = {
        ...rest(item, ["type", "role", "content", "status"]),
        ...(annotations.length && { annotations }),
      };
      return { type: "text", text, ...(Object.keys(native).length && { native }) };
    }
    case "function_call": {
      const native = rest(item, ["type", "call_id", "name", "arguments", "status"]);
      const input = callInput(String(item.arguments ?? "")) ?? {};
      return { type: "tool_call", id: String(item.call_id), name: String(item.name), input, ...(native && { native }) };
    }
    case "web_search_call":
      return { type: "server_call", id: String(item.id), name: "web_search", input: searchInput(item), native: item };
    default:
      return opaque(item);
  }
}

export const fromOutput = (items: Item[]): AssistantMessage => ({ role: "assistant", content: items.map(fromItem) });

function userItems(content: string | UserBlock[]): Item[] {
  if (typeof content === "string") return [{ role: "user", content: [{ type: "input_text", text: content }] }];
  const items: Item[] = [];
  let parts: Item[] = [];
  const flush = () => {
    if (parts.length) items.push({ role: "user", content: parts });
    parts = [];
  };
  for (const block of content) {
    if (block.type === "text") parts.push({ type: "input_text", text: block.text });
    else if (block.type === "image") parts.push(imagePart(block.mediaType, block.data));
    else if (block.type === "tool_result") {
      flush();
      const output =
        typeof block.content === "string"
          ? block.content
          : block.content.map((part) =>
              part.type === "text" ? { type: "input_text", text: part.text } : imagePart(part.mediaType, part.data),
            );
      items.push({ type: "function_call_output", call_id: block.callId, output });
    } else {
      flush();
      items.push(block.native as Item);
    }
  }
  flush();
  return items;
}

const imagePart = (mediaType: string, data: string) => ({
  type: "input_image",
  image_url: `data:${mediaType};base64,${data}`,
  detail: "auto",
});

// A reply's items. The API pairs a message or call with the reasoning item before it, by item id.
// A compaction drops reasoning from the messages it keeps, so a reply without its reasoning goes
// back without item ids, and without its web searches, which can't go back without theirs.
function assistantItems(content: AssistantBlock[]): Item[] {
  const paired = content.some((block) => block.type === "thinking" && block.native);
  return content.flatMap((block): Item[] => {
    const native = block.native as Item | undefined;
    switch (block.type) {
      case "thinking":
        return native ? [native] : [];
      case "text": {
        if (!paired || !native?.id) return [{ role: "assistant", content: block.text }];
        const { annotations = [], ...fields } = native;
        return [
          {
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: block.text, annotations }],
            ...fields,
          },
        ];
      }
      case "tool_call": {
        const { id, ...fields } = native ?? {};
        return [
          {
            type: "function_call",
            call_id: block.id,
            name: block.name,
            arguments: JSON.stringify(block.input),
            ...fields,
            ...(paired && id !== undefined && { id }),
          },
        ];
      }
      case "server_call":
        return paired && native ? [native] : [];
      case "opaque":
        return [native!];
    }
  });
}

export const toInput = (messages: Message[]): Item[] =>
  messages.flatMap((message) =>
    message.role === "user" ? userItems(message.content) : assistantItems(message.content),
  );
