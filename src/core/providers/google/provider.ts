import { isObject } from "../../fs";
import { VERSION } from "../../version";
import { connectionError, jsonEvents, kindOfStatus, post, type Refusal } from "../http";
import { cost, emptyUsage } from "../models";
import type { ModelRequest, Provider, QuickRequest } from "../provider";
import { ModelError, type Credential, type ModelErrorKind, type Spend, type Stop, type StreamEvent } from "../types";
import { fromSteps, searchInput, textOf, toInput, type Step } from "./messages";
import { GEMINI_MODELS, thinkingLevel } from "./models";
import { apiTools } from "./tools";

// Requests to Gemini models through the Interactions API, over fetch. Google calls it the
// recommended interface since June 2026 (aistudio.google.com/docs/interactions). An API key goes in
// the x-goog-api-key header, as the API reference shows. A Google AI plan's token goes as a bearer
// token to the per-user quota route, which takes the same body. That route and its header were
// learned from fx (vercel-labs/fx, google_gemini.zig), which sends no DPoP proof on it, and names
// itself in the User-Agent, by which Google tells apps apart. orbit names itself on both routes.

const API_URL = "https://generativelanguage.googleapis.com/v1beta";

type Target = { url: string; path: string; headers: Record<string, string>; plan: boolean };

// Where a credential's requests go, and how they are signed. As Google's SDKs do, the default
// credential is GEMINI_API_KEY.
function target(credential: Credential): Target {
  const json = { "content-type": "application/json", "user-agent": `orbit/${VERSION}` };
  const url = credential.baseUrl ?? API_URL;
  if (credential.type === "oauth")
    return {
      url,
      path: "/interactions:createPerUserQuota",
      plan: true,
      headers: { ...json, authorization: `Bearer ${credential.token}` },
    };
  const key = credential.type === "api_key" ? credential.key : (process.env.GEMINI_API_KEY ?? "");
  return { url, path: "/interactions", plan: false, headers: { ...json, "x-goog-api-key": key } };
}

// The body every request shares. The API keeps nothing, so each request sends the whole
// conversation, and a stored interaction can't be continued by id.
const baseBody = (model: string, system: string) => ({ model, store: false, stream: true, system_instruction: system });

const count = (usage: Step | undefined, name: string) => Number(usage?.[name] ?? 0);

function spendOf(model: string, plan: boolean, usage: Step | undefined, steps: Step[]): Spend {
  const total = emptyUsage();
  // The prompt's tokens count its cached part. Thoughts bill as output, and a search's results as input.
  const read = count(usage, "total_cached_tokens");
  total.input = Math.max(0, count(usage, "total_input_tokens") + count(usage, "total_tool_use_tokens") - read);
  total.cacheRead = read;
  total.output = count(usage, "total_output_tokens") + count(usage, "total_thought_tokens");
  total.webSearches = steps.filter((step) => step.type === "google_search_call").length;
  // A Google AI plan covers what its sessions use.
  return { usage: total, cost: plan ? 0 : cost(model, total) };
}

// An error code from the stream as one of orbit's kinds. The reference names the code a URI, so
// orbit matches the words in it.
function kindOfCode(code: unknown): ModelErrorKind {
  const text = String(code ?? "").toLowerCase();
  if (/unauthenticated|unauthorized|permission_denied/.test(text)) return "auth";
  if (/resource_exhausted|rate_limit|too_many_requests/.test(text)) return "rate_limit";
  if (/internal|unavailable|overloaded|server_error|deadline/.test(text)) return "server";
  return "other";
}

// A refused request. Google's errors are `{ error: { code, message, status, details } }`. What orbit
// reads in them was learned from fx's classifier (vercel-labs/fx, gemini_errors.zig): a bad key is a
// 400 with the reason API_KEY_INVALID, and a 429 whose quota id has "PerDay" stays spent until the
// next day. A 403 is a missing scope, a disabled API or an account without access, which the user
// fixes with other credentials, so it counts as auth.
async function refusal(response: Response): Promise<Refusal> {
  const text = await response.text().catch(() => "");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {}
  const error = isObject(body) && isObject(body.error) ? body.error : {};
  const details = Array.isArray(error.details) ? error.details.filter(isObject) : [];
  const detail = typeof error.message === "string" ? error.message : undefined;
  const badKey = details.some((item) => item.reason === "API_KEY_INVALID");
  const kind = badKey || response.status === 403 ? "auth" : kindOfStatus(response.status);
  const daily = details.some(
    (item) =>
      Array.isArray(item.violations) &&
      item.violations.some((violation) => isObject(violation) && /PerDay/i.test(String(violation.quotaId))),
  );
  const said = detail ?? (text.slice(0, 500) || response.statusText);
  return { error: new ModelError(kind, `${response.status} ${said}`, response.status, detail), lasting: daily };
}

