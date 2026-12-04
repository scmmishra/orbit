import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlanTokens } from "../src/auth";
import { listen } from "../src/commands/login";
import { Agent, Core, McpManager, Permissions, Session, type SignInTokens } from "../src/core";
import { chatgptSignIn } from "../src/core/providers/openai/sign-in";
import type { Secret } from "../src/secrets";
import { startMockAuth, startMockOpenAI } from "./mock-openai";

// The ChatGPT sign-in's protocol against a stand-in for auth.openai.com, and the host's refresh.
// Nothing here reaches OpenAI, the keychain or a real token.

const auth = startMockAuth();
const api = startMockOpenAI();
afterAll(() => {
  auth.stop(true);
  api.stop(true);
});

const signIn = chatgptSignIn(auth.url.origin);
const REDIRECT = signIn.redirectUri(1455);

test("the authorize URL asks for a code with PKCE, as the Codex CLI does", () => {
  expect(REDIRECT).toBe("http://127.0.0.1:1455/auth/callback");
  expect(signIn.ports).toEqual([1455, 1457]);
  const { url, state, verifier } = signIn.authorize(REDIRECT);
  const parsed = new URL(url);
  expect(parsed.origin + parsed.pathname).toBe(`${auth.url.origin}/oauth/authorize`);
  const params = Object.fromEntries(parsed.searchParams);
  expect(params).toEqual({
    response_type: "code",
    client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
    redirect_uri: REDIRECT,
    scope: "openid profile email offline_access",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    id_token_add_organizations: "true",
    codex_cli_simplified_flow: "true",
    originator: "orbit",
    state,
  });
  expect(verifier.length).toBeGreaterThanOrEqual(43);
  // Each sign-in has its own state and verifier.
  const other = signIn.authorize(REDIRECT);
  expect([other.state, other.verifier]).not.toEqual([state, verifier]);
});

test("the code exchange gives tokens for the account the ID token names", async () => {
  const { verifier } = signIn.authorize(REDIRECT);
  const tokens = await signIn.exchange("good-code", verifier, REDIRECT);
  expect(tokens.account).toBe("account-1");
  expect(tokens.refresh).toMatch(/^refresh-/);
  // The expiry is the access token's own, about an hour away.
  expect(tokens.expiresAt - Date.now()).toBeGreaterThan(3_500_000);
  expect(tokens.expiresAt - Date.now()).toBeLessThan(3_700_000);
  expect(auth.grants.at(-1)).toEqual({
    grant_type: "authorization_code",
    code: "good-code",
    redirect_uri: REDIRECT,
    client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
    code_verifier: verifier,
  });
});

test("a refused exchange names the error code, and not what the server said beside it", async () => {
  const error = (await signIn.exchange("bad-code", "v", REDIRECT).catch((caught) => caught)) as Error;
  expect(error.message).toContain("400: invalid_grant");
  expect(error.message).not.toContain("secret detail");
});

test("a refresh gives new tokens, and a refresh token works once", async () => {
  const old: SignInTokens = { access: "old", refresh: "refresh-0", expiresAt: 0, account: "account-1" };
  const next = await signIn.refresh(old);
  expect(next.access).not.toBe("old");
  expect(next.refresh).not.toBe("refresh-0");
  expect(auth.grants.at(-1)).toEqual({
    grant_type: "refresh_token",
    refresh_token: "refresh-0",
    client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
  });
  await expect(signIn.refresh(old)).rejects.toThrow("invalid_grant");
});

function memorySecret(value: string | null): Secret & { value: string | null } {
  return {
    value,
    async read() {
      return this.value;
    },
    async write(next) {
      this.value = next;
      return "memory";
    },
    async remove() {
      this.value = null;
    },
  };
}

// Tokens that expire in a minute, with a refresh token the mock takes once.
async function expiring() {
  const { verifier } = signIn.authorize(REDIRECT);
  const tokens = await signIn.exchange("good-code", verifier, REDIRECT);
  return { ...tokens, expiresAt: Date.now() + 60_000 };
}

test("the host refreshes a token about to expire once, and saves the new tokens", async () => {
  const saved = await expiring();
  const secret = memorySecret(JSON.stringify(saved));
  const plan = new PlanTokens("openai", secret, async () => signIn);
  const grants = auth.grants.length;
  // Two requests at once share one refresh. A second refresh would reuse a spent refresh token.
  const [a, b] = await Promise.all([plan.current(), plan.current()]);
  expect(auth.grants.length).toBe(grants + 1);
  expect(a).toEqual(b);
  expect(a!.access).not.toBe(saved.access);
  expect(JSON.parse(secret.value!)).toEqual(a);
  // The new tokens are good for an hour, so the next request uses them as they are.
  await plan.current();
  expect(auth.grants.length).toBe(grants + 1);
});

