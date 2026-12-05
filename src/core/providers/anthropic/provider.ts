import type Anthropic from "@anthropic-ai/sdk";
import advisorPrompt from "../../../../prompts/advisor.md" with { type: "text" };
import { isObject } from "../../fs";
import { advisorOf, apiModel, cost, emptyUsage, MAX_OUTPUT_TOKENS, modelLabel, pairEffort } from "../models";
import type { ModelRequest, Provider, QuickRequest } from "../provider";
import { ModelError, type Credential, type Reply, type Spend, type Stop, type StreamEvent, type Usage } from "../types";
import { fromApiBlocks, serverTool, toApi } from "./messages";
import { CLAUDE_MODELS } from "./models";
import { MessageThread, threadErrorCode } from "./thread";
import { apiTools } from "./tools";

// Requests to Claude through the Anthropic API, signed with the credential the host gives.

type Sdk = typeof import("@anthropic-ai/sdk").default;
type ApiRequest = Anthropic.Beta.Messages.MessageCreateParamsStreaming;
type ApiMessage = Anthropic.Beta.Messages.BetaMessage;
type ApiMessageParam = Anthropic.Beta.Messages.BetaMessageParam;
type ApiUsage = {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  server_tool_use?: { web_search_requests?: number | null } | null;
  iterations?: ({ type: string } & ApiUsage)[] | null;
};

// The advisor's output per call, thinking included, and its calls per request.
const ADVISOR_MAX_TOKENS = 4096;
const ADVISOR_MAX_USES = 5;
const API_ORIGIN = "https://api.anthropic.com";
// A quick answer's output, thinking included.
const QUICK_MAX_TOKENS = 2048;
// Rejected optional features one request may drop before it gives up.
const MAX_FEATURE_RETRIES = 3;

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

// Added after the system prompt when a pair's executor can ask its advisor, such as "Opus 5.5".
// The text is fixed for each pair, so a pair's requests keep the same cached prefix.
const advisorGuidance = (advisor: string) => advisorPrompt.trimEnd().replaceAll("{{advisor}}", advisor);

// An advisor's answer in the history. The API accepts one only with the advisor beta.
const holdsAdvice = (messages: ApiMessageParam[]) =>
  messages.some(
    (message) =>
      Array.isArray(message.content) && message.content.some((block) => block.type === "advisor_tool_result"),
  );

function addUsage(total: Usage, usage: ApiUsage) {
  total.input += usage.input_tokens ?? 0;
  total.output += usage.output_tokens ?? 0;
  total.cacheRead += usage.cache_read_input_tokens ?? 0;
  total.cacheWrite += usage.cache_creation_input_tokens ?? 0;
  total.webSearches += usage.server_tool_use?.web_search_requests ?? 0;
}

// What one response cost in tokens: the executor's requests. An advisor's are priced in
// responseCost but not counted here.
function responseUsage(usage: ApiUsage) {
  const total = emptyUsage();
  addUsage(total, usage);
  return total;
}

// What one response cost. Each request in it is priced on its own rate card, at its own model's
// rates. The top-level usage is the sum of the executor's requests. When the iterations list
// those, each is priced alone, since a long-prompt card applies per request. Advisor calls are
// only in the iterations, never in the top-level usage.
export function responseCost(model: string, usage: ApiUsage): number | null {
  const iterations = usage.iterations ?? [];
  const requests = iterations.some((entry) => entry.type === "message")
    ? iterations.filter((entry) => entry.type === "message")
    : [usage];
  const extra = iterations.filter((entry) => entry.type === "advisor_message");
  let total = (usage.server_tool_use?.web_search_requests ?? 0) * (CLAUDE_MODELS[model]?.webSearch ?? 0);
  for (const entry of [...requests, ...extra]) {
    const counts = emptyUsage();
    addUsage(counts, entry);
    // Web searches are counted once, from the top level.
    counts.webSearches = 0;
    const own = (entry as { model?: unknown }).model;
    const price = cost(typeof own === "string" ? own : model, counts);
    if (price === null) return null;
    total += price;
  }
  return total;
}

const spendOf = (model: string, usage: ApiUsage): Spend => ({
  usage: responseUsage(usage),
  cost: responseCost(model, usage),
});

// The size of the context in a response. A response can take several requests, such as around an
// advisor call, and the last `message` entry is the latest.
export function contextTokens(usage: Anthropic.Beta.Messages.BetaUsage) {
  const last = usage.iterations?.findLast((entry) => entry.type === "message") ?? usage;
  return (last.input_tokens ?? 0) + (last.cache_read_input_tokens ?? 0) + (last.cache_creation_input_tokens ?? 0);
}

