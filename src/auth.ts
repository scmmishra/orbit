import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ORBIT_HOME, paths } from "./config";
import {
  providerName,
  providerSignIn,
  type Credential,
  type OAuthClient,
  type ProviderId,
  type SignIn,
  type SignInTokens,
} from "./core";
import { storedSecret, type Secret } from "./secrets";

// What the host knows of each provider's credentials: where they come from, in the order orbit
// checks them, and how the user sets them up.
//
// Anthropic:
// 1. ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN in the environment.
// 2. A profile saved by `ant auth login`, which the SDK reads by itself.
// 3. A key saved by `orbit login`.
//
// OpenAI:
// 1. OPENAI_API_KEY in the environment, which the provider reads.
// 2. A ChatGPT sign-in saved by `orbit login openai`. orbit refreshes its token before it expires.
//
// Google:
// 1. GEMINI_API_KEY in the environment.
// 2. A Google AI plan sign-in saved by `orbit login google`. It needs an OAuth client that Google
//    approved for its plan scope. orbit has none of its own yet, so the sign-in exists only when
//    ORBIT_GOOGLE_CLIENT_ID and ORBIT_GOOGLE_CLIENT_SECRET name one.
//
// orbit saves keys and sign-ins in the OS keychain, else in a private file under its home.

// Where a provider's credential comes from.
// - env: the provider's variable in the environment.
// - ant-profile: a profile `ant auth login` saved.
// - saved-key: a key `orbit login` saved.
// - plan: a sign-in to the provider's plan, saved by `orbit login <provider>`.
export type AuthSource = "env" | "ant-profile" | "saved-key" | "plan" | "none";

// A sign-in to a provider's own plan. The provider knows its protocol. The host keeps its tokens.
type Plan = {
  // What the user calls the plan, such as "ChatGPT".
  name: string;
  secret: Secret;
  tokens: PlanTokens;
  // Loads the provider's half of the sign-in.
  signIn(): Promise<SignIn>;
};

// A provider has a plan sign-in, a key that `orbit login` saves, or only its variable.
type HostProvider = {
  // The variable that holds the provider's API key.
  env: string;
  // The command that signs in or saves a key, when the provider has either.
  login?: string;
  plan?: Plan;
  key?: Secret;
  // Where its credential comes from, without refreshing anything.
  source(): Promise<AuthSource>;
  // The credential the core gets. Throws MissingCredentials when there is none.
  credential(): Promise<Credential>;
};

// How the user sets up a provider's credentials, as a sentence without its full stop.
export function setUp(provider: ProviderId) {
  const { env, login } = HOSTS[provider];
  return login ? `Run \`${login}\`, or set ${env}` : `Set ${env}`;
}

export class MissingCredentials extends Error {
  constructor(readonly provider: ProviderId) {
    super(`No ${providerName(provider)} credentials. ${setUp(provider)}.`);
  }
}

// A token that expires sooner than this is refreshed first. Codex uses the same margin.
const REFRESH_MARGIN_MS = 5 * 60_000;

// A plan sign-in's tokens, kept in `secret` as JSON. They stay in memory once read, and are read
// again before a refresh, since another orbit may have refreshed them already. A refresh token
// works once, so one refresh at a time runs in this process.
export class PlanTokens {
  private tokens: SignInTokens | null = null;
  private refreshing: Promise<SignInTokens> | null = null;

  constructor(
    private provider: ProviderId,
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
    if (!saved) throw new MissingCredentials(this.provider);
    if (this.fresh(saved)) return saved;
    let next: SignInTokens;
    try {
      next = await (await this.signIn()).refresh(saved);
    } catch (error) {
      // Another orbit may have spent the same refresh token a moment before, and saved new tokens.
      const after = await this.read();
      if (after && after.refresh !== saved.refresh && this.fresh(after)) return after;
      const { plan, login } = HOSTS[this.provider];
      throw new Error(
        `The ${plan!.name} sign-in couldn't be refreshed: ${(error as Error).message}. Run \`${login}\`.`,
      );
    }
    await this.secret.write(JSON.stringify(next));
    return next;
  }
}

// A plan whose tokens are kept under `secretName`, in the keychain or in a file of that name.
function plan(provider: ProviderId, name: string, secretName: string, client?: OAuthClient): Plan {
  const secret = storedSecret(secretName, join(ORBIT_HOME, `${secretName}.json`));
  const signIn = () => providerSignIn(provider, client)!;
  return { name, secret, signIn, tokens: new PlanTokens(provider, secret, signIn) };
}