// Turns the API's stream events into orbit's, for one reply.
class StreamReader {
  // The reply's steps by index, as they build up, with the id orbit gives each function call.
  readonly steps = new Map<number, { step: Step; callId: string }>();
  // Function calls' arguments as they stream, by step index.
  private args = new Map<number, string>();
  interaction: Step | null = null;

  *read(event: Step): Generator<StreamEvent> {
    const index = Number(event.index);
    const delta = isObject(event.delta) ? event.delta : {};
    switch (event.event_type) {
      case "step.start":
        if (isObject(event.step)) yield* this.start(index, { ...event.step });
        return;
      case "step.delta":
        yield* this.delta(index, delta);
        return;
      case "step.stop":
        yield* this.stop(index);
        return;
      case "interaction.completed":
        this.interaction = isObject(event.interaction) ? event.interaction : {};
        return;
      case "error": {
        const failure = isObject(event.error) ? event.error : {};
        const message = String(failure.message ?? "The interaction failed.");
        throw new ModelError(kindOfCode(failure.code), message, undefined, message);
      }
    }
  }

  // A function call's id is the API's. A call without one, or with one an earlier call of the
  // reply took, gets its own, which its result then names.
  private callId(step: Step) {
    const id = typeof step.id === "string" ? step.id : "";
    const taken = [...this.steps.values()].some((entry) => entry.callId === id);
    return id && !taken ? id : `call_${crypto.randomUUID()}`;
  }

  private *start(index: number, step: Step): Generator<StreamEvent> {
    const callId = step.type === "function_call" ? this.callId(step) : "";
    this.steps.set(index, { step, callId });
    if (step.type === "model_output") {
      const text = textOf(step.content);
      if (text) yield { type: "text", delta: text };
    } else if (step.type === "thought") {
      const text = textOf(step.summary);
      if (text) yield { type: "thinking", delta: text };
    } else if (step.type === "function_call") {
      yield { type: "call_start", id: callId, name: String(step.name), server: false };
      const input = isObject(step.arguments) && Object.keys(step.arguments).length ? step.arguments : null;
      this.args.set(index, input ? JSON.stringify(input) : "");
      if (input) yield { type: "call_input", id: callId, json: this.args.get(index)! };
    } else if (step.type === "google_search_call") {
      yield { type: "call_start", id: String(step.id), name: "web_search", server: true };
    } else if (step.type === "google_search_result") {
      yield { type: "server_result", id: String(step.call_id), error: step.is_error ? "failed" : undefined };
    }
  }

  private *delta(index: number, delta: Step): Generator<StreamEvent> {
    const entry = this.steps.get(index);
    if (!entry) return;
    const { step } = entry;
    if (delta.type === "text") {
      const text = String(delta.text ?? "");
      step.content = appendText(step.content, text);
      yield { type: "text", delta: text };
    } else if (delta.type === "thought_summary" && isObject(delta.content)) {
      if (delta.content.type !== "text")
        step.summary = [...(Array.isArray(step.summary) ? step.summary : []), delta.content];
      else {
        const text = String(delta.content.text ?? "");
        step.summary = appendText(step.summary, text);
        yield { type: "thinking", delta: text };
      }
    } else if (delta.type === "thought_signature") {
      step.signature = `${step.signature ?? ""}${delta.signature ?? ""}`;
    } else if (delta.type === "arguments_delta") {
      const json = `${this.args.get(index) ?? ""}${delta.arguments ?? ""}`;
      this.args.set(index, json);
      yield { type: "call_input", id: entry.callId, json };
    } else if (delta.type === step.type) {
      // A built-in tool's step, such as a search, may arrive in its delta. It goes back as it came.
      const { type: _, ...fields } = delta;
      Object.assign(step, fields);
      if (step.type === "google_search_result")
        yield { type: "server_result", id: String(step.call_id), error: step.is_error ? "failed" : undefined };
    }
  }

  private *stop(index: number): Generator<StreamEvent> {
    const entry = this.steps.get(index);
    if (!entry) return;
    const { step, callId } = entry;
    if (step.type === "model_output") yield { type: "text_end" };
    else if (step.type === "function_call") {
      const input = parseArgs(this.args.get(index) ?? "");
      if (!input) throw new ModelError("broken_tool_input", `The arguments of ${step.name} aren't a JSON object.`);
      step.arguments = input;
      yield { type: "call_end", id: callId, input };
    } else if (step.type === "google_search_call") {
      const input = searchInput(step);
      if (input.query) yield { type: "call_input", id: String(step.id), json: JSON.stringify(input) };
      yield { type: "call_end", id: String(step.id), input };
    }
  }