// A server tool call with no result block yet. The next user message must then hold only tool results.
export function awaitsServerTool(content: Anthropic.Beta.Messages.BetaContentBlock[]) {
  const answered = new Set(content.flatMap((block) => ("tool_use_id" in block ? [block.tool_use_id] : [])));
  return content.some((block) => block.type === "server_tool_use" && !answered.has(block.id));
}

// The API's stop reasons in orbit's terms. orbit sets no stop sequences. A reply cut off by the
// context window is cut off like one at the output limit.
function stopOf(reason: string | null): Stop {
  if (reason === "tool_use" || reason === "max_tokens" || reason === "refusal" || reason === "pause_turn")
    return reason;
  if (reason === "model_context_window_exceeded") return "max_tokens";
  return "end_turn";
}

// A tool input as streamed, or null when it isn't a JSON object.
function strictJson(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text || "{}");
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

// Turns the API's stream events into orbit's, for one reply.
class StreamReader {
  // The blocks of the reply, by index. `call` is set on a call orbit streams.
  private blocks = new Map<number, { type: string; id?: string; call: boolean; json: string }>();
  // The usage the stream reported so far: message_start's, then each message_delta's fields on top.
  private usage: Anthropic.Beta.Messages.BetaUsage | null = null;

  constructor(private model: string) {}

  *read(event: Anthropic.Beta.Messages.BetaRawMessageStreamEvent): Generator<StreamEvent> {
    if (event.type === "message_start") {
      this.usage = structuredClone(event.message.usage);
      yield { type: "usage", ...spendOf(this.model, this.usage) };
    } else if (event.type === "message_delta" && this.usage) {
      for (const [key, value] of Object.entries(event.usage))
        if (value !== null && value !== undefined) Object.assign(this.usage, { [key]: value });
      yield { type: "usage", ...spendOf(this.model, this.usage) };
    } else if (event.type === "content_block_start") {
      const block = event.content_block;
      const server = block.type === "server_tool_use" ? serverTool(block.name) : null;
      const entry = {
        type: block.type,
        id: (block as { id?: string }).id,
        call: block.type === "tool_use" || !!server,
        json: "",
      };
      this.blocks.set(event.index, entry);
      if (block.type === "tool_use") yield { type: "call_start", id: block.id, name: block.name, server: false };
      else if (block.type === "server_tool_use" && server) {
        yield { type: "call_start", id: block.id, name: server, server: true };
        // With dynamic web tools the whole input arrives here and no deltas follow.
        const input = (block as { input?: unknown }).input;
        if (isObject(input) && Object.keys(input).length) {
          entry.json = JSON.stringify(input);
          yield { type: "call_input", id: block.id, json: entry.json };
        }
      } else if (block.type === "web_search_tool_result" || block.type === "web_fetch_tool_result") {
        yield { type: "server_result", id: block.tool_use_id };
      } else if ((block.type as string) === "advisor_tool_result") {
        const answer = block as unknown as { tool_use_id: string; content?: { type?: string; error_code?: string } };
        const failed = answer.content?.type === "advisor_tool_result_error";
        yield {
          type: "server_result",
          id: answer.tool_use_id,
          error: failed ? (answer.content?.error_code ?? "error") : undefined,
        };
      }
    } else if (event.type === "content_block_delta") {
      const block = this.blocks.get(event.index);
      const delta = event.delta;
      if (delta.type === "text_delta") yield { type: "text", delta: delta.text };
      else if (delta.type === "thinking_delta") yield { type: "thinking", delta: delta.thinking };
      else if (delta.type === "input_json_delta" && block?.id && block.call) {
        block.json += delta.partial_json;
        yield { type: "call_input", id: block.id, json: block.json };
      }
    } else if (event.type === "content_block_stop") {
      const block = this.blocks.get(event.index);
      if (block?.type === "text") yield { type: "text_end" };
      else if (block?.id && block.call) yield { type: "call_end", id: block.id, input: strictJson(block.json) };
    }
  }
}

export class AnthropicProvider implements Provider {
  // Optional features that some accounts, models or proxies reject. When the API refuses one,
  // the provider drops it for the rest of its life and retries.
  private features = { progressNotes: true, fallbacks: true };
  private sdk: Promise<Sdk> | null = null;
  // The client for the credential it was made with, as JSON.
  private made: { credential: string; client: Promise<Anthropic> } | null = null;

  constructor(private credential: () => Promise<Credential>) {}

