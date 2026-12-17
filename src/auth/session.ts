import type { graphql } from "@octokit/graphql";
import {
  AuthenticationError,
  sourceLabel,
  type AuthProvider,
  type AuthSource,
  type AuthStatus,
} from "./types.js";
import { resolveHost, type HostInfo } from "./host.js";
import { readGhToken, type ExecFileFn } from "./gh-cli.js";
import { validateToken, type FetchFn } from "./validate.js";
import {
  DeviceFlow,
  type CreateDeviceAuthFn,
  type DeviceFlowPoll,
} from "./device-flow.js";
import { loadCredentials, saveCredentials } from "./token-store.js";
import { createResilientGraphQL } from "./resilient-client.js";

/** Env vars checked for a token, in precedence order. */
export const TOKEN_ENV_VARS = [
  "GITHUB_PROJECTS_MCP_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
] as const;

const SCOPES_FLAG = "project,read:org";

export interface AuthSessionDeps {
  /** Defaults to process.env (read live on every resolution). */
  env?: NodeJS.ProcessEnv;
  execFile?: ExecFileFn;
  fetch?: FetchFn;
  createDeviceAuth?: CreateDeviceAuthFn;
  /** Directory for the device-flow credential file. */
  configDir?: string;
  now?: () => number;
  log?: (message: string) => void;
}

type Problem =
  | "unset"
  | "duplicate"
  | "unauthorized"
  | "scope"
  | "rejected"
  | "gh-not-installed"
  | "gh-not-logged-in"
  | "gh-error"
  | "disabled"
  | "device-error";

interface Attempt {
  label: string;
  problem: Problem;
  detail: string;
}

interface Resolved {
  source: AuthSource;
  token: string;
  login: string;
  scopes: string[] | null;
  host: HostInfo;
  warnings: string[];
}

/** Thrown while the opt-in device flow is waiting for the browser step. */
export class DeviceFlowPendingError extends AuthenticationError {
  constructor(
    message: string,
    public readonly userCode: string,
    public readonly verificationUri: string,
    public readonly expiresAt: Date,
  ) {
    super(message, 401, true);
    this.name = "DeviceFlowPendingError";
  }
}

/** Thrown when GitHub could not be reached. Says nothing about the credentials. */
export class AuthNetworkError extends AuthenticationError {
  constructor(message: string) {
    super(message, undefined, true);
    this.name = "AuthNetworkError";
  }
}

function checkScopes(
  scopes: string[] | null,
): { ok: true; warning?: string } | { ok: false } {
  // Fine-grained PATs and GitHub App tokens do not report scopes.
  if (scopes === null) return { ok: true };
  if (scopes.includes("project")) return { ok: true };
  if (scopes.includes("read:project")) {
    return {
      ok: true,
      warning:
        "Token has `read:project` but not `project`: read tools work, tools that modify projects will fail.",
    };
  }
  return { ok: false };
}

/**
 * Owns credential resolution for the server.
 *
 * Order: GITHUB_PROJECTS_MCP_TOKEN, GITHUB_TOKEN, GH_TOKEN, then
 * `gh auth token`, then (only when GITHUB_CLIENT_ID is set) the device flow.
 *
 * Only a validated credential is cached, and only in memory. Failures are
 * never cached: every call that finds no working credential walks the chain
 * again, so fixing the problem outside the server (e.g. `gh auth login`)
 * takes effect on the next call without a restart.
 */
export class AuthSession implements AuthProvider {
  private readonly deps: AuthSessionDeps;
  private current: Resolved | null = null;
  private inflight: Promise<Resolved> | null = null;
  private deviceFlow: { clientId: string; flow: DeviceFlow } | null = null;

  /** GraphQL client that authenticates lazily and retries once after a 401. */
  readonly graphql: typeof graphql;

  constructor(deps: AuthSessionDeps = {}) {
    this.deps = deps;
    this.graphql = createResilientGraphQL(this);
  }

  private get env(): NodeJS.ProcessEnv {
    return this.deps.env ?? process.env;
  }

  private log(message: string): void {
    (this.deps.log ?? console.error)(message);
  }

  get baseUrl(): string {
    return (this.current?.host ?? resolveHost(this.env)).graphqlBaseUrl;
  }

  get restBaseUrl(): string {
    return (this.current?.host ?? resolveHost(this.env)).restBaseUrl;
  }

  /** Resolve (or reuse) a validated credential. Throws AuthenticationError. */
  async ensure(): Promise<void> {
    await this.resolved();
  }

  async getToken(): Promise<string> {
    return (await this.resolved()).token;
  }

