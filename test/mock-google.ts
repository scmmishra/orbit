// A stand-in for Google's Interactions API, for tests without credentials. It streams steps the way
// the API reference describes, and checks a request where orbit depends on it: a thought comes back
// unchanged, a function call has a thought before it, and a function result names its call.

import { COMPACT_PROMPT } from "../src/core/agent/prompt";

type Step = Record<string, any>;
export type GoogleBody = {
  model: string;
  store?: boolean;
  stream?: boolean;
  system_instruction?: string;
  input: Step[];
  tools?: Step[];
  generation_config?: Step;
  response_format?: Step;
  [key: string]: unknown;
};
export type Received = { path: string; headers: Record<string, string>; body: GoogleBody };

export const usage = {
  total_input_tokens: 2420,
  total_cached_tokens: 2000,
  total_output_tokens: 40,
  total_thought_tokens: 12,
  total_tool_use_tokens: 30,
  total_tokens: 2502,
};

const encode = (event: Step) => `event: ${event.event_type}\ndata: ${JSON.stringify(event)}\n\n`;
const chunks = (text: string) => text.match(/[\s\S]{1,12}/g) ?? [];

// Google's error body. `details` holds what orbit reads, such as an API_KEY_INVALID reason.
export const failure = (status: number, message: string, details: Step[] = [], headers: Record<string, string> = {}) =>
  Response.json({ error: { code: status, message, status: "ERROR", details } }, { status, headers });

const textOf = (step: Step) => (step.content as Step[]).map((part) => part.text ?? "").join("");
// The kernel's note after a step's results: the meter and watch reports. The user didn't type it.
const isKernelNote = (step: Step) => step.type === "user_input" && textOf(step).startsWith("<orb>");
// The conversation as the user and the model made it, without the kernel's notes.
const withoutNotes = (input: Step[]) => input.filter((step) => !isKernelNote(step));

const lastUserText = (input: Step[]) => {
  const step = withoutNotes(input).findLast((item) => item.type === "user_input");
  return step ? textOf(step) : "";
};