  async connect() {
    const credential = await this.credential();
    try {
      fetch.preconnect(credential.baseUrl ?? API_ORIGIN);
    } catch {}
    await this.client(credential);
  }

  // The client for the host's credential. The SDK loads with the first one.
  private async client(credential?: Credential) {
    credential ??= await this.credential();
    const key = JSON.stringify(credential);
    if (this.made?.credential !== key) {
      const options = {
        maxRetries: 3,
        // Left out, the SDK reads ANTHROPIC_BASE_URL.
        ...(credential.baseUrl && { baseURL: credential.baseUrl }),
        // Left out, the SDK reads ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN or an `ant` profile.
        ...(credential.type === "api_key" && { apiKey: credential.key }),
        ...(credential.type === "oauth" && { authToken: credential.token }),
      };
      this.made = { credential: key, client: this.loadSdk().then((Sdk) => new Sdk(options)) };
    }
    return this.made.client;
  }

  conversation(revision: () => number) {
    return new MessageThread(revision);
  }

  buildRequest(options: ModelRequest) {
    const model = apiModel(options.model);
    const info = CLAUDE_MODELS[model];
    const messages = options.messages.map(toApi);
    const betas: string[] = [];
    // Subagents work without the advisor. A summary keeps it, so its tools and system prompt match
    // the turns it summarizes and it reads their cache.
    const advisor = options.subagent ? null : advisorOf(options.model);
    // The system prompt and tool list are identical in every session on a model, so the start of
    // every request is already in Claude's cache. The breakpoint goes on the last system block.
    const system: Anthropic.Beta.Messages.BetaTextBlockParam[] = [{ type: "text", text: options.system }];
    if (advisor) system.push({ type: "text", text: advisorGuidance(capitalize(modelLabel(advisor))) });
    system.at(-1)!.cache_control = { type: "ephemeral" };
    const request: ApiRequest = {
      model,
      max_tokens: MAX_OUTPUT_TOKENS,
      stream: true,
      system,
      tools: apiTools(options.tools, model),
      messages,
      // Caches the conversation tail, so each turn reads the turns before it.
      cache_control: { type: "ephemeral" },
      output_config: { effort: pairEffort(options.model, options.effort) },
    };
    if (advisor) {
      request.tools!.push({
        type: "advisor_20260301",
        name: "advisor",
        model: advisor,
        max_tokens: ADVISOR_MAX_TOKENS,
        max_uses: ADVISOR_MAX_USES,
        // Each call sends the whole conversation, so its prefix is worth caching.
        caching: { type: "ephemeral", ttl: "5m" },
      } as unknown as Anthropic.Beta.Messages.BetaToolUnion);
    }
    if (advisor || holdsAdvice(messages)) betas.push("advisor-tool-2026-03-01");
    if (this.features.progressNotes && info?.progressNotes) {
      request.thinking = { type: "adaptive", display: "updates" };
      betas.push("thinking-display-updates-2026-08-18");
    } else {
      request.thinking = { type: "adaptive", display: "summarized" };
    }
    if (this.features.fallbacks && info?.fallbacks) {
      (request as { fallbacks?: unknown }).fallbacks = "default";
      betas.push("server-side-fallback-2026-07-01");
    }
    if (betas.length) request.betas = betas;
    return request;
  }

  // Drops the optional feature a 400 names. Returns false when it names none: most 400s
  // are about the request itself, and retrying those without a feature would only fail again.
  dropRejectedFeature(error: unknown) {
    const message = String((error as Error)?.message ?? "").toLowerCase();
    if (this.features.fallbacks && message.includes("fallback")) return !(this.features.fallbacks = false);
    if (this.features.progressNotes && (message.includes("display") || message.includes("updates")))
      return !(this.features.progressNotes = false);
    return false;
  }

