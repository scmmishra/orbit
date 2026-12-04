import { createHash } from "node:crypto";
import { isObject } from "../fs";

// What a provider's sign-in by OAuth needs, whatever the provider: PKCE, a random state, a token
// request, and the claims of a JSON Web Token. It does no I/O but the token request.
// https://datatracker.ietf.org/doc/html/rfc7636

const random = (bytes: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64url");

// A PKCE verifier and its S256 challenge.
export function pkce() {
  const verifier = random(64);
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

export const randomState = () => random(32);

// A token's claims, without checking its signature: orbit only reads what the server just sent it.
export function jwtClaims(token: unknown): Record<string, unknown> {
  if (typeof token !== "string") return {};
  try {
    const claims: unknown = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString());
    return isObject(claims) ? claims : {};
  } catch {
    return {};
  }
}

// A token endpoint's refusal. Its message names only the OAuth error code: the body may echo the
// code or the token that was sent. `headers` are the response's, which a sign-in may read, such as
// a DPoP nonce.
export class TokenRefused extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    readonly headers: Headers,
  ) {
    super(`the sign-in server refused the request (${status}${code ? `: ${code}` : ""})`);
  }
}

// Posts a form to a token endpoint and returns its JSON answer. `headers` are added to the request.
export async function tokenRequest(
  url: string,
  params: Record<string, string>,
  signal?: AbortSignal,
  headers: Record<string, string> = {},
) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json", ...headers },
    body: new URLSearchParams(params),
    signal,
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const code = isObject(body) && typeof body.error === "string" ? body.error : undefined;
    throw new TokenRefused(response.status, code, response.headers);
  }
  if (!isObject(body)) throw new Error("the sign-in server answered without tokens");
  return body;
}
