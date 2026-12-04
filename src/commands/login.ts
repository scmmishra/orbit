import { antInstalled, HOSTS } from "../auth";
import { providerName, providerSignIn, type ProviderId, type SignIn } from "../core";
import type { Secret } from "../secrets";
import { style } from "../ui/ansi";

// `clue login` signs in to Anthropic. With `ant` installed, it runs `ant auth login`, and the SDK
// reads the profile it saves. Without it, clue asks for an API key and stores it in the OS keychain.
//
// `clue login <provider>` signs in to a provider's plan in the browser, such as a ChatGPT plan. The
// provider knows the sign-in's protocol. This file opens the page, takes the browser's redirect and
// saves the tokens.

// How long the browser has to come back.
const SIGN_IN_TIMEOUT_MS = 10 * 60_000;

function readHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    process.stdout.write(question);
    process.stdin.setRawMode(true);
    process.stdin.setEncoding("utf8");
    let value = "";
    const onData = (data: string) => {
      for (const char of data) {
        if (char === "\r" || char === "\n") {
          process.stdin.setRawMode(false);
          process.stdin.off("data", onData);
          process.stdin.pause();
          process.stdout.write("\n");
          return resolve(value.trim());
        }
        if (char === "\x03") {
          process.stdout.write("\n");
          process.exit(130);
        }
        if (char === "\x7f") value = value.slice(0, -1);
        else if (char >= " ") value += char;
      }
      process.stdout.write(`\r${question}${"•".repeat(Math.min(value.length, 40))}\x1b[K`);
    };
    process.stdin.on("data", onData);
    process.stdin.resume();
  });
}

// A provider with neither a plan nor a saved key takes only its variable.
export async function login(provider: ProviderId) {
  const { plan, key, env } = HOSTS[provider];
  if (plan) return loginPlan(provider);
  if (key) return loginAnthropic(key);
  console.error(`${providerName(provider)} has no sign-in. Set ${env} instead.`);
  process.exit(2);
}

// Only Anthropic saves a key.
async function loginAnthropic(saved: Secret) {
  if (antInstalled()) {
    console.log(style.muted("Signing in with `ant auth login`…"));
    const proc = Bun.spawn(["ant", "auth", "login"], { stdio: ["inherit", "inherit", "inherit"] });
    process.exit(await proc.exited);
  }
  if (!process.stdin.isTTY) {
    console.error("clue login needs a terminal. Set ANTHROPIC_API_KEY instead.");
    process.exit(2);
  }
  console.log(`Paste a Claude API key. Create one at ${style.blue("https://platform.claude.com/settings/keys")}`);
  const key = await readHidden(`${style.accent("›")} `);
  if (!key.startsWith("sk-ant-")) {
    console.error(style.red("That doesn't look like a Claude API key (they start with sk-ant-)."));
    process.exit(1);
  }
  const where = await saved.write(key);
  console.log(`${style.green("Saved")} in ${where}.`);
  const source = await HOSTS.anthropic.source();
  if (source !== "saved-key") {
    console.log(
      style.muted(
        `Note: clue uses ${source === "env" ? "ANTHROPIC_API_KEY from your environment" : "your ant profile"} first, before this key.`,
      ),
    );
  }
}

export async function logout(provider: ProviderId) {
  const { plan, key, login, env } = HOSTS[provider];
  if (plan) {
    await plan.secret.remove();
    return console.log(`Removed the ${plan.name} sign-in saved by ${login}.`);
  }
  if (!key) return console.log(`clue saves nothing for ${providerName(provider)}. Unset ${env} to stop using it.`);
  await key.remove();
  console.log(`Removed the key saved by ${login}.`);
  if (antInstalled()) console.log(style.muted("To sign out of ant too, run `ant auth logout`."));
}

const page = (text: string) =>
  new Response(`<!doctype html><meta charset="utf-8"><title>clue</title><p>${text}</p>`, {
    headers: { "content-type": "text/html; charset=utf-8" },
  });

// Listens on the first free port the sign-in allows, for the redirect with the code. Another
// sign-in, such as the Codex CLI's, may hold a port. `name` is the plan's, such as "ChatGPT".
export function listen(signIn: SignIn, state: () => string, name: string) {
  let resolve!: (code: string) => void;
  let reject!: (error: Error) => void;
  const code = new Promise<string>((ok, fail) => ((resolve = ok), (reject = fail)));
  for (const port of signIn.ports) {
    const path = new URL(signIn.redirectUri(port)).pathname;
    try {
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port,
        fetch(request) {
          const url = new URL(request.url);
          if (url.pathname !== path) return new Response("not found", { status: 404 });
          // A redirect from another sign-in carries another state. This one keeps waiting, even
          // when that redirect carries an error.
          if (url.searchParams.get("state") !== state()) return page("This page belongs to another sign-in.");
          const error = url.searchParams.get("error");
          if (error) {
            reject(new Error(`${name} refused the sign-in: ${error}`));
            return page("The sign-in didn't finish. You can close this tab.");
          }
          resolve(url.searchParams.get("code") ?? "");
          return page(`Signed in to ${name}. You can close this tab and go back to clue.`);
        },
      });
      return { server, redirect: signIn.redirectUri(server.port!), code };
    } catch {}
  }
  return null;
}

async function loginPlan(provider: ProviderId) {
  const { plan, env, login } = HOSTS[provider];
  const { name, secret } = plan!;
  const signIn = (await providerSignIn(provider))!;
  let state = "";
  const listening = listen(signIn, () => state, name);
  if (!listening) {
    console.error(style.red(`Ports ${signIn.ports.join(" and ")} are in use, perhaps by another sign-in.`));
    process.exit(1);
  }
  const { server, redirect, code } = listening;
  const authorize = signIn.authorize(redirect);
  state = authorize.state;
  console.log(`Sign in to ${name} in your browser. If it doesn't open, visit:`);
  console.log(style.blue(authorize.url));
  try {
    Bun.spawn([process.platform === "darwin" ? "open" : "xdg-open", authorize.url], {
      stdio: ["ignore", "ignore", "ignore"],
    });
  } catch {}
  const timeout = setTimeout(() => {
    console.error(style.red(`The browser didn't come back in 10 minutes. Run ${login} again.`));
    process.exit(1);
  }, SIGN_IN_TIMEOUT_MS);
  try {
    const tokens = await signIn.exchange(await code, authorize.verifier, redirect);
    const where = await secret.write(JSON.stringify(tokens));
    console.log(`${style.green("Signed in")} to ${name}. Saved in ${where}.`);
    if (process.env[env])
      console.log(style.muted(`Note: clue uses ${env} from your environment first, before this sign-in.`));
  } catch (error) {
    console.error(style.red(`The sign-in failed: ${(error as Error).message}.`));
    process.exitCode = 1;
  } finally {
    clearTimeout(timeout);
    server.stop(true);
  }
}
