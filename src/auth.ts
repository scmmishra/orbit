import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { paths } from "./config";
import { providerName, providerSignIn, type Credential, type ProviderId, type SignIn, type SignInTokens } from "./core";
import { storedSecret, type Secret } from "./secrets";

// Credentials, in the order clue checks them.
//
// Anthropic:
// 1. ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN in the environment.
// 2. A profile saved by `ant auth login`, which the SDK reads by itself.
// 3. A key saved by `clue login`.
//
// OpenAI:
// 1. OPENAI_API_KEY in the environment, which the provider reads.
// 2. A ChatGPT sign-in saved by `clue login openai`. clue refreshes its token before it expires.
//
// clue saves both in the OS keychain, else in a private file under its home.

// Where the user gets each provider's credentials.
export const CREDENTIAL_SOURCES = {
  anthropic: { env: "ANTHROPIC_API_KEY", login: "clue login" },
  openai: { env: "OPENAI_API_KEY", login: "clue login openai" },
} satisfies Record<ProviderId, { env: string; login: string }>;

export const anthropicKey = storedSecret("anthropic-api-key", paths.credentials);
export const chatgptTokens = storedSecret("openai-chatgpt", paths.chatgpt);

export type AuthSource = "env" | "ant-profile" | "clue-login" | "chatgpt" | "none";

function antProfileExists() {
  const configDir = process.env.ANTHROPIC_CONFIG_DIR ?? join(homedir(), ".config", "anthropic");
  const credentials = join(configDir, "credentials");
  try {
    return existsSync(credentials) && readdirSync(credentials).some((name) => name.endsWith(".json"));
  } catch {
    return false;
  }
}

export async function resolveAuth(): Promise<{ source: AuthSource; apiKey?: string }> {
  if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) return { source: "env" };
  if (antProfileExists()) return { source: "ant-profile" };
  const key = await anthropicKey.read();
  if (key) return { source: "clue-login", apiKey: key };
  return { source: "none" };
}

// Where OpenAI's credential comes from, without refreshing anything.
export async function openaiSource(): Promise<AuthSource> {
  if (process.env.OPENAI_API_KEY) return "env";
  return (await chatgptTokens.read()) ? "chatgpt" : "none";
}

export class MissingCredentials extends Error {
  constructor(readonly provider: ProviderId) {
    const { env, login } = CREDENTIAL_SOURCES[provider];
    super(`No ${providerName(provider)} credentials. Run \`${login}\`, or set ${env}.`);
  }
}

// A token that expires sooner than this is refreshed first. Codex uses the same margin.
const REFRESH_MARGIN_MS = 5 * 60_000;

// The ChatGPT sign-in's tokens, kept in `secret` as JSON. They stay in memory once read, and are
// read again before a refresh, since another clue may have refreshed them already. A refresh token
// works once, so one refresh at a time runs in this process.
export class PlanTokens {
  private tokens: SignInTokens | null = null;
  private refreshing: Promise<SignInTokens> | null = null;

  constructor(
    private secret: Secret,
    private signIn: () => Promise<SignIn>,
    private now = Date.now,
  ) {}

  private async read(): Promise<SignInTokens | null> {
    const text = await this.secret.read();
    try {
      return text ? (JSON.parse(text) as SignInTokens) : null;
    } catch {
      return null;
    }
  }

  private fresh = (tokens: SignInTokens) => tokens.expiresAt - this.now() > REFRESH_MARGIN_MS;

  // Tokens good for the next request, or null without a sign-in.
  async current(): Promise<SignInTokens | null> {
    this.tokens ??= await this.read();
    if (!this.tokens || this.fresh(this.tokens)) return this.tokens;
    this.refreshing ??= this.refresh().finally(() => (this.refreshing = null));
    return (this.tokens = await this.refreshing);
  }

  private async refresh() {
    const saved = await this.read();
    if (!saved) throw new MissingCredentials("openai");
    if (this.fresh(saved)) return saved;
    let next: SignInTokens;
    try {
      next = await (await this.signIn()).refresh(saved);
    } catch (error) {
      // Another clue may have spent the same refresh token a moment before, and saved new tokens.
      const after = await this.read();
      if (after && after.refresh !== saved.refresh && this.fresh(after)) return after;
      throw new Error(
        `The ChatGPT sign-in couldn't be refreshed: ${(error as Error).message}. Run \`clue login openai\`.`,
      );
    }
    await this.secret.write(JSON.stringify(next));
    return next;
  }
}

const plan = new PlanTokens(chatgptTokens, () => providerSignIn("openai")!);

async function anthropicCredential(): Promise<Credential> {
  const auth = await resolveAuth();
  if (auth.source === "none") throw new MissingCredentials("anthropic");
  const baseUrl = process.env.ANTHROPIC_BASE_URL;
  return {
    ...(auth.apiKey ? { type: "api_key", key: auth.apiKey } : { type: "default" }),
    ...(baseUrl && { baseUrl }),
  };
}

// An API key goes to OPENAI_BASE_URL when it is set. A ChatGPT token goes only to ChatGPT.
async function openaiCredential(): Promise<Credential> {
  if (process.env.OPENAI_API_KEY) {
    const baseUrl = process.env.OPENAI_BASE_URL;
    return { type: "default", ...(baseUrl && { baseUrl }) };
  }
  const tokens = await plan.current();
  if (!tokens) throw new MissingCredentials("openai");
  return { type: "oauth", token: tokens.access, ...(tokens.account && { account: tokens.account }) };
}

const found = new Map<ProviderId, Promise<Credential>>();

// The credential clue gives the core for a provider. Anthropic's is found once per process. A
// failed search is forgotten, so a later `clue login` takes effect. OpenAI's is found before each
// request, since a ChatGPT token expires.
export function credential(provider: ProviderId): Promise<Credential> {
  if (provider === "openai") return openaiCredential();
  let credential = found.get(provider);
  if (!credential) {
    credential = anthropicCredential();
    found.set(provider, credential);
    credential.catch(() => found.delete(provider));
  }
  return credential;
}

export const antInstalled = () => Bun.which("ant") !== null;
