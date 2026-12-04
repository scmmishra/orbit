// Every test runs against a throwaway orbit home, never the user's ~/.orbit.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.ORBIT_HOME = mkdtempSync(join(tmpdir(), "orbit-home-"));

// Tests reach only the mock API, with a test key. A key or an address from the shell stays out.
for (const name of [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "GEMINI_API_KEY",
  "GOOGLE_GEMINI_BASE_URL",
  "ORBIT_GOOGLE_CLIENT_ID",
  "ORBIT_GOOGLE_CLIENT_SECRET",
])
  delete process.env[name];
