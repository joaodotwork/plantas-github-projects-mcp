/** What the REST helper needs from the auth session. */
export interface RestAuth {
  getToken(): Promise<string>;
  /** REST base URL without a trailing slash, e.g. https://api.github.com */
  readonly restBaseUrl: string;
}

/**
 * Call the GitHub REST API. `path` starts with a slash and is appended to the
 * session's REST base URL; encode path segments with `encodeURIComponent`.
 * Resolves to the parsed JSON body, or throws
 * `GitHub REST API error (<status>): <body>` on a non-2xx answer.
 */
export type RestFn = <T = Record<string, unknown>>(
  method: string,
  path: string,
  body?: unknown
) => Promise<T>;

/**
 * Build a `RestFn` bound to an auth session. The token and base URL are read
 * on every call, so a credential refreshed by the session is picked up.
 *
 * Unlike the GraphQL client this does not retry after a 401.
 */
export function createRest(auth: RestAuth): RestFn {
  return async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const token = await auth.getToken();
    const response = await fetch(`${auth.restBaseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

    if (!response.ok) {
      const errorBody = await response.text();
      throw new Error(`GitHub REST API error (${response.status}): ${errorBody}`);
    }

    return (await response.json()) as T;
  };
}