  // The reply's steps in order.
  output() {
    return [...this.steps.entries()].sort(([a], [b]) => a - b).map(([, entry]) => entry);
  }
}

// Content items with `text` added to the last text item, so a streamed text goes back as one item.
function appendText(items: unknown, text: string) {
  const list = Array.isArray(items) ? [...items] : [];
  const last = list.at(-1);
  if (isObject(last) && last.type === "text") list[list.length - 1] = { ...last, text: `${last.text ?? ""}${text}` };
  else list.push({ type: "text", text });
  return list;
}

// A function call's arguments, or null when they aren't a JSON object.
function parseArgs(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text || "{}");
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

// How an interaction ended. `requires_action` waits for function results. `incomplete` ran out of
// output tokens. A failed or cancelled one throws.
function stopOf(interaction: Step, steps: Step[]): Stop {
  if (interaction.status === "failed" || interaction.status === "cancelled") {
    const failure = isObject(interaction.error) ? interaction.error : {};
    const message = String(failure.message ?? `The interaction ${interaction.status}.`);
    throw new ModelError(kindOfCode(failure.code), message, undefined, message);
  }
  if (interaction.status === "incomplete") return "max_tokens";
  return steps.some((step) => step.type === "function_call") ? "tool_use" : "end_turn";
}

export class GoogleProvider implements Provider {
  constructor(private credential: () => Promise<Credential>) {}

  async connect() {
    const { url } = target(await this.credential());
    try {
      fetch.preconnect(new URL(url).origin);
    } catch {}
  }

  // The API keeps nothing between requests, so a conversation holds nothing either.
  conversation() {
    return {};
  }

  buildRequest(request: ModelRequest) {
    return {
      ...baseBody(request.model, request.system),
      input: toInput(request.messages),
      tools: apiTools(request.tools),
      generation_config: { thinking_level: thinkingLevel(request.model, request.effort), thinking_summaries: "auto" },
    };
  }

  // One request's events, ending with the finished interaction.
  private async *events(body: Step, signal: AbortSignal, reader: StreamReader) {
    const { url, path, headers, plan } = target(await this.credential());
    const sent = { headers: { ...headers, accept: "text/event-stream" }, body: JSON.stringify(body) };
    const response = await post(`${url}${path}`, sent, signal, refusal);
    for await (const event of jsonEvents(response, signal)) yield* reader.read(event);
    if (!reader.interaction) throw new ModelError("other", "The stream ended before the interaction finished.");
    return plan;
  }

  async *stream(request: ModelRequest, signal: AbortSignal): AsyncGenerator<StreamEvent> {
    const reader = new StreamReader();
    const plan = yield* this.events(this.buildRequest(request), signal, reader);
    const output = reader.output();
    const steps = output.map((entry) => entry.step);
    const interaction = reader.interaction!;
    const stop = stopOf(interaction, steps);
    const usage = isObject(interaction.usage) ? interaction.usage : undefined;
    const spend = spendOf(request.model, plan, usage, steps);
    yield { type: "usage", ...spend };
    yield {
      type: "done",
      reply: {
        ...spend,
        message: fromSteps(output),
        stop,
        context: count(usage, "total_input_tokens"),
        resultsOnly: false,
      },
    };
  }

  async quick(request: QuickRequest, signal: AbortSignal) {
    const body = {
      ...baseBody(request.model, request.system),
      input: [{ type: "user_input", content: [{ type: "text", text: request.prompt }] }],
      generation_config: { thinking_level: "low" },
      response_format: { type: "text", mime_type: "application/json", schema: request.schema },
    };
    const reader = new StreamReader();
    for await (const _ of this.events(body, signal, reader));
    stopOf(reader.interaction!, []);
    const message = fromSteps(reader.output()).content.find((block) => block.type === "text");
    return message?.type === "text" ? message.text : "";
  }

  // The API lists a model by id. It refuses its list to a plan's token, and the plan route serves
  // only the models in orbit's table, as fx found (google_gemini_models.zig).
  async checkModel(model: string, timeoutMs: number) {
    const { url, headers, plan } = target(await this.credential());
    if (plan) {
      if (Object.hasOwn(GEMINI_MODELS, model)) return;
      throw new ModelError("other", `${model} isn't one of the models a Google AI plan offers in orbit.`);
    }
    let response: Response;
    try {
      response = await fetch(`${url}/models/${encodeURIComponent(model)}`, {
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw connectionError(error);
    }
    if (!response.ok) throw (await refusal(response)).error;
  }
}
