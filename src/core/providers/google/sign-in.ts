import { createHash } from "node:crypto";
import { isObject } from "../../fs";
import { pkce, randomState, tokenRequest, TokenRefused } from "../oauth";
import type { OAuthClient, SignIn, SignInTokens } from "../provider";

// Google's sign-in to a Google AI plan for third-party apps. Its tokens call the Gemini API's
// per-user quota route (interactions:createPerUserQuota), which bills the user's plan.
//
// This is the only Google sign-in that Google lets a third-party app use. The Gemini CLI's and
// Antigravity's terms forbid other software from using their sign-ins: see the Gemini CLI's
// docs/resources/tos-privacy.md and antigravity.google/docs/faq. Google accepts this scope only from
// an OAuth client it approved, one per app, so the host brings its own client.
//
// Google documents none of what follows. It was learned from fx (vercel-labs/fx, Apache-2.0), files
// google_oauth.zig, dpop.zig and google_refresh.zig, and matches what pi's and Hermes's pull
// requests describe:
// - A Desktop app client, PKCE with S256, and a redirect to a loopback port of the app's choice.
// - The scope generative-language.peruserquota, with openid, email and profile.
// - Each token request carries a DPoP proof (RFC 9449), signed with ES256 by a P-256 key made at
//   the code exchange. The key stays with the refresh token, since Google binds the tokens to it.
// - At the code exchange, the proof's jti is the base64url SHA-256 of the code. Google refuses a
//   random one there. A refresh takes a random jti.
// - A refresh refused with use_dpop_nonce is sent once more with the DPoP-Nonce Google answered
//   with. One refused with invalid_dpop_proof is sent once more with Google's time from its Date header.
// - A refresh token lasts seven days, after which the user signs in again.

const AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const PLAN_SCOPE = "https://www.googleapis.com/auth/generative-language.peruserquota";

type Endpoints = { authorize: string; token: string };
// A P-256 key as a JSON Web Key. `d` is its private part.
type Jwk = { kty: string; crv: string; x: string; y: string; d: string };
// The key the tokens are bound to.
type Binding = { key: Jwk };

const base64url = (bytes: ArrayBuffer | Uint8Array | string) => Buffer.from(bytes as Uint8Array).toString("base64url");
const json64 = (value: object) => base64url(JSON.stringify(value));

async function newKey() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
  return (await crypto.subtle.exportKey("jwk", pair.privateKey)) as Jwk;
}

// A DPoP proof for a POST to `url`. WebCrypto signs ECDSA as r and s side by side, which is the
// form a JSON Web Signature takes.
async function proof(key: Jwk, url: string, jti: string, iat: number, nonce?: string) {
  const { kty, crv, x, y } = key;
  const header = json64({ typ: "dpop+jwt", alg: "ES256", jwk: { kty, crv, x, y } });
  const payload = json64({ jti, htm: "POST", htu: url, iat, ...(nonce && { nonce }) });
  const signer = await crypto.subtle.importKey("jwk", key, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    signer,
    Buffer.from(`${header}.${payload}`),
  );
  return `${header}.${payload}.${base64url(signature)}`;
}

const seconds = () => Math.floor(Date.now() / 1000);

// The tokens in a token response. Google's access token is opaque, so its expiry is `expires_in`.
// A refresh may leave out the refresh token, and then the earlier one stays.
function tokensOf(body: Record<string, unknown>, binding: Binding, earlier?: SignInTokens): SignInTokens {
  const access = body.access_token;
  const refresh = body.refresh_token ?? earlier?.refresh;
  if (typeof access !== "string" || typeof refresh !== "string") throw new Error("the sign-in server sent no tokens");
  // The user may untick the plan on Google's consent page. The tokens then can't reach the plan.
  if (typeof body.scope === "string" && !body.scope.split(" ").includes(PLAN_SCOPE))
    throw new Error("Google didn't grant access to the Google AI plan. Sign in again and allow it");
  const lifetime = typeof body.expires_in === "number" ? body.expires_in : 3600;
  return { access, refresh, expiresAt: Date.now() + lifetime * 1000, native: binding };
}

// The sign-in with the host's client. Tests point `endpoints` at their own server.
export function googleSignIn(
  client: OAuthClient,
  endpoints: Endpoints = { authorize: AUTHORIZE_URL, token: TOKEN_URL },
): SignIn {
  const credentials = { client_id: client.id, client_secret: client.secret };
  return {
    // A Desktop client takes a redirect to any loopback port, so the system picks a free one.
    ports: [0],
    redirectUri: (port) => `http://127.0.0.1:${port}/oauth2callback`,

    authorize(redirectUri) {
      const { verifier, challenge } = pkce();
      const state = randomState();
      const params = new URLSearchParams({
        client_id: client.id,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: `openid email profile ${PLAN_SCOPE}`,
        code_challenge: challenge,
        code_challenge_method: "S256",
        state,
      });
      return { url: `${endpoints.authorize}?${params}`, state, verifier };
    },

    // A code works once, so the exchange is never sent again.
    async exchange(code, verifier, redirectUri, signal) {
      const key = await newKey();
      const jti = base64url(createHash("sha256").update(code).digest());
      const body = await tokenRequest(
        endpoints.token,
        { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri, ...credentials },
        signal,
        { DPoP: await proof(key, endpoints.token, jti, seconds()) },
      );
      return tokensOf(body, { key });
    },

    async refresh(tokens, signal) {
      const binding = tokens.native as Binding | undefined;
      if (!isObject(binding?.key)) throw new Error("the saved sign-in has no key");
      const params = { grant_type: "refresh_token", refresh_token: tokens.refresh, ...credentials };
      let nonce: string | undefined;
      let iat = seconds();
      for (let attempt = 0; ; attempt++) {
        const dpop = await proof(
          binding.key,
          endpoints.token,
          base64url(crypto.getRandomValues(new Uint8Array(32))),
          iat,
          nonce,
        );
        try {
          return tokensOf(await tokenRequest(endpoints.token, params, signal, { DPoP: dpop }), binding, tokens);
        } catch (error) {
          if (!(error instanceof TokenRefused) || attempt > 0) throw error;
          const answered = error.headers.get("dpop-nonce");
          const date = Date.parse(error.headers.get("date") ?? "");
          if (error.code === "use_dpop_nonce" && answered) nonce = answered;
          else if (error.code === "invalid_dpop_proof" && Number.isFinite(date)) iat = Math.floor(date / 1000);
          else throw error;
        }
      }
    },
  };
}