// The OAuth client for Google's plan sign-in, read when asked, so a test may set it.
function googleClient(): OAuthClient | null {
  const id = process.env.ORBIT_GOOGLE_CLIENT_ID;
  const secret = process.env.ORBIT_GOOGLE_CLIENT_SECRET;
  return id && secret ? { id, secret } : null;
}

// Google's plan, made once for each client.
let googlePlan: { client: string; plan: Plan } | null = null;
function googlePlanOf(client: OAuthClient | null) {
  if (!client) return undefined;
  if (googlePlan?.client !== client.id)
    googlePlan = { client: client.id, plan: plan("google", "Google AI plan", "google-ai-plan", client) };
  return googlePlan.plan;
}

// Whether the user signed in to the provider's plan.
const signedIn = async (provider: ProviderId) => Boolean(await HOSTS[provider].plan!.secret.read());

// The plan's token as an oauth credential.
async function planCredential(provider: ProviderId): Promise<Credential> {
  const tokens = await HOSTS[provider].plan!.tokens.current();
  if (!tokens) throw new MissingCredentials(provider);
  return { type: "oauth", token: tokens.access, ...(tokens.account && { account: tokens.account }) };
}

const anthropicKey = storedSecret("anthropic-api-key", paths.credentials);

function antProfileExists() {
  const configDir = process.env.ANTHROPIC_CONFIG_DIR ?? join(homedir(), ".config", "anthropic");
  const credentials = join(configDir, "credentials");
  try {
    return existsSync(credentials) && readdirSync(credentials).some((name) => name.endsWith(".json"));
  } catch {
    return false;
  }
}

async function anthropicSource(): Promise<AuthSource> {
  if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) return "env";
  if (antProfileExists()) return "ant-profile";
  return (await anthropicKey.read()) ? "saved-key" : "none";
}

async function anthropicCredential(): Promise<Credential> {
  const source = await anthropicSource();
  if (source === "none") throw new MissingCredentials("anthropic");
  const key = source === "saved-key" ? await anthropicKey.read() : null;
  const baseUrl = process.env.ANTHROPIC_BASE_URL;
  return { ...(key ? { type: "api_key", key } : { type: "default" }), ...(baseUrl && { baseUrl }) };
}

// Anthropic's credential is found once per process. A failed search is forgotten, so a later
// `orbit login` takes effect.
let anthropicFound: Promise<Credential> | null = null;
function anthropicOnce() {
  if (anthropicFound) return anthropicFound;
  const found = anthropicCredential();
  found.catch(() => (anthropicFound = null));
  return (anthropicFound = found);
}

// Each provider's entry. A plan's credential is found before each request, since its token expires.
export const HOSTS: Record<ProviderId, HostProvider> = {
  anthropic: {
    env: "ANTHROPIC_API_KEY",
    login: "orbit login",
    key: anthropicKey,
    source: anthropicSource,
    credential: anthropicOnce,
  },
  openai: {
    env: "OPENAI_API_KEY",
    login: "orbit login openai",
    plan: plan("openai", "ChatGPT", "openai-chatgpt"),
    source: async () => (process.env.OPENAI_API_KEY ? "env" : (await signedIn("openai")) ? "plan" : "none"),
    // An API key goes to OPENAI_BASE_URL when it is set. A ChatGPT token goes only to ChatGPT.
    async credential() {
      if (!process.env.OPENAI_API_KEY) return planCredential("openai");
      const baseUrl = process.env.OPENAI_BASE_URL;
      return { type: "default", ...(baseUrl && { baseUrl }) };
    },
  },
  google: {
    env: "GEMINI_API_KEY",
    get login() {
      return googleClient() ? "orbit login google" : undefined;
    },
    get plan() {
      return googlePlanOf(googleClient());
    },
    async source() {
      if (process.env.GEMINI_API_KEY) return "env";
      return this.plan && (await signedIn("google")) ? "plan" : "none";
    },
    // GOOGLE_GEMINI_BASE_URL sends a key's requests to another server, as it does for the Gemini
    // CLI. A plan's token goes only to Google.
    async credential() {
      const key = process.env.GEMINI_API_KEY;
      if (key) {
        const baseUrl = process.env.GOOGLE_GEMINI_BASE_URL;
        return { type: "api_key", key, ...(baseUrl && { baseUrl }) };
      }
      if (this.plan) return planCredential("google");
      throw new MissingCredentials("google");
    },
  },
};

// The credential orbit gives the core for a provider.
export const credential = (provider: ProviderId) => HOSTS[provider].credential();

export const antInstalled = () => Bun.which("ant") !== null;
