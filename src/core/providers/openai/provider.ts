import { isObject } from "../../fs";
import { VERSION } from "../../version";
import { cost, emptyUsage } from "../models";
import type { ModelRequest, Provider, QuickRequest } from "../provider";
import { serverEvents } from "../sse";
import { ModelError, type Credential, type ModelErrorKind, type Spend, type Stop, type StreamEvent } from "../types";
import { callInput, fromOutput, searchInput, toInput, type Item } from "./messages";
import { apiTools, fitsStrict } from "./tools";

// Requests to OpenAI's models through the Responses API, over fetch. An API key reaches
// api.openai.com. A ChatGPT sign-in reaches the ChatGPT backend that the Codex CLI uses, which takes
// the same requests. Each requirement of that backend below names where it was learned.

const API_URL = "https://api.openai.com/v1";
// Codex CLI: CHATGPT_CODEX_BASE_URL in codex-rs/model-provider-info. pi and OpenCode use it too.
const CHATGPT_URL = "https://chatgpt.com/backend-api/codex";
// The backend expects an `originator` on every request. Codex sends its own name, pi and OpenCode
// send theirs (codex-rs/login default_client.rs, pi's openai-codex-responses.js).
const ORIGINATOR = "clue";
// Retries of a request the API refused for now, before its reply starts.
const MAX_RETRIES = 3;
const RETRY_BASE_MS = 500;
// A wait the API asks for beyond this isn't worth holding the turn for.
const MAX_RETRY_WAIT_MS = 60_000;

// What one conversation keeps between requests: the key its requests share, so they reach the
// same prompt cache.
type Cache = { key: string };

type Target = { url: string; headers: Record<string, string>; plan: boolean };

// Where a credential's requests go, and how they are signed. A plan token never goes to the API's
// server, and an API key never to ChatGPT's, unless the host names another server.
function target(credential: Credential): Target {
  const json = { "content-type": "application/json" };
  if (credential.type === "oauth")
    return {
      url: credential.baseUrl ?? CHATGPT_URL,
      plan: true,
      headers: {
        ...json,
        authorization: `Bearer ${credential.token}`,
        originator: ORIGINATOR,
        // The backend bills the account the token names. Codex: CHATGPT_ACCOUNT_ID_HEADER in
        // codex-rs/http-client/src/openai_headers.rs.
        ...(credential.account && { "chatgpt-account-id": credential.account }),
      },
    };
  // As the OpenAI SDK does, the default credential is OPENAI_API_KEY.
  const key = credential.type === "api_key" ? credential.key : (process.env.OPENAI_API_KEY ?? "");
  return { url: credential.baseUrl ?? API_URL, plan: false, headers: { ...json, authorization: `Bearer ${key}` } };
}

// clue's efforts are the API's reasoning efforts by name, from low to max.
const reasoning = (effort: string) => ({ effort, summary: "auto" });

// The body every request shares. The ChatGPT backend takes only streamed requests that store
// nothing, and refuses an output limit (Codex's build_responses_request sends `stream: true` and
// `store: false` and no limit, and OpenCode's plugin removes the limit). Without storage, reasoning
// comes back encrypted, to send with the next request.
const baseBody = (model: string, instructions: string) => ({
  model,
  instructions,
  store: false,
  stream: true,
  include: ["reasoning.encrypted_content"],
});

function spendOf(model: string, plan: boolean, usage: Item | undefined, output: Item[]): Spend {
  const total = emptyUsage();
  const details = isObject(usage?.input_tokens_details) ? usage.input_tokens_details : {};
  const read = Number(details.cached_tokens ?? 0);
  const written = Number(details.cache_write_tokens ?? 0);
  // input_tokens counts the cached tokens and the cache writes as well.
  total.input = Math.max(0, Number(usage?.input_tokens ?? 0) - read - written);
  total.cacheRead = read;
  total.cacheWrite = written;
  total.output = Number(usage?.output_tokens ?? 0);
  total.webSearches = output.filter((item) => item.type === "web_search_call").length;
  // A ChatGPT plan covers what its sessions use.
  return { usage: total, cost: plan ? 0 : cost(model, total) };
}

function stopOf(response: Item, output: Item[]): Stop {
  if (response.status === "incomplete") {
    const reason = isObject(response.incomplete_details) ? response.incomplete_details.reason : undefined;
    return reason === "content_filter" ? "refusal" : "max_tokens";
  }
  const parts = output.flatMap((item) => (item.type === "message" && Array.isArray(item.content) ? item.content : []));
  if (parts.some((part) => isObject(part) && part.type === "refusal")) return "refusal";
  return output.some((item) => item.type === "function_call") ? "tool_use" : "end_turn";
}

// An API error code as one of clue's kinds.
function kindOfCode(code: unknown): ModelErrorKind {
  if (code === "rate_limit_exceeded" || code === "usage_limit_reached") return "rate_limit";
  if (code === "server_error" || code === "internal_error" || code === "server_is_overloaded") return "server";
  return "other";
}

