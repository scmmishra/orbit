import type Anthropic from "@anthropic-ai/sdk";
import { modelLabel } from "../providers/models";
import reviewPrompt from "../../../prompts/review.yaml";

// Reviews an action that auto mode doesn't treat as routine: Claude Haiku at low effort.
// Anthropic sees the conversation anyway, so the reviewer can see tool output without leaking anything.

// The reviewer's wording lives in prompts/review.yaml, embedded at build time.
const {
  instructions: REVIEW_INSTRUCTIONS,
  clear: CLEAR,
  caution: CAUTION,
  policy: POLICY,
} = reviewPrompt as Record<"instructions" | "clear" | "caution" | "policy", string>;

export type Review = { approved: boolean; reviewer: string; reason?: string };
type Verdict = Pick<Review, "approved" | "reason">;

const REVIEW_MODEL = "claude-haiku-5-5";
// The name the tool row shows, such as "held by haiku".
const REVIEWER = modelLabel(REVIEW_MODEL).split(" ")[0];
const REVIEW_TIMEOUT_MS = 20_000;

async function askClaude(client: Anthropic, state: object, signal: AbortSignal): Promise<Verdict> {
  const response = await client.messages.create(
    {
      model: REVIEW_MODEL,
      max_tokens: 2048,
      output_config: {
        effort: "low",
        format: {
          type: "json_schema",
          schema: {
            type: "object",
            properties: { decision: { type: "string", enum: ["clear", "caution"] }, reason: { type: "string" } },
            required: ["decision", "reason"],
            additionalProperties: false,
          },
        },
      },
      system: `${REVIEW_INSTRUCTIONS}\nclear: ${CLEAR}\ncaution: ${CAUTION}\nReply with JSON only.`,
      messages: [{ role: "user", content: JSON.stringify(state) }],
    },
    { signal },
  );
  const text = response.content.find((block) => block.type === "text")?.text ?? "{}";
  const { decision, reason } = JSON.parse(text) as { decision?: string; reason?: string };
  if (decision !== "clear" && decision !== "caution") throw new Error(`the reviewer answered ${decision}`);
  return { approved: decision === "clear", reason: decision === "clear" ? undefined : reason };
}

// What the reviewer sees of the conversation besides the request: the user's earlier
// messages, and the agent's latest tool calls, so it can tell how an action fits the work.
const EARLIER_REQUESTS = 3;
const REQUEST_CHARS = 1000;
const RECENT_CALLS = 12;
const CALL_INPUT_CHARS = 400;
const CALL_RESULT_CHARS = 600;

export type RecentCall = { tool: string; input: string; result?: string };
export type ReviewContext = { earlierRequests: string[]; recentCalls: RecentCall[] };

type Block = {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
};

const clipText = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit)}…` : text);

function resultText(content: unknown) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as Block[])
    .map((block) => (block.type === "text" ? (block.text ?? "") : `[${block.type}]`))
    .join("\n");
}

// Text blocks that start with < are clue's own, such as the <context> block, not the user's words.
export function reviewContext(messages: readonly { role: string; content?: unknown }[], prompt: string): ReviewContext {
  const requests: string[] = [];
  const calls = new Map<string, RecentCall>();
  const finished: RecentCall[] = [];
  for (const message of messages) {
    const blocks: Block[] =
      typeof message.content === "string" ? [{ type: "text", text: message.content }] : (message.content as Block[]);
    for (const block of blocks) {
      if (message.role === "user" && block.type === "text" && block.text && !block.text.startsWith("<"))
        requests.push(block.text);
      if (block.type === "tool_use" && block.id)
        calls.set(block.id, { tool: block.name ?? "", input: clipText(JSON.stringify(block.input), CALL_INPUT_CHARS) });
      const call = block.type === "tool_result" && block.tool_use_id ? calls.get(block.tool_use_id) : undefined;
      if (call) finished.push({ ...call, result: clipText(resultText(block.content), CALL_RESULT_CHARS) });
    }
  }
  return {
    earlierRequests: requests
      .filter((text) => text !== prompt)
      .slice(-EARLIER_REQUESTS)
      .map((text) => clipText(text, REQUEST_CHARS)),
    recentCalls: finished.slice(-RECENT_CALLS),
  };
}

export async function reviewAction(
  client: () => Promise<Anthropic>,
  toolName: string,
  input: unknown,
  userRequest: string,
  signal: AbortSignal,
  context: ReviewContext = { earlierRequests: [], recentCalls: [] },
): Promise<Review> {
  const state = {
    review_policy: POLICY,
    user_request: userRequest.slice(0, 4000),
    earlier_user_requests: context.earlierRequests,
    recent_tool_calls: context.recentCalls,
    pending_action_tool: toolName,
    pending_action_arguments: JSON.stringify(input).slice(0, 8000),
  };
  try {
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(REVIEW_TIMEOUT_MS)]);
    return { ...(await askClaude(await client(), state, timeout)), reviewer: REVIEWER };
  } catch (error) {
    return {
      approved: false,
      reviewer: REVIEWER,
      reason: `the review could not finish: ${(error as Error).message}`,
    };
  }
}
