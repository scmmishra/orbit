// A stand-in for OpenAI's Responses API and its sign-in, for tests without credentials. It answers
// on both the API's paths and the ChatGPT backend's, and checks a request the way the API does where
// orbit depends on it: reasoning comes back unchanged, and an item id needs its reasoning.

import { COMPACT_PROMPT } from "../src/core/agent/prompt";

type Item = Record<string, any>;
export type OpenAIBody = {
  model: string;
  instructions?: string;
  input: Item[];
  tools?: Item[];
  reasoning?: { effort?: string; summary?: string };
  text?: { format?: Item };
  store?: boolean;
  stream?: boolean;
  include?: string[];
  prompt_cache_key?: string;
  [key: string]: unknown;
};
export type Received = { path: string; headers: Record<string, string>; body: OpenAIBody };

export const usage = {
  input_tokens: 2420,
  input_tokens_details: { cached_tokens: 2000, cache_write_tokens: 300 },
  output_tokens: 40,
  output_tokens_details: { reasoning_tokens: 12 },
  total_tokens: 2460,
};

const encode = (event: Item) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
const failure = (status: number, message: string, code?: string, headers: Record<string, string> = {}) =>
  Response.json({ error: { message, type: "invalid_request_error", code: code ?? null } }, { status, headers });

const textOf = (message: Item) =>
  typeof message.content === "string"
    ? message.content
    : (message.content as Item[]).map((part) => part.text ?? "").join("");
// The kernel's note after a step's results: the meter and watch reports. The user didn't type it.
const isKernelNote = (item: Item) => item.role === "user" && textOf(item).startsWith("<orb>");
// The conversation as the user and the model made it, without the kernel's notes.
const withoutNotes = (input: Item[]) => input.filter((item) => !isKernelNote(item));

const lastUserText = (input: Item[]) => {
  const message = withoutNotes(input).findLast((item) => item.role === "user");
  return message ? textOf(message) : "";
};