function kindOfStatus(status: number): ModelErrorKind {
  if (status === 401) return "auth";
  if (status === 429) return "rate_limit";
  return status >= 500 ? "server" : "other";
}

// The API's words in an error body: `{ error: { message } }`, or `{ detail }` from the ChatGPT backend.
function errorDetail(body: unknown): { detail?: string; code?: unknown } {
  if (!isObject(body)) return {};
  const error = isObject(body.error) ? body.error : body;
  const detail = error.message ?? body.detail;
  return { detail: typeof detail === "string" ? detail : undefined, code: error.code ?? error.type };
}

async function httpError(response: Response) {
  const text = await response.text().catch(() => "");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {}
  const { detail, code } = errorDetail(body);
  const said = detail ?? (text.slice(0, 500) || response.statusText);
  const error = new ModelError(kindOfStatus(response.status), `${response.status} ${said}`, response.status, detail);
  return { error, code };
}

// How long to wait before the next try: what the API asks for, else a doubling backoff.
function retryWait(response: Response | null, attempt: number) {
  const ms = Number(response?.headers.get("retry-after-ms") ?? NaN);
  if (Number.isFinite(ms)) return ms;
  const seconds = Number(response?.headers.get("retry-after") ?? NaN);
  if (Number.isFinite(seconds)) return seconds * 1000;
  return RETRY_BASE_MS * 2 ** attempt;
}

const aborted = (cause?: unknown) => new ModelError("aborted", "Request was aborted.", undefined, undefined, { cause });

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(aborted());
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), reject(aborted())), { once: true });
  });
}

// Turns the API's stream events into clue's, for one reply.
class StreamReader {
  // The finished output items, by their place in the reply.
  readonly items = new Map<number, Item>();
  // Function calls still streaming, by item id: the call's id and its arguments so far.
  private calls = new Map<string, { id: string; json: string }>();
  response: Item | null = null;

  *read(type: string, event: Item): Generator<StreamEvent> {
    const item = isObject(event.item) ? event.item : null;
    if (type === "response.output_item.added" && item) {
      if (item.type === "function_call") {
        this.calls.set(String(item.id), { id: String(item.call_id), json: "" });
        yield { type: "call_start", id: String(item.call_id), name: String(item.name), server: false };
      } else if (item.type === "web_search_call")
        yield { type: "call_start", id: String(item.id), name: "web_search", server: true };
    } else if (type === "response.output_text.delta" || type === "response.refusal.delta") {
      yield { type: "text", delta: String(event.delta ?? "") };
    } else if (type === "response.reasoning_summary_text.delta") {
      yield { type: "thinking", delta: String(event.delta ?? "") };
    } else if (type === "response.reasoning_summary_part.added" && Number(event.summary_index) > 0) {
      yield { type: "thinking", delta: "\n\n" };
    } else if (type === "response.function_call_arguments.delta") {
      const call = this.calls.get(String(event.item_id));
      if (!call) return;
      call.json += String(event.delta ?? "");
      yield { type: "call_input", id: call.id, json: call.json };
    } else if (type === "response.output_item.done" && item) {
      this.items.set(Number(event.output_index ?? this.items.size), item);
      if (item.type === "message") yield { type: "text_end" };
      else if (item.type === "function_call") {
        const text = String(item.arguments ?? "");
        const input = callInput(text);
        if (!input) throw new ModelError("broken_tool_input", `The arguments of ${item.name} aren't a JSON object.`);
        yield { type: "call_end", id: String(item.call_id), input };
      } else if (item.type === "web_search_call") {
        const input = searchInput(item);
        if (input.query) yield { type: "call_input", id: String(item.id), json: JSON.stringify(input) };
        yield { type: "call_end", id: String(item.id), input };
        yield { type: "server_result", id: String(item.id), error: item.status === "failed" ? "failed" : undefined };
      }
    } else if (type === "response.completed" || type === "response.incomplete") {
      this.response = isObject(event.response) ? event.response : {};
    } else if (type === "response.failed" || type === "error") {
      const failure = isObject(event.response) && isObject(event.response.error) ? event.response.error : event;
      const message = String(failure.message ?? "The response failed.");
      throw new ModelError(kindOfCode(failure.code), message, undefined, message);
    }
  }

  // The reply's items in order. The ones the stream finished, or the final response's own.
  output(): Item[] {
    if (this.items.size) return [...this.items.entries()].sort(([a], [b]) => a - b).map(([, item]) => item);
    return Array.isArray(this.response?.output) ? (this.response.output as Item[]) : [];
  }
}

export class OpenAIProvider implements Provider {
  constructor(private credential: () => Promise<Credential>) {}

  async connect() {
    const { url } = target(await this.credential());
    try {
      fetch.preconnect(new URL(url).origin);
    } catch {}
  }

  conversation(): Cache {
    return { key: crypto.randomUUID() };
  }

