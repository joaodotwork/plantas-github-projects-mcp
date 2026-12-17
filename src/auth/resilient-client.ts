import { graphql } from "@octokit/graphql";
import type { AuthProvider } from "./types.js";
import { AuthenticationError } from "./types.js";

type GraphQLFn = typeof graphql;

function isAuthError(error: any): boolean {
  // Octokit GraphQL errors include status on HttpError
  if (error?.status === 401) return true;
  // Check message patterns
  const msg = error?.message?.toLowerCase() ?? "";
  return msg.includes("bad credentials") || msg.includes("unauthorized");
}

function clientFor(provider: AuthProvider, token: string): GraphQLFn {
  return graphql.defaults({
    ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
    headers: { authorization: `token ${token}` },
  });
}

/**
 * Creates a GraphQL client that, on a 401, asks the provider for a fresh
 * credential exactly once and retries.
 * Conforms to the GraphQLFn type used by tool modules.
 */
export function createResilientGraphQL(provider: AuthProvider): GraphQLFn {
  const execute = async (query: string, parameters?: Record<string, any>) => {
    const token = await provider.getToken();

    try {
      return await clientFor(provider, token)(query, parameters);
    } catch (error: any) {
      if (!isAuthError(error)) throw error;

      let newToken: string;
      try {
        newToken = await provider.refreshToken(token);
      } catch (refreshError: any) {
        if (refreshError instanceof AuthenticationError) throw refreshError;
        throw new AuthenticationError(
          `GitHub rejected the credential (401) and resolving a new one failed: ${refreshError?.message ?? refreshError}`,
          401,
        );
      }

      try {
        return await clientFor(provider, newToken)(query, parameters);
      } catch (retryError: any) {
        // Only a second 401 is an auth failure; anything else is the query's own error.
        if (!isAuthError(retryError)) throw retryError;
        throw new AuthenticationError(
          "GitHub rejected the credential (401) again after re-reading it. " +
            "Run `gh auth status` to check the login, or call the auth_status tool for details.",
          401,
        );
      }
    }
  };

  // GraphQLFn is a callable with .defaults() etc. We only need the callable part
  // since tool modules call it as gql(query, vars).
  return execute as unknown as GraphQLFn;
}
