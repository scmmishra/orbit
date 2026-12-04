// Server-sent events, for providers that stream over plain fetch.
// https://html.spec.whatwg.org/multipage/server-sent-events.html#event-stream-interpretation

export type ServerEvent = { event: string; data: string };

// The events in a response body, in order. An event's data lines are joined with newlines. Comments
// and fields other than `event` and `data` are skipped, and an event without data is dropped.
export async function* serverEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<ServerEvent> {
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "";
  let data: string[] = [];
  const line = function* (text: string): Generator<ServerEvent> {
    if (text === "") {
      if (data.length) yield { event: event || "message", data: data.join("\n") };
      event = "";
      data = [];
      return;
    }
    if (text.startsWith(":")) return;
    const colon = text.indexOf(":");
    const field = colon === -1 ? text : text.slice(0, colon);
    const value = colon === -1 ? "" : text.slice(colon + 1).replace(/^ /, "");
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
  };
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let end: number;
    while ((end = buffer.indexOf("\n")) !== -1) {
      const text = buffer.slice(0, end).replace(/\r$/, "");
      buffer = buffer.slice(end + 1);
      yield* line(text);
    }
  }
  // A body may end without the blank line after its last event.
  buffer += decoder.decode();
  if (buffer) yield* line(buffer.replace(/\r$/, ""));
  yield* line("");
}
