import { isObject } from "../../fs";
import { jwtClaims, pkce, randomState, tokenRequest } from "../oauth";
import type { SignIn, SignInTokens } from "../provider";

// The ChatGPT sign-in that the Codex CLI uses, so a ChatGPT plan pays for orbit's requests. Its
// tokens work against the ChatGPT backend, not against api.openai.com.
// What it sends was learned from the Codex CLI (openai/codex, codex-rs/login/src/server.rs and
// auth/manager.rs), and checked against pi's openai-codex.js and OpenCode's provider/openai.ts.

const ISSUER = "https://auth.openai.com";
// The Codex CLI's public OAuth client. It has no secret, and pi and OpenCode sign in with it too.
const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
// Codex asks for these and two connector scopes, which orbit doesn't use. pi and OpenCode ask for these.
const SCOPE = "openid profile email offline_access";
// Codex listens on 1455, else on 1457. The client allows a redirect to either.
const PORTS = [1455, 1457];
// The claim of the ID token that names the ChatGPT account, which requests must name.
const AUTH_CLAIM = "https://api.openai.com/auth";
// A token whose expiry orbit can't read is taken to last an hour.
const UNKNOWN_LIFETIME_MS = 3_600_000;

const accountOf = (token: unknown) => {
  const auth = jwtClaims(token)[AUTH_CLAIM];
  const account = isObject(auth) ? auth.chatgpt_account_id : undefined;
  return typeof account === "string" && account ? account : undefined;
};

// The tokens in a token response. A refresh may leave out the refresh token and the ID token, and
// then the earlier ones stay. Codex reads the expiry from the access token, which has no
// `expires_in` beside it.
function tokensOf(body: Record<string, unknown>, earlier?: SignInTokens): SignInTokens {
  const access = body.access_token;
  const refresh = body.refresh_token ?? earlier?.refresh;
  if (typeof access !== "string" || typeof refresh !== "string") throw new Error("the sign-in server sent no tokens");
  const exp = jwtClaims(access).exp;
  const expiresAt =
    typeof exp === "number"
      ? exp * 1000
      : Date.now() + (typeof body.expires_in === "number" ? body.expires_in * 1000 : UNKNOWN_LIFETIME_MS);
  const account = accountOf(body.id_token) ?? accountOf(access) ?? earlier?.account;
  return { access, refresh, expiresAt, ...(account && { account }) };
}

// The sign-in against `issuer`, which tests point at their own server.
export function chatgptSignIn(issuer = ISSUER): SignIn {
  const tokenUrl = `${issuer}/oauth/token`;
  return {
    ports: PORTS,
    // Codex's own redirect, which the client is registered for.
    redirectUri: (port) => `http://127.0.0.1:${port}/auth/callback`,

    authorize(redirectUri) {
      const { verifier, challenge } = pkce();
      const state = randomState();
      const params = new URLSearchParams({
        response_type: "code",
        client_id: CLIENT_ID,
        redirect_uri: redirectUri,
        scope: SCOPE,
        code_challenge: challenge,
        code_challenge_method: "S256",
        // Codex sends these three. The ID token then names the account, and the page is the short
        // one Codex shows. `originator` names the program, as it does on requests.
        id_token_add_organizations: "true",
        codex_cli_simplified_flow: "true",
        originator: "orbit",
        state,
      });
      return { url: `${issuer}/oauth/authorize?${params}`, state, verifier };
    },

    async exchange(code, verifier, redirectUri, signal) {
      const body = await tokenRequest(
        tokenUrl,
        {
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
          client_id: CLIENT_ID,
          code_verifier: verifier,
        },
        signal,
      );
      return tokensOf(body);
    },

    // Codex sends this as JSON. pi and OpenCode send a form, as orbit does.
    // A refresh token works once, so the host keeps the new one.
    async refresh(tokens, signal) {
      const body = await tokenRequest(
        tokenUrl,
        { grant_type: "refresh_token", refresh_token: tokens.refresh, client_id: CLIENT_ID },
        signal,
      );
      return tokensOf(body, tokens);
    },
  };
}