  async *stream(request: ModelRequest, signal: AbortSignal): AsyncGenerator<StreamEvent> {
    const thread = request.conversation as MessageThread | undefined;
    const client = await this.client();
    let featureRetries = 0;
    while (true) {
      const body = this.buildRequest(request);
      const response = client.beta.messages.stream(thread ? thread.prepare(body) : body, { signal });
      if (thread) response.on("finalMessage", (message) => thread.record(message));
      const reader = new StreamReader(request.model);
      let started = false;
      try {
        for await (const event of response) {
          started = true;
          yield* reader.read(event);
        }
        yield { type: "done", reply: this.reply(request.model, await response.finalMessage()) };
        return;
      } catch (error) {
        if (started || signal.aborted) throw await this.modelError(error);
        // The API refused the request before the reply began, so sending it again costs nothing.
        // A thread error names fields such as `fallbacks`, and the feature check matches error
        // text, so the thread decides alone whether such a request goes out again.
        if (threadErrorCode(error) !== null) {
          if (thread?.recover(error)) continue;
          throw await this.modelError(error);
        }
        const Sdk = await this.loadSdk();
        if (
          error instanceof Sdk.BadRequestError &&
          featureRetries < MAX_FEATURE_RETRIES &&
          this.dropRejectedFeature(error)
        ) {
          featureRetries += 1;
          continue;
        }
        // A proxy or account may refuse the thread without naming it.
        if (thread?.retryUnthreaded(error)) continue;
        throw await this.modelError(error);
      }
    }
  }

  private reply(model: string, message: ApiMessage): Reply {
    return {
      message: { role: "assistant", content: fromApiBlocks(message.content) },
      stop: stopOf(message.stop_reason),
      ...spendOf(model, message.usage),
      context: contextTokens(message.usage),
      resultsOnly: awaitsServerTool(message.content),
    };
  }

  // Caches a resumed conversation while the user types. max_tokens 0 runs the
  // prefill and writes the cache without generating a reply.
  async warmCache(options: ModelRequest, signal: AbortSignal) {
    if (options.messages.length === 0) return null;
    const client = await this.client();
    const request = this.buildRequest(options);
    const {
      stream: _stream,
      cache_control: _cache,
      fallbacks: _fallbacks,
      ...rest
    } = request as ApiRequest & {
      fallbacks?: unknown;
    };
    const messages = request.messages;
    // Breakpoint on the last block shared with the real request. The block is copied, since an
    // opaque block is the session's own object.
    const last = messages[messages.length - 1];
    const content = last.content ?? [];
    const breakpoint = { cache_control: { type: "ephemeral" as const } };
    if (typeof content === "string") last.content = [{ type: "text", text: content, ...breakpoint }];
    else if (content.length)
      last.content = [...content.slice(0, -1), { ...content[content.length - 1], ...breakpoint }];
    messages.push({ role: "user", content: "warmup" });
    try {
      const response = await client.beta.messages.create(
        { ...rest, messages, max_tokens: 0 } as Anthropic.Beta.Messages.MessageCreateParamsNonStreaming,
        { signal },
      );
      return spendOf(options.model, response.usage);
    } catch (error) {
      throw await this.modelError(error);
    }
  }

  async quick(request: QuickRequest, signal: AbortSignal) {
    const client = await this.client();
    try {
      const response = await client.messages.create(
        {
          model: request.model,
          max_tokens: QUICK_MAX_TOKENS,
          output_config: { effort: "low", format: { type: "json_schema", schema: request.schema } },
          system: request.system,
          messages: [{ role: "user", content: request.prompt }],
        },
        { signal },
      );
      return response.content.find((block) => block.type === "text")?.text ?? "";
    } catch (error) {
      throw await this.modelError(error);
    }
  }

  async checkModel(model: string, timeoutMs: number) {
    const client = await this.client();
    try {
      await client.models.retrieve(model, {}, { timeout: timeoutMs, maxRetries: 0 });
    } catch (error) {
      throw await this.modelError(error);
    }
  }

  // The SDK is loaded once a request has run, so this resolves at once on an error path.
  private loadSdk() {
    return (this.sdk ??= import("@anthropic-ai/sdk").then((module) => module.default));
  }

  // The SDK's errors in orbit's terms. Others, such as the host's missing credentials, pass as they are.
  private async modelError(error: unknown) {
    const Sdk = await this.loadSdk();
    if (!(error instanceof Sdk.AnthropicError)) return error;
    const status = error instanceof Sdk.APIError ? error.status : undefined;
    const detail = (error as { error?: { error?: { message?: string } } }).error?.error?.message;
    // A tool input that isn't valid JSON, such as one with a raw tab inside a string. Strict tools
    // should not produce one, but a tool may not be strict. The SDK parses each input when its block
    // ends, and wraps the SyntaxError in an error that only names it in text.
    const kind =
      error instanceof Sdk.APIUserAbortError
        ? "aborted"
        : error.message.startsWith("Unable to parse tool parameter JSON")
          ? "broken_tool_input"
          : status === 401
            ? "auth"
            : status === 429
              ? "rate_limit"
              : status !== undefined && status >= 500
                ? "server"
                : "other";
    return new ModelError(kind, error.message, status, detail, { cause: error });
  }
}