  buildRequest(request: ModelRequest) {
    const cache = request.conversation as Cache | undefined;
    return {
      ...baseBody(request.model, request.system),
      input: toInput(request.messages),
      tools: apiTools(request.tools),
      tool_choice: "auto",
      parallel_tool_calls: true,
      reasoning: reasoning(request.effort),
      ...(cache && { prompt_cache_key: cache.key }),
    };
  }

  // Sends a request and returns the response once its reply starts. A refusal for now, a server
  // error or a lost connection is sent again, since no reply has begun.
  private async send(path: string, body: Item, signal: AbortSignal, cacheKey?: string) {
    const credential = await this.credential();
    const { url, headers, plan } = target(credential);
    // ChatGPT routes its prompt cache by this header (Codex: responses_session_id in core/src/client.rs).
    const sent = { ...headers, accept: "text/event-stream", ...(plan && cacheKey && { "session-id": cacheKey }) };
    for (let attempt = 0; ; attempt++) {
      let response: Response | null = null;
      let failure: ModelError;
      let code: unknown;
      try {
        response = await fetch(`${url}${path}`, { method: "POST", headers: sent, body: JSON.stringify(body), signal });
        if (response.ok) return { response, plan };
        ({ error: failure, code } = await httpError(response));
      } catch (error) {
        if (signal.aborted) throw aborted(error);
        failure = new ModelError("other", `Connection error: ${(error as Error).message}`, undefined, undefined, {
          cause: error,
        });
      }
      // A spent quota or plan limit stays spent, so asking again only fails again.
      const lasting = code === "insufficient_quota" || code === "usage_limit_reached";
      const passing = failure.kind === "rate_limit" || failure.kind === "server" || !response;
      const wait = retryWait(response, attempt);
      if (attempt >= MAX_RETRIES || lasting || !passing || wait > MAX_RETRY_WAIT_MS) throw failure;
      await sleep(wait, signal);
    }
  }

  // One request's events, ending with the finished response.
  private async *events(path: string, body: Item, signal: AbortSignal, reader: StreamReader, cacheKey?: string) {
    const { response, plan } = await this.send(path, body, signal, cacheKey);
    try {
      for await (const { data } of serverEvents(response.body!)) {
        if (data === "[DONE]") continue;
        const event = JSON.parse(data) as Item;
        yield* reader.read(String(event.type), event);
      }
    } catch (error) {
      if (signal.aborted) throw aborted(error);
      if (error instanceof ModelError) throw error;
      throw new ModelError("other", `The stream broke: ${(error as Error).message}`, undefined, undefined, {
        cause: error,
      });
    }
    if (!reader.response) throw new ModelError("other", "The stream ended before the response finished.");
    return plan;
  }

  async *stream(request: ModelRequest, signal: AbortSignal): AsyncGenerator<StreamEvent> {
    const reader = new StreamReader();
    const cache = request.conversation as Cache | undefined;
    const plan = yield* this.events("/responses", this.buildRequest(request), signal, reader, cache?.key);
    const output = reader.output();
    const response = reader.response!;
    const usage = isObject(response.usage) ? response.usage : undefined;
    const spend = spendOf(request.model, plan, usage, output);
    yield { type: "usage", ...spend };
    yield {
      type: "done",
      reply: {
        ...spend,
        message: fromOutput(output),
        stop: stopOf(response, output),
        context: Number(usage?.input_tokens ?? 0),
        resultsOnly: false,
      },
    };
  }

  async quick(request: QuickRequest, signal: AbortSignal) {
    const body = {
      ...baseBody(request.model, request.system),
      input: [{ role: "user", content: [{ type: "input_text", text: request.prompt }] }],
      reasoning: { effort: "low" },
      text: {
        format: { type: "json_schema", name: "answer", schema: request.schema, strict: fitsStrict(request.schema) },
      },
    };
    const reader = new StreamReader();
    for await (const _ of this.events("/responses", body, signal, reader));
    const message = fromOutput(reader.output()).content.find((block) => block.type === "text");
    return message?.type === "text" ? message.text : "";
  }

  // The API lists a model by id. The ChatGPT backend lists the models a plan may use, as the Codex
  // CLI reads them (codex-api/src/endpoint/models.rs, which adds its version as `client_version`).
  async checkModel(model: string, timeoutMs: number) {
    const credential = await this.credential();
    const { url, headers, plan } = target(credential);
    const path = plan ? `/models?client_version=${VERSION}` : `/models/${encodeURIComponent(model)}`;
    let response: Response;
    try {
      response = await fetch(`${url}${path}`, { headers, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw new ModelError("other", `Connection error: ${(error as Error).message}`, undefined, undefined, {
        cause: error,
      });
    }
    if (!response.ok) throw (await httpError(response)).error;
    if (!plan) return;
    const listed = (await response.json().catch(() => ({}))) as { models?: { slug?: string }[] };
    if (!listed.models?.some((entry) => entry.slug === model))
      throw new ModelError("other", `${model} isn't one of the models this ChatGPT plan offers.`);
  }
}
