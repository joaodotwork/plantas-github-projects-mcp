import type { HostInfo } from "./host.js";

export type FetchFn = typeof fetch;

export type ValidationResult =
  | { ok: true; login: string; scopes: string[] | null }
  /** GitHub answered 401: the token is wrong, revoked or expired. */
  | { ok: false; kind: "unauthorized"; detail: string }
  /** GitHub could not be reached (or answered 5xx). Says nothing about the token. */
  | { ok: false; kind: "network"; detail: string }
  /** GitHub answered, but not with a usable viewer (403, SSO, rate limit, ...). */
  | { ok: false; kind: "rejected"; detail: string };

export const VALIDATE_TIMEOUT_MS = 4000;

function describeNetworkError(error: any): string {
  if (error?.name === "TimeoutError" || error?.name === "AbortError") {
    return "request timed out";
  }
  const cause = error?.cause;
  const code = cause?.code ?? error?.code;
  const message = cause?.message ?? error?.message ?? String(error);
  return code && !String(message).includes(code) ? `${code}: ${message}` : String(message);
}

/**
 * Validate a token with `viewer { login }` and read its scopes from the
 * X-OAuth-Scopes response header. The token only ever goes into the
 * Authorization header; nothing here logs it or puts it in a result.
 */
export async function validateToken(
  token: string,
  host: HostInfo,
  options: { fetch?: FetchFn; timeoutMs?: number } = {},
): Promise<ValidationResult> {
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? VALIDATE_TIMEOUT_MS;

  let response: Response;
  try {
    response = await doFetch(`${host.graphqlBaseUrl}/graphql`, {
      method: "POST",
      headers: {
        authorization: `bearer ${token}`,
        "content-type": "application/json",
        accept: "application/vnd.github+json",
        "user-agent": "github-projects-mcp",
      },
      body: JSON.stringify({ query: "query { viewer { login } }" }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return { ok: false, kind: "network", detail: describeNetworkError(error) };
  }

  if (response.status === 401) {
    return { ok: false, kind: "unauthorized", detail: "401 Bad credentials" };
  }
  if (response.status >= 500) {
    return {
      ok: false,
      kind: "network",
      detail: `${host.host} answered HTTP ${response.status}`,
    };
  }

  let body: any = null;
  try {
    body = await response.json();
  } catch {
    // fall through with body = null
  }

  const login = body?.data?.viewer?.login;
  if (response.ok && typeof login === "string" && login) {
    const header = response.headers.get("x-oauth-scopes");
    const scopes =
      header === null
        ? null
        : header
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
    return { ok: true, login, scopes };
  }

  const apiMessage =
    body?.message ?? body?.errors?.[0]?.message ?? "no viewer in response";
  return {
    ok: false,
    kind: "rejected",
    detail: `HTTP ${response.status}: ${String(apiMessage).slice(0, 200)}`,
  };
}
