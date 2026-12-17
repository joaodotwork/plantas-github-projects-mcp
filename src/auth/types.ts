/**
 * Minimal contract the resilient GraphQL client needs from the auth layer.
 * Implemented by AuthSession.
 */
export interface AuthProvider {
  /** Get a currently valid token (resolving credentials if needed). */
  getToken(): Promise<string>;
  /**
   * Called after the API answered 401 for `rejectedToken`: drop it, resolve
   * credentials again from scratch and return the new token, or throw.
   */
  refreshToken(rejectedToken?: string): Promise<string>;
  /** GraphQL base URL (without the trailing /graphql). Defaults to api.github.com. */
  readonly baseUrl?: string;
}

/**
 * Any failure to obtain a working credential. `message` is always the full,
 * user-facing text (what was tried, why it failed, how to fix it).
 */
export class AuthenticationError extends Error {
  constructor(
    message: string,
    public readonly statusCode?: number,
    public readonly isRetryable: boolean = false,
  ) {
    super(message);
    this.name = "AuthenticationError";
  }
}

/** Where a working credential came from. */
export type AuthSource =
  | { kind: "env"; name: string }
  | { kind: "gh" }
  | { kind: "device-flow" };

export function sourceLabel(source: AuthSource): string {
  return source.kind === "env" ? source.name : source.kind;
}

/** Safe-to-display description of the active credential. Never holds the token. */
export interface AuthStatus {
  authenticated: true;
  /** Env var name, "gh", or "device-flow". */
  source: string;
  login: string;
  /** OAuth scopes from X-OAuth-Scopes; null when GitHub does not report them (fine-grained / app tokens). */
  scopes: string[] | null;
  host: string;
  warnings: string[];
}

/** Credential persisted by the opt-in device flow. Plain JSON, file mode 0600. */
export interface StoredCredentials {
  token: string;
  clientId: string;
  host: string;
  createdAt: string;
}
