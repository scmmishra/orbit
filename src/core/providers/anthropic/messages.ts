import type Anthropic from "@anthropic-ai/sdk";
import type { AssistantBlock, AssistantMessage, Message, ServerTool, TextBlock, ImageBlock, UserBlock } from "../types";

// orbit's messages to and from the Anthropic API's. A block's fields that orbit has no name for,
// such as a thinking signature or citations, ride in `native` and come back as they were. A block
// orbit doesn't read at all, such as a server tool's result, is opaque and comes back whole.

type ApiMessage = Anthropic.Beta.Messages.BetaMessageParam;
type ApiBlock = Anthropic.Beta.Messages.BetaContentBlockParam;
type Fields = Record<string, unknown>;

// The block with the fields orbit has no name for, if there are any.
function withRest<T extends object>(block: T, rest: Fields): T {
  for (const _ in rest) return { ...block, native: rest };
  return block;
}

const opaque = (block: unknown) => ({ type: "opaque" as const, native: block });

const SERVER_TOOLS: readonly string[] = ["web_search", "web_fetch", "advisor"] satisfies ServerTool[];

// The server tool orbit knows by this name, or null. Dynamic web tools run searches from code the
// model writes. The searches are the part orbit shows, so the code execution itself stays opaque.
export const serverTool = (name: unknown) => (SERVER_TOOLS.includes(name as string) ? (name as ServerTool) : null);

function fromBlock(block: Fields): AssistantBlock | UserBlock {
  switch (block.type) {
    case "text": {
      const { type: _, text, ...rest } = block;
      return withRest({ type: "text", text: text as string }, rest);
    }
    case "thinking": {
      const { type: _, thinking, ...rest } = block;
      return withRest({ type: "thinking", text: thinking as string }, rest);
    }
    // Encrypted reasoning. It is thinking all the same: a compaction drops it with the rest.
    case "redacted_thinking":
      return { type: "thinking", text: "", native: block };
    case "image": {
      const { type: _, source, ...rest } = block as { type: string; source: Fields };
      if (source?.type !== "base64") return opaque(block);
      return withRest({ type: "image", mediaType: source.media_type as string, data: source.data as string }, rest);
    }
    case "tool_use": {
      const { type: _, id, name, input, ...rest } = block;
      return withRest({ type: "tool_call", id: id as string, name: name as string, input }, rest);
    }
    case "server_tool_use": {
      const name = serverTool(block.name);
      if (!name) return opaque(block);
      const { type: _, id, name: __, input, ...rest } = block;
      return withRest({ type: "server_call", id: id as string, name, input }, rest);
    }
    case "tool_result": {
      const { type: _, tool_use_id, content, is_error, ...rest } = block;
      const result = {
        type: "tool_result" as const,
        callId: tool_use_id as string,
        content: Array.isArray(content)
          ? (content.map((part) => fromBlock(part as Fields)) as (TextBlock | ImageBlock)[])
          : ((content ?? "") as string),
        ...("is_error" in block && { isError: is_error as boolean }),
      };
      return withRest(result, rest);
    }
    default:
      return opaque(block);
  }
}

function toBlock(block: AssistantBlock | UserBlock): ApiBlock {
  const native = block.native as Fields | undefined;
  switch (block.type) {
    case "text":
      return { type: "text", text: block.text, ...native };
    case "thinking":
      if (native?.type === "redacted_thinking") return native as unknown as ApiBlock;
      return { type: "thinking", thinking: block.text, ...native } as ApiBlock;
    case "image":
      return {
        type: "image",
        source: { type: "base64", media_type: block.mediaType as "image/png", data: block.data },
        ...native,
      };
    case "tool_call":
      return { type: "tool_use", id: block.id, name: block.name, input: block.input, ...native };
    case "server_call":
      return { type: "server_tool_use", id: block.id, name: block.name, input: block.input, ...native } as ApiBlock;
    case "tool_result":
      return {
        type: "tool_result",
        tool_use_id: block.callId,
        content: typeof block.content === "string" ? block.content : (block.content.map(toBlock) as never),
        ...(block.isError !== undefined && { is_error: block.isError }),
        ...native,
      };
    case "opaque":
      return block.native as ApiBlock;
  }
}

export function fromApiBlocks(blocks: readonly unknown[]): AssistantBlock[] {
  return blocks.map((block) => fromBlock(block as Fields) as AssistantBlock);
}

export function fromApi(message: ApiMessage): Message {
  if (typeof message.content === "string") {
    if (message.role === "user") return { role: "user", content: message.content };
    return { role: "assistant", content: [{ type: "text", text: message.content }] };
  }
  const content = (message.content ?? []).map((block) => fromBlock(block as unknown as Fields));
  return { role: message.role, content } as Message;
}

export function toApi(message: Message): ApiMessage {
  if (typeof message.content === "string") return { role: message.role, content: message.content };
  return { role: message.role, content: message.content.map(toBlock) };
}

// Sessions from before orbit had its own message types hold the API's messages, and only
// Anthropic sessions are that old. They are read once, when the session loads.
export const legacy = {
  // A stored message. A reply in which the API compacted the conversation, which sessions from
  // before orbit wrote its own summaries have, also gives the summary and the reply after it.
  message(stored: unknown): { message: Message; compaction?: { summary: string; reply: AssistantMessage } } {
    const api = stored as ApiMessage;
    const message = fromApi(api);
    if (api.role !== "assistant" || typeof api.content === "string") return { message };
    const index = api.content.findIndex((block) => block.type === "compaction");
    if (index === -1) return { message };
    const reply: AssistantMessage = { role: "assistant", content: fromApiBlocks(api.content.slice(index + 1)) };
    return { message, compaction: { summary: compactionText(api.content[index]), reply } };
  },

  // The API's summary in a stored compaction, or "" when it has none.
  summary(stored: unknown): string {
    const api = stored as ApiMessage | undefined;
    const block = Array.isArray(api?.content) ? api.content.find((part) => part.type === "compaction") : undefined;
    return block ? compactionText(block) : "";
  },
};

const compactionText = (block: ApiBlock) => String((block as { content?: unknown }).content ?? "");