test("a host takes tokens another orbit already refreshed", async () => {
  const saved = await expiring();
  const secret = memorySecret(JSON.stringify(saved));
  let clock = Date.now();
  const plan = new PlanTokens(
    "openai",
    secret,
    async () => signIn,
    () => clock,
  );
  // Ten minutes before the expiry, the tokens in memory are still good.
  clock = saved.expiresAt - 600_000;
  expect((await plan.current())!.access).toBe(saved.access);
  // Another orbit refreshed them and saved the new ones. These run out within the margin.
  secret.value = JSON.stringify({ ...saved, access: "from-another-orbit", expiresAt: saved.expiresAt + 3_600_000 });
  clock = saved.expiresAt - 60_000;
  const grants = auth.grants.length;
  expect((await plan.current())!.access).toBe("from-another-orbit");
  expect(auth.grants.length).toBe(grants);
});

test("a host that loses a refresh to another orbit takes the tokens that orbit saved", async () => {
  const saved = await expiring();
  const secret = memorySecret(JSON.stringify(saved));
  // The other orbit spends the refresh token while this one's request is on its way.
  const racing: typeof signIn = {
    ...signIn,
    async refresh(tokens) {
      secret.value = JSON.stringify(await signIn.refresh(tokens));
      return signIn.refresh(tokens);
    },
  };
  const plan = new PlanTokens("openai", secret, async () => racing);
  const current = await plan.current();
  expect(current).toEqual(JSON.parse(secret.value!));
  expect(current!.refresh).not.toBe(saved.refresh);
});

test("a refresh the server refuses asks the user to sign in again", async () => {
  const secret = memorySecret(JSON.stringify({ access: "a", refresh: "spent", expiresAt: 0 }));
  const plan = new PlanTokens("openai", secret, async () => signIn);
  await expect(plan.current()).rejects.toThrow("Run `orbit login openai`");
  expect(await new PlanTokens("openai", memorySecret(null), async () => signIn).current()).toBeNull();
});

test("a turn on a ChatGPT sign-in sends the refreshed token", async () => {
  const plan = new PlanTokens("openai", memorySecret(JSON.stringify(await expiring())), async () => signIn);
  const core = new Core({
    home: realpathSync(mkdtempSync(join(tmpdir(), "orbit-sign-in-"))),
    credential: async () => {
      const tokens = (await plan.current())!;
      return {
        type: "oauth",
        token: tokens.access,
        account: tokens.account,
        baseUrl: `${api.url.origin}/backend-api/codex`,
      };
    },
  });
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "orbit-sign-in-project-")));
  const agent = new Agent({
    core,
    cwd,
    session: Session.create(core, cwd, "openai"),
    settings: { model: "gpt-6.2-sol", effort: "low" },
    permissions: new Permissions("full-access", {}, cwd),
    mcp: new McpManager(core, cwd),
    skills: () => [],
    events: {
      thinking() {},
      text() {},
      textDone() {},
      toolStart() {},
      toolUpdate() {},
      toolEnd() {},
      review() {},
      confirm: async () => "no",
      question: async () => null,
      notice() {},
    },
    interactive: false,
  });
  const turn = await agent.runTurn("say hello", new AbortController().signal);
  expect(turn.cost).toBe(0);
  const current = (await plan.current())!;
  expect(api.received.at(-1)!.headers.authorization).toBe(`Bearer ${current.access}`);
  expect(api.received.at(-1)!.headers["chatgpt-account-id"]).toBe("account-1");
});

test("the host takes the redirect with this sign-in's state, and ignores another's", async () => {
  const fake = { ...signIn, ports: [0], redirectUri: (port: number) => `http://127.0.0.1:${port}/auth/callback` };
  const listening = listen(fake, () => "mine", "ChatGPT")!;
  try {
    const other = await fetch(`${listening.redirect}?code=theirs&state=other`);
    expect(await other.text()).toContain("another sign-in");
    // Another sign-in's error doesn't end this one.
    const failed = await fetch(`${listening.redirect}?error=access_denied&state=other`);
    expect(await failed.text()).toContain("another sign-in");
    expect((await fetch(listening.redirect.replace("/auth/callback", "/elsewhere"))).status).toBe(404);
    await fetch(`${listening.redirect}?code=the-code&state=mine`);
    expect(await listening.code).toBe("the-code");
  } finally {
    listening.server.stop(true);
  }
});