export function startMockGoogle() {
  const received: Received[] = [];
  // Thoughts the server sent, by signature. One that comes back must be the same.
  const thoughts = new Map<string, Step>();
  // Keys or tokens the server takes. Empty takes any.
  const keys = new Set<string>();
  // Errors to answer with, before any reply, each used once.
  const failures: Response[] = [];
  let count = 0;

  // The events of one reply made of these steps, streamed as the API does.
  function stream(steps: Step[], status = "completed") {
    const events: Step[] = [{ event_type: "interaction.created", interaction: { id: "", status: "in_progress" } }];
    steps.forEach((step, index) => {
      if (step.type === "thought") {
        thoughts.set(step.signature, step);
        events.push({ event_type: "step.start", index, step: { type: "thought" } });
        for (const part of chunks(step.summary[0].text))
          events.push({
            event_type: "step.delta",
            index,
            delta: { type: "thought_summary", content: { type: "text", text: part } },
          });
        events.push({
          event_type: "step.delta",
          index,
          delta: { type: "thought_signature", signature: step.signature },
        });
      } else if (step.type === "model_output") {
        events.push({ event_type: "step.start", index, step: { type: "model_output", content: [] } });
        for (const part of chunks(step.content[0].text))
          events.push({ event_type: "step.delta", index, delta: { type: "text", text: part } });
      } else if (step.type === "function_call") {
        const { arguments: input, raw, ...start } = step;
        events.push({ event_type: "step.start", index, step: { ...start, arguments: {} } });
        const text: string = raw ?? JSON.stringify(input);
        for (const part of [text.slice(0, 8), text.slice(8)])
          events.push({ event_type: "step.delta", index, delta: { type: "arguments_delta", arguments: part } });
      } else events.push({ event_type: "step.start", index, step });
      events.push({ event_type: "step.stop", index });
    });
    events.push({ event_type: "interaction.completed", interaction: { id: "", status, usage } });
    return new Response(events.map(encode).join(""), { headers: { "content-type": "text/event-stream" } });
  }

  // Checks the input the way the API does, for what orbit depends on. Returns the API's refusal.
  function check(input: Step[]) {
    const calls = new Map<string, string>();
    let thought = false;
    for (const step of input) {
      if (step.type === "user_input" || step.type === "function_result") thought = false;
      if (step.type === "thought") {
        thought = true;
        const sent = thoughts.get(step.signature);
        if (step.signature !== "skip_thought_signature_validator" && !Bun.deepEquals(sent, step))
          return failure(400, `Thought ${step.signature} was changed.`);
      }
      if (step.type === "function_call") {
        if (!thought) return failure(400, "Function call is missing a thought_signature.");
        calls.set(step.id, step.name);
      }
      if (step.type === "function_result" && calls.get(step.call_id) !== step.name)
        return failure(400, `No function call ${step.name} with id ${step.call_id}.`);
    }
    return null;
  }

  function reply(body: GoogleBody) {
    const n = ++count;
    const prompt = lastUserText(body.input);
    const answered = withoutNotes(body.input).at(-1)?.type === "function_result";
    const think = (text: string): Step => ({
      type: "thought",
      summary: [{ type: "text", text }],
      signature: `sig-${n}`,
    });
    const say = (text: string): Step => ({ type: "model_output", content: [{ type: "text", text }] });
    const call = (index: number, name: string, input: unknown, raw?: string): Step => ({
      type: "function_call",
      id: `call_${n}_${index}`,
      name,
      arguments: input,
      ...(raw !== undefined && { raw }),
    });
    // The permission reviewer: a quick request for JSON.
    if (body.response_format?.mime_type === "application/json")
      return stream([say(JSON.stringify({ decision: "clear", reason: "the reviewer's reason" }))]);
    if (prompt === COMPACT_PROMPT) return stream([say("Summary of the conversation.")]);
    if (prompt.includes("say hello")) return stream([think("Greeting."), say("Hello from Gemini.")]);
    if (prompt.includes("run long")) return stream([say("Cut")], "incomplete");
    if (prompt.includes("fail mid-stream"))
      return new Response(
        encode({ event_type: "error", error: { code: "resource_exhausted", message: "Too many requests." } }),
        { headers: { "content-type": "text/event-stream" } },
      );
    if (prompt.includes("search the web"))
      return stream([
        think("Searching."),
        {
          type: "google_search_call",
          id: `gs_${n}`,
          arguments: { queries: ["bun 1.4"] },
          queries: ["bun 1.4"],
          signature: `gs-sig-${n}`,
        },
        {
          type: "google_search_result",
          call_id: `gs_${n}`,
          result: [{ title: "Bun", url: "https://bun.sh" }],
          signature: `gr-sig-${n}`,
        },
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
    if (prompt.includes("without ids"))
      return stream([
        think("Reading both."),
        { type: "function_call", name: "shell", arguments: { command: "cat package.json" } },
        { type: "function_call", id: "same", name: "shell", arguments: { command: "cat README.md" } },
        { type: "function_call", id: "same", name: "shell", arguments: { command: "cat package.json" } },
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
      const key = headers["x-goog-api-key"] ?? headers.authorization?.replace(/^Bearer /, "") ?? "";
      if (keys.size && !keys.has(key))
        return failure(400, "API key not valid. Please pass a valid API key.", [{ reason: "API_KEY_INVALID" }]);
      if (request.method === "GET" && url.pathname.includes("/models/")) {
        const id = url.pathname.split("/").at(-1)!;
        if (!id.startsWith("gemini-")) return failure(404, `models/${id} is not found.`);
        return Response.json({ name: `models/${id}` });
      }
      if (!url.pathname.includes("/interactions")) return new Response("not found", { status: 404 });
      const body = (await request.json()) as GoogleBody;
      received.push({ path: url.pathname, headers, body });
      const fault = failures.shift();
      if (fault) return fault;
      return check(body.input) ?? reply(body);
    },
  });
  return Object.assign(server, { received, keys, failures });
}

const PLAN_SCOPE = "https://www.googleapis.com/auth/generative-language.peruserquota";

// Google's token endpoint for the plan sign-in. It checks each request's DPoP proof the way fx
// learned Google does: signed by the key in its header, for this endpoint, with the code's hash as
// its jti at the exchange, and with the key the tokens are bound to at a refresh. A refresh asks
// for a nonce once, and a refresh token works once.
export function startMockGoogleAuth() {
  const grants: { params: Record<string, string>; proof: Step }[] = [];
  const refreshTokens = new Map<string, string>([["refresh-0", ""]]);
  const nonce = "nonce-1";
  // Set to leave the plan scope out of the next grant.
  const options = { withoutPlan: false };
  let issued = 0;
  const refuse = (error: string, headers: Record<string, string> = {}) =>
    Response.json({ error, error_description: "secret detail" }, { status: 400, headers });

  async function verify(token: string, url: string) {
    const [header, payload, signature] = token.split(".");
    const head = JSON.parse(Buffer.from(header, "base64url").toString());
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    const key = await crypto.subtle.importKey("jwk", head.jwk, { name: "ECDSA", namedCurve: "P-256" }, false, [
      "verify",
    ]);
    const valid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      Buffer.from(signature, "base64url"),
      Buffer.from(`${header}.${payload}`),
    );
    const fresh = Math.abs(claims.iat - Date.now() / 1000) < 60;
    const ok =
      valid && fresh && head.typ === "dpop+jwt" && head.alg === "ES256" && claims.htm === "POST" && claims.htu === url;
    return ok ? { ...claims, thumbprint: `${head.jwk.x}.${head.jwk.y}` } : null;
  }

  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname !== "/token") return new Response("not found", { status: 404 });
      const params = Object.fromEntries(new URLSearchParams(await request.text()));
      const proof = await verify(request.headers.get("dpop") ?? "", `${url.origin}/token`);
      grants.push({ params, proof: proof ?? {} });
      if (!proof) return refuse("invalid_dpop_proof");
      if (params.client_id !== "client-1" || params.client_secret !== "secret-1") return refuse("invalid_client");
      if (params.grant_type === "authorization_code") {
        if (params.code !== "good-code") return refuse("invalid_grant");
        const hash = new Bun.CryptoHasher("sha256").update(params.code).digest("base64url");
        if (proof.jti !== hash) return refuse("invalid_dpop_proof");
      } else {
        if (!refreshTokens.has(params.refresh_token)) return refuse("invalid_grant");
        if (refreshTokens.get(params.refresh_token) && refreshTokens.get(params.refresh_token) !== proof.thumbprint)
          return refuse("invalid_dpop_proof");
        if (proof.nonce !== nonce) return refuse("use_dpop_nonce", { "DPoP-Nonce": nonce });
        refreshTokens.delete(params.refresh_token);
      }
      issued += 1;
      refreshTokens.set(`refresh-${issued}`, proof.thumbprint);
      const scope = ["openid", "email", ...(options.withoutPlan ? [] : [PLAN_SCOPE])].join(" ");
      return Response.json({
        access_token: `ya29.access-${issued}`,
        expires_in: 3599,
        refresh_token: `refresh-${issued}`,
        refresh_token_expires_in: 604800,
        scope,
        token_type: "DPoP",
      });
    },
  });
  return Object.assign(server, { grants, options });
}
