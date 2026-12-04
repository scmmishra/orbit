import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CLUE_HOME, paths } from "./config";
import { ensureDir, providerName, type Credential, type ProviderId } from "./core";

// Credentials for Anthropic, in the order clue checks them:
// 1. ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN in the environment.
// 2. A profile saved by `ant auth login`, which the SDK reads by itself.
// 3. A key saved by `clue login`, in the OS keychain through Bun.secrets.
//
// For OpenAI, OPENAI_API_KEY in the environment, which the provider reads.

// Where the user gets each provider's credentials.
export const CREDENTIAL_SOURCES = {
  anthropic: { env: "ANTHROPIC_API_KEY", login: "clue login" },
  openai: { env: "OPENAI_API_KEY", login: "clue login openai" },
} satisfies Record<ProviderId, { env: string; login: string }>;

const SECRET_SERVICE = "clue";
const SECRET_NAME = "anthropic-api-key";

export type AuthSource = "env" | "ant-profile" | "clue-login" | "none";

function antProfileExists() {
  const configDir = process.env.ANTHROPIC_CONFIG_DIR ?? join(homedir(), ".config", "anthropic");
  const credentials = join(configDir, "credentials");
  try {
    return existsSync(credentials) && readdirSync(credentials).some((name) => name.endsWith(".json"));
  } catch {
    return false;
  }
}

async function readStoredKey(): Promise<string | null> {
  try {
    const key = await Bun.secrets.get({ service: SECRET_SERVICE, name: SECRET_NAME });
    if (key) return key;
  } catch {
    // No keychain or secret service available. Fall back to the file.
  }
  try {
    return readFileSync(paths.credentials, "utf8").trim() || null;
  } catch {
    return null;
  }
}

export async function resolveAuth(): Promise<{ source: AuthSource; apiKey?: string }> {
  if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) return { source: "env" };
  if (antProfileExists()) return { source: "ant-profile" };
  const key = await readStoredKey();
  if (key) return { source: "clue-login", apiKey: key };
  return { source: "none" };
}

export class MissingCredentials extends Error {
  constructor(readonly provider: ProviderId) {
    const { env, login } = CREDENTIAL_SOURCES[provider];
    super(`No ${providerName(provider)} credentials. Run \`${login}\`, or set ${env}.`);
  }
}

async function anthropicCredential(): Promise<Credential> {
  const auth = await resolveAuth();
  if (auth.source === "none") throw new MissingCredentials("anthropic");
  const baseUrl = process.env.ANTHROPIC_BASE_URL;
  return {
    ...(auth.apiKey ? { type: "api_key", key: auth.apiKey } : { type: "default" }),
    ...(baseUrl && { baseUrl }),
  };
}

async function openaiCredential(): Promise<Credential> {
  if (!process.env.OPENAI_API_KEY) throw new MissingCredentials("openai");
  const baseUrl = process.env.OPENAI_BASE_URL;
  return { type: "default", ...(baseUrl && { baseUrl }) };
}

const found = new Map<ProviderId, Promise<Credential>>();

// The credential clue gives the core for a provider. It is found once per process. A failed
// search is forgotten, so a later `clue login` takes effect.
export function credential(provider: ProviderId): Promise<Credential> {
  let credential = found.get(provider);
  if (!credential) {
    credential = provider === "openai" ? openaiCredential() : anthropicCredential();
    found.set(provider, credential);
    credential.catch(() => found.delete(provider));
  }
  return credential;
}

// Saves the key in the OS keychain (macOS Keychain, libsecret on Linux), or a private file without one.
export async function storeKey(key: string) {
  try {
    await Bun.secrets.set({ service: SECRET_SERVICE, name: SECRET_NAME, value: key });
    return process.platform === "darwin" ? "the macOS Keychain" : "the system keyring";
  } catch {
    ensureDir(CLUE_HOME);
    writeFileSync(paths.credentials, `${key}\n`, { mode: 0o600 });
    return paths.credentials;
  }
}

export async function removeKey() {
  try {
    await Bun.secrets.delete({ service: SECRET_SERVICE, name: SECRET_NAME });
  } catch {}
  try {
    writeFileSync(paths.credentials, "", { mode: 0o600 });
  } catch {}
}

export const antInstalled = () => Bun.which("ant") !== null;
