import { ModelError } from "./core";

// Turns an API or network error into one plain sentence for the user.
export function describeError(error: unknown) {
  if (!(error instanceof ModelError)) return (error as { message?: string })?.message ?? String(error);
  // The API's own words, without the status and the raw body the SDK puts around them.
  const message = error.detail ?? error.message;
  if (error.kind === "auth")
    return `Claude rejected the credentials (${error.status}). Run \`clue login\` or check ANTHROPIC_API_KEY. ${message}`;
  if (error.kind === "rate_limit") return `Rate limited by the API (${error.status}). ${message}`;
  if (error.kind === "server") return `The API had an error (${error.status}). ${message}`;
  return message;
}
