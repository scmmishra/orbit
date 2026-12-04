import { serverEvents } from "./sse";
import { ModelError, type ModelErrorKind } from "./types";

// What every provider that talks to its API over fetch shares: retries before a reply starts, and
// reading a reply's events as JSON.

// Retries of a request the API refused for now, before its reply starts.
const MAX_RETRIES = 3;
const RETRY_BASE_MS = 500;
// A wait the API asks for beyond this isn't worth holding the turn for.
const MAX_RETRY_WAIT_MS = 60_000;

export const aborted = (cause?: unknown) =>
  new ModelError("aborted", "Request was aborted.", undefined, undefined, { cause });

export const connectionError = (error: unknown) =>
  new ModelError("other", `Connection error: ${(error as Error).message}`, undefined, undefined, { cause: error });

export function kindOfStatus(status: number): ModelErrorKind {
  if (status === 401) return "auth";
  if (status === 429) return "rate_limit";
  return status >= 500 ? "server" : "other";
}

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(aborted());
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), reject(aborted())), { once: true });
  });
}

// How long to wait before the next try: what the API asks for, else a doubling backoff.
function retryWait(response: Response | null, attempt: number) {
  const ms = Number(response?.headers.get("retry-after-ms") ?? NaN);
  if (Number.isFinite(ms)) return ms;
  const seconds = Number(response?.headers.get("retry-after") ?? NaN);
  if (Number.isFinite(seconds)) return seconds * 1000;
  return RETRY_BASE_MS * 2 ** attempt;
}

// What a provider makes of a response that isn't ok. A lasting refusal, such as a spent quota,
// fails again if it is sent again.
export type Refusal = { error: ModelError; lasting?: boolean };

// Posts a request and returns the response once its reply starts. A refusal for now, a server
// error or a lost connection is sent again, since no reply has begun.
export async function post(
  url: string,
  init: { headers: Record<string, string>; body: string },
  signal: AbortSignal,
  refusal: (response: Response) => Promise<Refusal>,
) {
  for (let attempt = 0; ; attempt++) {
    let response: Response | null = null;
    let failure: Refusal;
    try {
      response = await fetch(url, { method: "POST", ...init, signal });
      if (response.ok) return response;
      failure = await refusal(response);
    } catch (error) {
      if (signal.aborted) throw aborted(error);
      failure = { error: connectionError(error) };
    }
    const passing = failure.error.kind === "rate_limit" || failure.error.kind === "server" || !response;
    const wait = retryWait(response, attempt);
    if (attempt >= MAX_RETRIES || failure.lasting || !passing || wait > MAX_RETRY_WAIT_MS) throw failure.error;
    await sleep(wait, signal);
  }
}

// The events of a streamed reply, each parsed from its JSON data. A broken stream throws a ModelError.
export async function* jsonEvents(response: Response, signal: AbortSignal): AsyncGenerator<Record<string, unknown>> {
  try {
    for await (const { data } of serverEvents(response.body!)) {
      if (data === "[DONE]") continue;
      yield JSON.parse(data) as Record<string, unknown>;
    }
  } catch (error) {
    if (signal.aborted) throw aborted(error);
    if (error instanceof ModelError) throw error;
    throw new ModelError("other", `The stream broke: ${(error as Error).message}`, undefined, undefined, {
      cause: error,
    });
  }
}
