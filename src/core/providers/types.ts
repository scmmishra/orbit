// orbit's own types for what passes between the core and a model provider. The loop, sessions,
// compaction and tools use only these. Each provider maps them to and from its API.

// Messages. Each block may carry `native`: what only the session's provider reads, such as a
// thinking block's signature, or a field of its API that orbit has no name for. A provider gets
// back every block it made with `native` as it was, so it can send the block back unchanged.

export type TextBlock = { type: "text"; text: string; native?: unknown };
// The model's reasoning. `text` may be empty when the provider sends it only encrypted, in `native`.
export type ThinkingBlock = { type: "thinking"; text: string; native?: unknown };
// An image, base64 encoded.
export type ImageBlock = { type: "image"; mediaType: string; data: string; native?: unknown };
// A call of one of orbit's tools. Calls in one reply may run in parallel.
export type ToolCallBlock = { type: "tool_call"; id: string; name: string; input: unknown; native?: unknown };
// The tools a provider may run itself. A provider maps its own tools to these names, and keeps any
// other in an opaque block.
// - web_search: searches the web. Its input has a `query`.
// - web_fetch: reads a web page. Its input has a `url`.
// - advisor: asks the pair's advisor, a stronger model, for advice. Only a pair has one.
export type ServerTool = "web_search" | "web_fetch" | "advisor";
// A call of a tool the provider runs itself. Its result is the provider's own, in an opaque block.
export type ServerCallBlock = { type: "server_call"; id: string; name: ServerTool; input: unknown; native?: unknown };
export type ToolResultBlock = {
  type: "tool_result";
  callId: string;
  content: string | (TextBlock | ImageBlock)[];
  isError?: boolean;
  native?: unknown;
};
// A block only the provider reads, such as a server tool's result.
export type OpaqueBlock = { type: "opaque"; native: unknown };

export type UserBlock = TextBlock | ImageBlock | ToolResultBlock | OpaqueBlock;
export type AssistantBlock = TextBlock | ThinkingBlock | ToolCallBlock | ServerCallBlock | OpaqueBlock;
// A prompt without images is plain text.
export type UserMessage = { role: "user"; content: string | UserBlock[] };
export type AssistantMessage = { role: "assistant"; content: AssistantBlock[] };
export type Message = UserMessage | AssistantMessage;

// How a provider signs its requests, as the host gives it.
// - default: the provider finds a credential the way its own tools do, such as the Anthropic SDK
//   reading ANTHROPIC_API_KEY or a profile `ant auth login` saved.
// - api_key: a key the host holds.
// - oauth: an access token from a sign-in, such as to a ChatGPT plan. `account` is the account the
//   token acts for, on APIs that ask for it. The host refreshes the token before it expires.
// `baseUrl` sends the requests to another server than the provider's, such as a proxy.
export type Credential = (
  { type: "default" } | { type: "api_key"; key: string } | { type: "oauth"; token: string; account?: string }
) & { baseUrl?: string };

// A JSON Schema for a tool's input, which is always an object.
export type ToolSchema = {
  type: "object";
  properties?: Record<string, unknown>;
  required?: string[];
  [key: string]: unknown;
};

// A tool the model may call, as every provider receives it.
export type ToolDefinition = {
  name: string;
  description: string;
  schema: ToolSchema;
  // Strict sampling keeps the input valid against `schema`, on APIs that offer it.
  strict: boolean;
};

// Tokens one or more requests used, and the web searches a server ran for them.
export type Usage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  webSearches: number;
};

// What requests cost: their usage, and its price in dollars. The price is null for a model
// without known prices.
export type Spend = { usage: Usage; cost: number | null };

// Why a reply ended. A turn record stores the reason its last reply gave, and `orbit ask --json`
// prints it, so the names stay as they were.
// - end_turn: the model finished.
// - tool_use: the model waits for the results of its tool calls.
// - max_tokens: the reply hit the output limit, or the context window, and was cut off.
// - refusal: the model declined.
// - pause_turn: the provider paused a long server-side step. The same request goes on.
export type Stop = "end_turn" | "tool_use" | "max_tokens" | "refusal" | "pause_turn";

// One finished reply.
export type Reply = Spend & {
  message: AssistantMessage;
  stop: Stop;
  // Tokens in the context the reply read.
  context: number;
  // A server tool still waits for its result, so the next message may hold only tool results.
  resultsOnly: boolean;
};

// What a reply streams, in order. A provider runs some tools itself, such as a web search: those
// are server calls. `done` comes last, and only when the reply finished.
export type StreamEvent =
  | { type: "text"; delta: string }
  // The text block that streamed ended.
  | { type: "text_end" }
  | { type: "thinking"; delta: string }
  | { type: "call_start"; id: string; name: string; server: false }
  | { type: "call_start"; id: string; name: ServerTool; server: true }
  // The call's input as it arrived so far, as JSON text.
  | { type: "call_input"; id: string; json: string }
  // The input is whole. Null when it isn't a JSON object.
  | { type: "call_end"; id: string; input: Record<string, unknown> | null }
  // A server call's result arrived. `error` names why the call failed.
  | { type: "server_result"; id: string; error?: string }
  // What the request has used so far, in total. A request that fails still bills this.
  | ({ type: "usage" } & Spend)
  | { type: "done"; reply: Reply };

// The parts of a failed model call that orbit acts on.
// - aborted: the caller's signal stopped it.
// - broken_tool_input: a tool input arrived as JSON that doesn't parse. Asking again may work.
// - auth: the provider refused the credential.
// - rate_limit: the provider refused for now, for too many requests.
// - server: the provider had an error of its own.
// - other: anything else, such as a refused request or a lost connection.
export type ModelErrorKind = "aborted" | "broken_tool_input" | "auth" | "rate_limit" | "server" | "other";

// Every error a provider's model call throws, besides the host's own, such as missing credentials.
// `message` is the provider's whole message. `detail` is the part its API wrote, when there is one.
export class ModelError extends Error {
  constructor(
    readonly kind: ModelErrorKind,
    message: string,
    readonly status?: number,
    readonly detail?: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ModelError";
  }
}
