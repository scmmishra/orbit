import { promptText, type MessageParam } from "./core/sessions/session";

// /copy puts the raw Markdown of the last reply on the clipboard, so the gutters and
// line wraps on screen never reach it.

// The text of every assistant message since the last prompt the user typed.
export function lastReply(messages: readonly MessageParam[]) {
  const start = messages.findLastIndex((message) => promptText(message) !== null);
  return messages
    .slice(start + 1)
    .flatMap((message) =>
      message.role !== "assistant"
        ? []
        : typeof message.content === "string"
          ? [message.content]
          : message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])),
    )
    .join("\n\n")
    .trim();
}
