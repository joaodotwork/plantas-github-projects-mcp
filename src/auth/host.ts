export interface HostInfo {
  /** Hostname as gh understands it, e.g. "github.com". */
  host: string;
  /** Base for GraphQL: `${graphqlBaseUrl}/graphql`. */
  graphqlBaseUrl: string;
  /** Base for REST calls. */
  restBaseUrl: string;
}

/** Resolve the GitHub host from GH_HOST (default github.com). */
export function resolveHost(env: NodeJS.ProcessEnv = process.env): HostInfo {
  const raw = (env.GH_HOST ?? "").trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
  const host = raw || "github.com";
  if (host === "github.com") {
    return {
      host,
      graphqlBaseUrl: "https://api.github.com",
      restBaseUrl: "https://api.github.com",
    };
  }
  // GitHub Enterprise Server layout
  return {
    host,
    graphqlBaseUrl: `https://${host}/api`,
    restBaseUrl: `https://${host}/api/v3`,
  };
}