  /**
   * The API answered 401 for `rejectedToken`. Forget it and resolve again
   * from scratch — for the gh source this re-runs `gh auth token`, which
   * picks up a `gh auth login` / `gh auth refresh` done since.
   */
  async refreshToken(rejectedToken?: string): Promise<string> {
    if (
      this.current &&
      (rejectedToken === undefined || this.current.token === rejectedToken)
    ) {
      this.current = null;
    }
    return (await this.resolved()).token;
  }

  /** Forget the cached credential (nothing on disk is touched). */
  invalidate(): void {
    this.current = null;
  }

  /**
   * Re-resolve and describe the active credential. Never includes the token.
   */
  async status(): Promise<AuthStatus> {
    this.current = null;
    const r = await this.resolved();
    return {
      authenticated: true,
      source: sourceLabel(r.source),
      login: r.login,
      scopes: r.scopes,
      host: r.host.host,
      warnings: r.warnings,
    };
  }

  private resolved(): Promise<Resolved> {
    if (this.current) return Promise.resolve(this.current);
    if (!this.inflight) {
      // Shared by concurrent callers, dropped as soon as it settles so a
      // rejection is never served to a later call.
      this.inflight = this.resolve()
        .then((r) => {
          this.current = r;
          return r;
        })
        .finally(() => {
          this.inflight = null;
        });
    }
    return this.inflight;
  }

  private async resolve(): Promise<Resolved> {
    const env = this.env;
    const host = resolveHost(env);
    const attempts: Attempt[] = [];

    const tryToken = async (
      source: AuthSource,
      token: string,
    ): Promise<Resolved | null> => {
      const label = describeSource(source);
      const result = await validateToken(token, host, { fetch: this.deps.fetch });
      if (result.ok) {
        const scopeCheck = checkScopes(result.scopes);
        if (!scopeCheck.ok) {
          attempts.push({
            label,
            problem: "scope",
            detail:
              `token is valid (login ${result.login}) but lacks the \`project\` scope ` +
              `(scopes: ${result.scopes?.join(", ") || "none"})`,
          });
          return null;
        }
        return {
          source,
          token,
          login: result.login,
          scopes: result.scopes,
          host,
          warnings: scopeCheck.warning ? [scopeCheck.warning] : [],
        };
      }
      if (result.kind === "network") {
        // Not a credential problem and every other source would hit the same
        // wall: stop here and say so.
        throw new AuthNetworkError(
          `Network error: could not reach ${host.host} to validate the credential from ${label} ` +
            `(${result.detail}). The credential was not rejected. ` +
            "Check your connection and call the tool again.",
        );
      }
      attempts.push({
        label,
        problem: result.kind === "unauthorized" ? "unauthorized" : "rejected",
        detail:
          result.kind === "unauthorized"
            ? "token rejected by GitHub (401 Bad credentials: wrong, revoked or expired)"
            : `GitHub refused the token (${result.detail})`,
      });
      return null;
    };

    const done = (r: Resolved): Resolved => {
      this.log(`Authenticated as ${r.login} via ${sourceLabel(r.source)} (${r.host.host})`);
      return r;
    };

    // 1. Environment variables
    const seen = new Map<string, string>();
    for (const name of TOKEN_ENV_VARS) {
      const value = (env[name] ?? "").trim();
      if (!value) {
        attempts.push({ label: name, problem: "unset", detail: "not set" });
        continue;
      }
      const sameAs = seen.get(value);
      if (sameAs) {
        attempts.push({
          label: name,
          problem: "duplicate",
          detail: `same token as ${sameAs}`,
        });
        continue;
      }
      seen.set(value, name);
      const r = await tryToken({ kind: "env", name }, value);
      if (r) return done(r);
    }

    // 2. GitHub CLI
    const gh = await readGhToken({ env, execFile: this.deps.execFile });
    if (gh.ok) {
      const r = await tryToken({ kind: "gh" }, gh.token);
      if (r) return done(r);
    } else {
      attempts.push({
        label: describeSource({ kind: "gh" }),
        problem:
          gh.reason === "not-installed"
            ? "gh-not-installed"
            : gh.reason === "not-logged-in"
              ? "gh-not-logged-in"
              : "gh-error",
        detail:
          gh.reason === "not-installed"
            ? `GitHub CLI not installed (${gh.detail})`
            : gh.reason === "not-logged-in"
              ? `not logged in to ${host.host} (${gh.detail})`
              : gh.detail,
      });
    }

    // 3. Device flow (opt-in legacy fallback)
    const clientId = (env.GITHUB_CLIENT_ID ?? "").trim();
    const deviceLabel = describeSource({ kind: "device-flow" });
    if (!clientId) {
      attempts.push({
        label: deviceLabel,
        problem: "disabled",
        detail: "disabled (GITHUB_CLIENT_ID not set)",
      });
    } else if (host.host !== "github.com") {
      attempts.push({
        label: deviceLabel,
        problem: "disabled",
        detail: `only supported for github.com, not ${host.host}`,
      });
    } else {
      const stored = loadCredentials(this.deps.configDir);
      if (stored && stored.host === host.host) {
        const r = await tryToken({ kind: "device-flow" }, stored.token);
        if (r) return done(r);
        // The stored credential stays on disk; a completed flow overwrites it.
      }

      let poll: DeviceFlowPoll;
      try {
        poll = await this.flowFor(clientId, host).poll();
      } catch (error: any) {
        attempts.push({
          label: deviceLabel,
          problem: "device-error",
          detail: `could not start (${String(error?.message ?? error).slice(0, 200)})`,
        });
        throw new AuthenticationError(failureMessage(attempts, host), 401);
      }

      if (poll.status === "authorized") {
        const r = await tryToken({ kind: "device-flow" }, poll.token);
        if (r) return done(r);
      } else {
        throw new DeviceFlowPendingError(
          pendingMessage(poll, attempts, this.deps.now ?? Date.now),
          poll.userCode,
          poll.verificationUri,
          poll.expiresAt,
        );
      }
    }

    throw new AuthenticationError(failureMessage(attempts, host), 401);
  }

