import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOSTS, MissingCredentials, setUp } from "../src/auth";
import { PROVIDERS } from "../src/core/providers/registry";

// The host's table of what it knows per provider. These tests read only the environment and files
// in a temporary folder. Nothing here reads the keychain: each source is found before it.

const main = join(import.meta.dir, "../src/main.ts");
const saved = { ...process.env };
afterEach(() => {
  for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
  Object.assign(process.env, saved);
});

test("the host has one entry for each provider the core knows", () => {
  expect(Object.keys(HOSTS).sort()).toEqual(Object.keys(PROVIDERS).sort());
});

test("each provider's key in the environment comes first", async () => {
  process.env.ANTHROPIC_API_KEY = "sk-ant-test";
  process.env.OPENAI_API_KEY = "sk-test";
  process.env.OPENAI_BASE_URL = "http://127.0.0.1:1/v1";
  expect(await HOSTS.anthropic.source()).toBe("env");
  expect(await HOSTS.openai.source()).toBe("env");
  expect(await HOSTS.openai.credential()).toEqual({ type: "default", baseUrl: "http://127.0.0.1:1/v1" });
  process.env.GEMINI_API_KEY = "gemini-test";
  process.env.GOOGLE_GEMINI_BASE_URL = "http://127.0.0.1:1/v1beta";
  expect(await HOSTS.google.source()).toBe("env");
  expect(await HOSTS.google.credential()).toEqual({
    type: "api_key",
    key: "gemini-test",
    baseUrl: "http://127.0.0.1:1/v1beta",
  });
});

test("Google takes only its variable", async () => {
  expect(await HOSTS.google.source()).toBe("none");
  await expect(HOSTS.google.credential()).rejects.toThrow("No Gemini credentials. Set GEMINI_API_KEY.");
  expect([HOSTS.google.login, HOSTS.google.key, HOSTS.google.plan]).toEqual([undefined, undefined, undefined]);
});

test("Anthropic takes an ant profile when the environment has no key", async () => {
  const config = mkdtempSync(join(tmpdir(), "orbit-ant-"));
  mkdirSync(join(config, "credentials"));
  writeFileSync(join(config, "credentials", "default.json"), "{}");
  process.env.ANTHROPIC_CONFIG_DIR = config;
  expect(await HOSTS.anthropic.source()).toBe("ant-profile");
});

test("a missing credential names the provider's login and variable", () => {
  expect(new MissingCredentials("anthropic").message).toBe(
    "No Claude credentials. Run `orbit login`, or set ANTHROPIC_API_KEY.",
  );
  expect(new MissingCredentials("openai").message).toBe(
    "No OpenAI credentials. Run `orbit login openai`, or set OPENAI_API_KEY.",
  );
  expect(setUp("openai")).toBe("Run `orbit login openai`, or set OPENAI_API_KEY");
  // Anthropic saves a key, and OpenAI signs in to a plan.
  expect([HOSTS.anthropic.key, HOSTS.anthropic.plan]).toEqual([expect.anything(), undefined]);
  expect([HOSTS.openai.key, HOSTS.openai.plan?.name]).toEqual([undefined, "ChatGPT"]);
});

test("orbit login names the providers it takes", async () => {
  const home = mkdtempSync(join(tmpdir(), "orbit-login-"));
  const proc = Bun.spawn(["bun", main, "login", "nobody"], {
    env: { ...process.env, ORBIT_HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  });
  const said = Bun.stripANSI(await new Response(proc.stderr).text());
  expect(await proc.exited).not.toBe(0);
  expect(said).toContain("orbit login takes anthropic, openai, or google.");
  const google = Bun.spawn(["bun", main, "login", "google"], {
    env: { ...process.env, ORBIT_HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(Bun.stripANSI(await new Response(google.stderr).text())).toContain(
    "Gemini has no sign-in. Set GEMINI_API_KEY instead.",
  );
  expect(await google.exited).toBe(2);
}, 20_000);
