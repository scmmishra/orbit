import { afterAll, afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOSTS, PlanTokens, setUp } from "../src/auth";
import { Core, type SignInTokens } from "../src/core";
import { googleSignIn } from "../src/core/providers/google/sign-in";
import type { Secret } from "../src/secrets";
import { startMockGoogle, startMockGoogleAuth } from "./mock-google";

// The Google AI plan sign-in's protocol against a stand-in for Google's token endpoint, the plan
// route of the API, and the host's entry. Nothing here reaches Google, the keychain or a real token.

const auth = startMockGoogleAuth();
const api = startMockGoogle();
afterAll(() => {
  auth.stop(true);
  api.stop(true);
});
afterEach(() => {
  auth.options.withoutPlan = false;
  delete process.env.ORBIT_GOOGLE_CLIENT_ID;
  delete process.env.ORBIT_GOOGLE_CLIENT_SECRET;
});

const client = { id: "client-1", secret: "secret-1" };
const signIn = googleSignIn(client, { authorize: `${auth.url.origin}/auth`, token: `${auth.url.origin}/token` });
const REDIRECT = signIn.redirectUri(4321);

test("the authorize URL asks for the plan scope with PKCE, on any loopback port", () => {
  expect(signIn.ports).toEqual([0]);
  expect(REDIRECT).toBe("http://127.0.0.1:4321/oauth2callback");
  const { url, state, verifier } = signIn.authorize(REDIRECT);
  const parsed = new URL(url);
  expect(parsed.origin + parsed.pathname).toBe(`${auth.url.origin}/auth`);
  expect(Object.fromEntries(parsed.searchParams)).toEqual({
    client_id: "client-1",
    redirect_uri: REDIRECT,
    response_type: "code",
    scope: "openid email profile https://www.googleapis.com/auth/generative-language.peruserquota",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state,
  });
  // The client secret stays out of the page's address.
  expect(url).not.toContain("secret-1");
});

test("the code exchange sends a DPoP proof whose jti is the code's hash, and keeps its key", async () => {
  const { verifier } = signIn.authorize(REDIRECT);
  const tokens = await signIn.exchange("good-code", verifier, REDIRECT);
  expect(tokens.access).toMatch(/^ya29\./);
  expect(tokens.expiresAt - Date.now()).toBeGreaterThan(3_500_000);
  expect(tokens.native).toMatchObject({ key: { kty: "EC", crv: "P-256", d: expect.any(String) } });
  expect(auth.grants.at(-1)!.params).toEqual({
    grant_type: "authorization_code",
    code: "good-code",
    code_verifier: verifier,
    redirect_uri: REDIRECT,
    client_id: "client-1",
    client_secret: "secret-1",
  });
});

test("a refused exchange names the error code, and not what the server said beside it", async () => {
  const error = (await signIn.exchange("bad-code", "v", REDIRECT).catch((caught) => caught)) as Error;
  expect(error.message).toContain("400: invalid_grant");
  expect(error.message).not.toContain("secret detail");
});

test("an exchange whose grant leaves out the plan scope fails", async () => {
  auth.options.withoutPlan = true;
  await expect(signIn.exchange("good-code", "v", REDIRECT)).rejects.toThrow("didn't grant access");
});

test("a refresh takes Google's nonce once, signs with the same key, and its token works once", async () => {
  const tokens = await signIn.exchange("good-code", "v", REDIRECT);
  const before = auth.grants.length;
  const next = await signIn.refresh(tokens);
  // The first try had no nonce, so Google asked for one, and the second carried it.
  expect(auth.grants.slice(before).map((grant) => grant.proof.nonce)).toEqual([undefined, "nonce-1"]);
  expect(next.refresh).not.toBe(tokens.refresh);
  expect(next.native).toEqual(tokens.native);
  await expect(signIn.refresh(tokens)).rejects.toThrow("invalid_grant");
  // Tokens signed with another key are refused.
  const other = await signIn.exchange("good-code", "v", REDIRECT);
  await expect(signIn.refresh({ ...next, native: other.native })).rejects.toThrow("invalid_dpop_proof");
  await expect(signIn.refresh({ ...next, native: undefined })).rejects.toThrow("no key");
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

test("the host refreshes the plan's tokens with their key, and saves them", async () => {
  const saved: SignInTokens = {
    ...(await signIn.exchange("good-code", "v", REDIRECT)),
    expiresAt: Date.now() + 60_000,
  };
  const secret = memorySecret(JSON.stringify(saved));
  const plan = new PlanTokens("google", secret, async () => signIn);
  const current = (await plan.current())!;
  expect(current.access).not.toBe(saved.access);
  expect(current.native).toEqual(saved.native);
  expect(JSON.parse(secret.value!)).toEqual(current);
});

test("a turn on a plan reaches the per-user quota route with its token, and costs nothing", async () => {
  const core = new Core({
    home: realpathSync(mkdtempSync(join(tmpdir(), "orbit-google-plan-"))),
    credential: async () => ({ type: "oauth", token: "ya29.plan", baseUrl: `${api.url.origin}/v1beta` }),
  });
  const provider = await core.provider("google");
  const request = { model: "gemini-4-neon", effort: "low" as const, system: "s", tools: [] };
  let cost: number | null = -1;
  for await (const event of provider.stream(
    { ...request, messages: [{ role: "user", content: "say hello" }] },
    new AbortController().signal,
  ))
    if (event.type === "done") cost = event.reply.cost;
  expect(cost).toBe(0);
  const sent = api.received.at(-1)!;
  expect(sent.path).toBe("/v1beta/interactions:createPerUserQuota");
  expect(sent.headers.authorization).toBe("Bearer ya29.plan");
  expect(sent.headers["x-goog-api-key"]).toBeUndefined();
  expect(sent.headers.dpop).toBeUndefined();
  expect(sent.headers["user-agent"]).toMatch(/^orbit\//);
  // Google refuses its model list to a plan, so orbit checks its own table.
  await provider.checkModel("gemini-4-carbon", 2000);
  await expect(provider.checkModel("gemini-3.8-flash", 2000)).rejects.toThrow("isn't one of the models");
});

test("the host offers the plan sign-in only with an OAuth client", async () => {
  expect([HOSTS.google.login, HOSTS.google.plan]).toEqual([undefined, undefined]);
  expect(setUp("google")).toBe("Set GEMINI_API_KEY");
  process.env.ORBIT_GOOGLE_CLIENT_ID = "client-1";
  process.env.ORBIT_GOOGLE_CLIENT_SECRET = "secret-1";
  expect(HOSTS.google.login).toBe("orbit login google");
  expect(HOSTS.google.plan?.name).toBe("Google AI plan");
  expect(HOSTS.google.plan).toBe(HOSTS.google.plan);
  expect(setUp("google")).toBe("Run `orbit login google`, or set GEMINI_API_KEY");
  const loaded = await HOSTS.google.plan!.signIn();
  expect(new URL(loaded.authorize(REDIRECT).url).searchParams.get("client_id")).toBe("client-1");
});