  private flowFor(clientId: string, host: HostInfo): DeviceFlow {
    if (!this.deviceFlow || this.deviceFlow.clientId !== clientId) {
      const configDir = this.deps.configDir;
      this.deviceFlow = {
        clientId,
        flow: new DeviceFlow({
          clientId,
          createAuth: this.deps.createDeviceAuth,
          now: this.deps.now,
          onToken: (token) => {
            try {
              saveCredentials(
                {
                  token,
                  clientId,
                  host: host.host,
                  createdAt: new Date().toISOString(),
                },
                configDir,
              );
            } catch (error: any) {
              this.log(
                `Could not save device-flow credential: ${error?.message ?? error}`,
              );
            }
          },
        }),
      };
    }
    return this.deviceFlow.flow;
  }
}

function describeSource(source: AuthSource): string {
  switch (source.kind) {
    case "env":
      return source.name;
    case "gh":
      return "gh CLI (`gh auth token`)";
    case "device-flow":
      return "Device flow (GITHUB_CLIENT_ID)";
  }
}

function listAttempts(attempts: Attempt[]): string[] {
  return attempts.map((a, i) => `${i + 1}. ${a.label}: ${a.detail}`);
}

function hostFlag(host: HostInfo): string {
  return host.host === "github.com" ? "" : ` -h ${host.host}`;
}

function fixFor(attempts: Attempt[], host: HostInfo): string {
  const h = hostFlag(host);
  const login = `\`gh auth login${h} -s ${SCOPES_FLAG}\``;
  const refresh = `\`gh auth refresh${h} -s ${SCOPES_FLAG}\``;
  const gh = attempts.find((a) => a.label.startsWith("gh CLI"));

  switch (gh?.problem) {
    case "scope":
      return `Fix: run ${refresh} in a terminal, then call the tool again.`;
    case "gh-not-installed":
      return (
        `Fix: install the GitHub CLI (https://cli.github.com) and run ${login}, then call the tool again. ` +
        "Alternatively, put a token with the `project` scope in GITHUB_PROJECTS_MCP_TOKEN in this server's environment."
      );
    case "gh-error":
      return `Fix: check that \`gh auth token${h}\` works in a terminal (if it does not, run ${login}), then call the tool again.`;
    case "rejected":
      return `Fix: GitHub refused the gh token (see above). If that is not something you can clear (SSO authorization, rate limit), run ${login}, then call the tool again.`;
    default:
      return `Fix: run ${login} in a terminal, then call the tool again.`;
  }
}

function failureMessage(attempts: Attempt[], host: HostInfo): string {
  return [
    `GitHub authentication failed for ${host.host}. Sources tried, in order:`,
    ...listAttempts(attempts),
    "",
    fixFor(attempts, host),
    "Nothing is cached: credentials are re-read on the next call.",
  ].join("\n");
}

function pendingMessage(
  poll: Extract<DeviceFlowPoll, { status: "pending" }>,
  attempts: Attempt[],
  now: () => number,
): string {
  const minutes = Math.max(0, Math.round((poll.expiresAt.getTime() - now()) / 60000));
  return [
    poll.replacedExpired
      ? "GitHub device-flow authorization still pending. The previous code expired, so this is a new one:"
      : "GitHub device-flow authorization still pending:",
    `1. Open: ${poll.verificationUri}`,
    `2. Enter code: ${poll.userCode}`,
    `The code expires at ${poll.expiresAt.toISOString()} (in about ${minutes} min). ` +
      "After authorizing in the browser, call the tool again.",
    "",
    "Sources tried before the device flow:",
    ...listAttempts(attempts),
  ].join("\n");
}