export function startMockOpenAI() {
  const received: Received[] = [];
  // Reasoning items the server sent, by id, as sent. One that comes back must be the same.
  const reasoning = new Map<string, string>();
  // Tokens the server takes. Empty takes any.
  const tokens = new Set<string>();
  // Errors to answer with, before any reply: each a status and an error code, used once.
  const failures: { status: number; code?: string; message?: string }[] = [];
  let count = 0;

  // The events of one reply made of these items, streamed as the API does.
  function stream(items: Item[], status = "completed", extra: Item = {}) {
    const id = `resp_${++count}`;
    const events: Item[] = [{ type: "response.created", response: { id, status: "in_progress" } }];
    items.forEach((item, index) => {
      if (item.type === "reasoning") reasoning.set(item.id, JSON.stringify(item));
      const started: Item = { ...item, ...(item.type === "function_call" && { arguments: "" }) };
      if (item.type === "message") started.content = [];
      events.push({ type: "response.output_item.added", output_index: index, item: started });
      if (item.type === "reasoning")
        item.summary.forEach((part: Item, summary_index: number) => {
          events.push({ type: "response.reasoning_summary_part.added", item_id: item.id, summary_index });
          events.push({
            type: "response.reasoning_summary_text.delta",
            item_id: item.id,
            summary_index,
            delta: part.text,
          });
        });
      if (item.type === "message")
        for (const part of item.content as Item[]) {
          const kind = part.type === "refusal" ? "refusal" : "output_text";
          const text: string = part.text ?? part.refusal;
          for (const chunk of text.match(/[\s\S]{1,12}/g) ?? [])
            events.push({ type: `response.${kind}.delta`, item_id: item.id, output_index: index, delta: chunk });
        }
      if (item.type === "function_call") {
        const text: string = item.arguments;
        for (const chunk of [text.slice(0, 8), text.slice(8)])
          events.push({
            type: "response.function_call_arguments.delta",
            item_id: item.id,
            output_index: index,
            delta: chunk,
          });
      }
      events.push({ type: "response.output_item.done", output_index: index, item });
    });
    events.push({
      type: status === "incomplete" ? "response.incomplete" : "response.completed",
      response: { id, status, usage, output: items, ...extra },
    });
    return new Response(events.map(encode).join(""), { headers: { "content-type": "text/event-stream" } });
  }

  // Checks the input the way the API does, for what orbit depends on. Returns the API's refusal.
  function check(input: Item[]) {
    let sawReasoning = false;
    const calls = new Set<string>();
    for (const item of input) {
      if (item.type === "reasoning") {
        if (reasoning.get(item.id) !== JSON.stringify(item))
          return failure(400, `Reasoning item ${item.id} was changed.`);
        sawReasoning = true;
      }
      if (typeof item.id === "string" && /^(fc|msg)_/.test(item.id) && !sawReasoning)
        return failure(400, `Item '${item.id}' was provided without its required 'reasoning' item.`);
      if (item.type === "function_call") calls.add(item.call_id);
      if (item.type === "function_call_output" && !calls.has(item.call_id))
        return failure(400, `No tool call found for function call output with call_id ${item.call_id}.`);
    }
    return null;
  }

  function reply(body: OpenAIBody) {
    const n = ++count;
    const prompt = lastUserText(body.input);
    const answered = withoutNotes(body.input).at(-1)?.type === "function_call_output";
    const think = (text: string): Item => ({
      type: "reasoning",
      id: `rs_${n}`,
      summary: [{ type: "summary_text", text }],
      encrypted_content: `sealed-${n}`,
    });
    const say = (text: string): Item => ({
      type: "message",
      id: `msg_${n}`,
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text, annotations: [] }],
    });
    const call = (index: number, name: string, input: unknown, raw?: string): Item => ({
      type: "function_call",
      id: `fc_${n}_${index}`,
      call_id: `call_${n}_${index}`,
      name,
      arguments: raw ?? JSON.stringify(input),
      status: "completed",
    });
    // The permission reviewer: a quick request for JSON.
    if (body.text?.format?.type === "json_schema")
      return stream([say(JSON.stringify({ decision: "clear", reason: "the reviewer's reason" }))]);
    if (prompt === COMPACT_PROMPT) return stream([say("Summary of the conversation.")]);
    if (prompt.includes("say hello")) return stream([think("Greeting."), say("Hello from GPT.")]);
    if (prompt.includes("decline")) {
      const refusal = { ...say(""), content: [{ type: "refusal", refusal: "I can't help with that." }] };
      return stream([refusal]);
    }
    if (prompt.includes("run long"))
      return stream([say("Cut")], "incomplete", { incomplete_details: { reason: "max_output_tokens" } });
    if (prompt.includes("search the web"))
      return stream([
        think("Searching."),
        { type: "web_search_call", id: `ws_${n}`, status: "completed", action: { type: "search", query: "bun 1.4" } },
        say("Bun 1.4 is out."),
      ]);
    if (prompt.includes("broken arguments") && !answered)
      return stream([think("Reading."), call(0, "shell", null, '{"command":"cat package.json"')]);
    if (answered) return stream([think("Done reading."), say("The package is called orbit.")]);
    if (prompt.includes("in parallel"))
      return stream([
        think("Reading both."),
        call(0, "shell", { command: "cat package.json" }),
        call(1, "shell", { command: "cat README.md" }),
      ]);
    return stream([
      think("Checking the package file."),
      say("I'll read the package file first."),
      call(0, "shell", { command: "cat package.json" }),
    ]);
  }

  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const headers = Object.fromEntries(request.headers.entries());
      const token = headers.authorization?.replace(/^Bearer /, "") ?? "";
      if (tokens.size && !tokens.has(token)) return failure(401, "Invalid token.", "invalid_api_key");
      if (request.method === "GET" && url.pathname.endsWith("/models"))
        return Response.json({ models: [{ slug: "gpt-6.2-sol" }, { slug: "gpt-6-luna" }] });
      if (request.method === "GET" && url.pathname.includes("/models/"))
        return Response.json({ id: url.pathname.split("/").at(-1), object: "model" });
      if (!url.pathname.endsWith("/responses")) return new Response("not found", { status: 404 });
      const body = (await request.json()) as OpenAIBody;
      received.push({ path: url.pathname, headers, body });
      const fault = failures.shift();
      if (fault)
        return failure(fault.status, fault.message ?? `failure ${fault.status}`, fault.code, { "retry-after-ms": "0" });
      return check(body.input) ?? reply(body);
    },
  });
  return Object.assign(server, { received, tokens, failures });
}

// The sign-in's token endpoint. Each grant answers with new tokens for the account, and a refresh
// token works once.
export function startMockAuth() {
  const grants: Record<string, string>[] = [];
  const refreshTokens = new Set(["refresh-0"]);
  let issued = 0;
  const jwt = (claims: object) => ["e30", Buffer.from(JSON.stringify(claims)).toString("base64url"), "sig"].join(".");
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname !== "/oauth/token") return new Response("not found", { status: 404 });
      const params = Object.fromEntries(new URLSearchParams(await request.text()));
      grants.push(params);
      if (params.grant_type === "authorization_code" && params.code !== "good-code")
        return Response.json({ error: "invalid_grant", error_description: "secret detail" }, { status: 400 });
      if (params.grant_type === "refresh_token" && !refreshTokens.delete(params.refresh_token))
        return Response.json({ error: "invalid_grant", error_description: "secret detail" }, { status: 400 });
      issued += 1;
      refreshTokens.add(`refresh-${issued}`);
      const auth = { "https://api.openai.com/auth": { chatgpt_account_id: "account-1" } };
      return Response.json({
        id_token: jwt({ ...auth, email: "someone@example.com" }),
        access_token: jwt({ ...auth, exp: Math.floor(Date.now() / 1000) + 3600, n: issued }),
        refresh_token: `refresh-${issued}`,
      });
    },
  });
  return Object.assign(server, { grants });
}
