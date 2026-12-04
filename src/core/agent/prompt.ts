// orbit's system prompt lives in prompts/system.md. Bun embeds it in the binary
// at build time, so nothing is read from disk at launch.
//
// It must stay byte-identical across sessions so the provider caches it. Anything that
// changes (folder, git state, date, instructions) goes in the first user message
// instead. See context.ts.
//
// Adapted from fx's system_prompt.md (https://github.com/vercel-labs/fx),
// licensed under Apache-2.0. See NOTICE.

import compactPrompt from "../../../prompts/compact.md" with { type: "text" };
import systemText from "../../../prompts/system.md" with { type: "text" };
import { PROVIDERS, type ProviderId } from "../providers/registry";

const prompts = new Map<ProviderId, string>();

// The system prompt for a session's provider. It names only the web tools that provider runs.
// Each provider's prompt is the same in every session.
export function systemPrompt(provider: ProviderId) {
  let prompt = prompts.get(provider);
  if (prompt === undefined) {
    prompt = systemText.replace("{{web_tools}}", PROVIDERS[provider].webTools.join(" and ")).trimEnd();
    prompts.set(provider, prompt);
  }
  return prompt;
}

// Asks for a summary that replaces the conversation. It goes after the last message, so the
// request reads the cache the turns wrote.
export const COMPACT_PROMPT = compactPrompt.trimEnd();
