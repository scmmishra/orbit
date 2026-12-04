import type { Effort } from "../settings";
import type { Credential, Message, ServerTool, Spend, StreamEvent, ToolDefinition } from "./types";

// What a model provider implements. A provider owns everything about its API: how a request is
// built and sent, how its replies, usage and errors map to orbit's types, its models and prices,
// and its own features, such as server tools or prompt caching.

// What each kind of token costs, in dollars per million tokens.
export type Rates = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

// One model the provider serves, with the rates of a prompt that isn't long.
export type ModelInfo = Rates & {
  label: string;
  // Dollars per web search a server tool runs.
  webSearch: number;
  // A prompt over `over` tokens bills every token at these rates instead.
  longPrompt?: Rates & { over: number };
  // The context window, in tokens.
  context: number;
  // A pair: `executor` does the work, and asks `advisor`, a stronger model, on hard steps.
  executor?: string;
  advisor?: string;
};

// What a provider keeps for one conversation between its requests, such as Anthropic's message
// thread. Only the provider that made it reads it.
export type Conversation = object;

export type ModelRequest = {
  model: string;
  effort: Effort;
  // The system prompt. Each provider puts it where its API takes it.
  system: string;
  tools: ToolDefinition[];
  messages: Message[];
  // A subagent's request. A subagent works alone, without a pair's advisor.
  subagent?: boolean;
  conversation?: Conversation;
};

export type QuickRequest = {
  model: string;
  system: string;
  prompt: string;
  // The JSON Schema the answer follows.
  schema: Record<string, unknown>;
};

export interface Provider {
  // Reads the credential, loads the client and opens its connection, so the first request waits
  // for none of them. Throws the host's error when there is no credential.
  connect(): Promise<void>;
  // Starts what the provider keeps for one conversation. `revision` goes up each time the
  // conversation changes other than by an addition at its end.
  conversation(revision: () => number): Conversation;
  // One request, streamed. A failure throws a ModelError.
  stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<StreamEvent>;
  // Caches a conversation without a reply, so the next request reads it. Null when there is
  // nothing to cache. Only a provider whose cache a request must write has it.
  warmCache?(request: ModelRequest, signal: AbortSignal): Promise<Spend | null>;
  // A short answer in JSON, such as a permission review, from a fast model at low effort.
  // Returns the answer's text. Throws a ModelError when the call fails.
  quick(request: QuickRequest, signal: AbortSignal): Promise<string>;
  // Asks the API whether it serves a model. Throws a ModelError when it doesn't.
  checkModel(model: string, timeoutMs: number): Promise<void>;
}

// The tokens a sign-in gives. The host keeps them, refreshes them before `expiresAt`, a time in
// milliseconds, and gives `access` to the provider as an oauth credential for `account`. `native`
// is what only the sign-in reads, such as the key Google's tokens are bound to. The host keeps it
// with the tokens and gives it back to `refresh()` unchanged.
export type SignInTokens = { access: string; refresh: string; expiresAt: number; account?: string; native?: unknown };

// An OAuth client the host registered with a provider, for a sign-in that ships none of its own.
export type OAuthClient = { id: string; secret: string };

// A provider's sign-in to its own plan, by OAuth with PKCE in the browser. It keeps nothing, and
// makes no requests but to the sign-in server. The host opens the page, listens on the loopback
// address for the browser's redirect, and keeps the tokens.
export interface SignIn {
  // The ports the redirect may come back on, in the order to try them.
  ports: number[];
  redirectUri(port: number): string;
  // The page that asks the user to sign in, and what the host holds until the redirect.
  authorize(redirectUri: string): { url: string; state: string; verifier: string };
  // Tokens for the code that the redirect carries.
  exchange(code: string, verifier: string, redirectUri: string, signal?: AbortSignal): Promise<SignInTokens>;
  refresh(tokens: SignInTokens, signal?: AbortSignal): Promise<SignInTokens>;
}

// What the core knows of a provider before its code loads.
export type ProviderInfo = {
  // What the user calls the model in notices, such as "Claude declined this request".
  name: string;
  // Its models by id, in the order /model lists them.
  models: Record<string, ModelInfo>;
  // The model a session on this provider uses when it knows no other.
  defaultModel: string;
  // Short names for some of its models, such as "sonnet+opus".
  aliases: Record<string, string>;
  // What its model ids start with. A short name may leave it out.
  prefix: string;
  // The fast model that quick requests use.
  quickModel: string;
  // The web tools it runs itself on every model, in the order the system prompt names them.
  webTools: Exclude<ServerTool, "advisor">[];
  // Loads its code. The provider asks `credential` before each request, and makes a new client
  // when the answer changes.
  load(credential: () => Promise<Credential>): Promise<Provider>;
  // Loads its sign-in, for a provider that has one. A sign-in without a client of its own, such as
  // Google's, takes the host's.
  signIn?(client?: OAuthClient): Promise<SignIn>;
};
