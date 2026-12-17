import { createOAuthDeviceAuth } from "@octokit/auth-oauth-device";

export interface DeviceVerification {
  device_code: string;
  user_code: string;
  verification_uri: string;
  expires_in: number;
  interval: number;
}

/** Subset of createOAuthDeviceAuth we rely on. Injected in tests. */
export type CreateDeviceAuthFn = (options: {
  clientType: "oauth-app";
  clientId: string;
  scopes: string[];
  onVerification: (verification: DeviceVerification) => void | Promise<void>;
}) => (options: { type: "oauth" }) => Promise<{ token: string }>;

export type DeviceFlowPoll =
  | { status: "authorized"; token: string }
  | {
      status: "pending";
      userCode: string;
      verificationUri: string;
      expiresAt: Date;
      /** True when the previous code expired or failed and this is a replacement. */
      replacedExpired: boolean;
    };

export const DEVICE_FLOW_SCOPES = ["read:project", "project", "repo"];
export const DEVICE_FLOW_START_TIMEOUT_MS = 5000;

interface PendingCode {
  userCode: string;
  verificationUri: string;
  expiresAt: number;
}

/**
 * GitHub OAuth device flow for an OAuth App, as a non-blocking state machine.
 *
 * `poll()` never waits for the user: it returns the token if the browser
 * step already completed, otherwise the code that is currently valid
 * (requesting a fresh one when there is none or the last one expired).
 * The token exchange is polled in the background; its failure is recorded,
 * never cached as a rejected promise and never left unhandled.
 *
 * OAuth App tokens do not expire and have no refresh token, so there is no
 * refresh path here.
 */
export class DeviceFlow {
  private readonly clientId: string;
  private readonly createAuth: CreateDeviceAuthFn;
  private readonly now: () => number;
  private readonly startTimeoutMs: number;
  private readonly onToken?: (token: string) => void;

  private generation = 0;
  private pending: PendingCode | null = null;
  private completedToken: string | null = null;
  private hadCode = false;

  constructor(options: {
    clientId: string;
    createAuth?: CreateDeviceAuthFn;
    now?: () => number;
    startTimeoutMs?: number;
    /** Called once, from the background poll, when the user has authorized. */
    onToken?: (token: string) => void;
  }) {
    this.clientId = options.clientId;
    this.createAuth =
      options.createAuth ?? (createOAuthDeviceAuth as unknown as CreateDeviceAuthFn);
    this.now = options.now ?? Date.now;
    this.startTimeoutMs = options.startTimeoutMs ?? DEVICE_FLOW_START_TIMEOUT_MS;
    this.onToken = options.onToken;
  }

  async poll(): Promise<DeviceFlowPoll> {
    if (this.completedToken) {
      const token = this.completedToken;
      this.completedToken = null;
      return { status: "authorized", token };
    }

    if (this.pending && this.now() < this.pending.expiresAt) {
      return this.describe(this.pending, false);
    }

    return this.start();
  }

  private describe(code: PendingCode, replacedExpired: boolean): DeviceFlowPoll {
    return {
      status: "pending",
      userCode: code.userCode,
      verificationUri: code.verificationUri,
      expiresAt: new Date(code.expiresAt),
      replacedExpired,
    };
  }

  /** Request a new device code and start polling for its token in the background. */
  private async start(): Promise<DeviceFlowPoll> {
    const generation = ++this.generation;
    const replacedExpired = this.hadCode;
    this.pending = null;

    let announce!: (code: PendingCode) => void;
    const verification = new Promise<PendingCode>((resolve) => {
      announce = resolve;
    });

    const auth = this.createAuth({
      clientType: "oauth-app",
      clientId: this.clientId,
      scopes: DEVICE_FLOW_SCOPES,
      onVerification: (v) => {
        const code: PendingCode = {
          userCode: v.user_code,
          verificationUri: v.verification_uri,
          expiresAt: this.now() + v.expires_in * 1000,
        };
        if (generation === this.generation) {
          this.pending = code;
          this.hadCode = true;
        }
        announce(code);
      },
    });

    // Background poll. Settles when the user authorizes, or rejects when the
    // code expires / is denied. Either way the outcome is folded into state.
    const background: Promise<"authorized"> = Promise.resolve()
      .then(() => auth({ type: "oauth" }))
      .then(
        (result) => {
          if (generation === this.generation) {
            this.pending = null;
            this.completedToken = result.token;
          }
          try {
            this.onToken?.(result.token);
          } catch {
            // persistence is best-effort
          }
          return "authorized" as const;
        },
        (error) => {
          if (generation === this.generation) {
            // Next poll() starts a fresh code.
            this.pending = null;
          }
          throw error;
        },
      );
    // Nobody may be awaiting this by the time it rejects (code expiry is
    // ~15 minutes away): make sure it can never be an unhandled rejection.
    background.catch(() => {});

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), this.startTimeoutMs);
      timer.unref?.();
    });

    try {
      const first = await Promise.race([verification, background, timeout]);
      if (first === "timeout") {
        // Abandon this attempt; a late answer must not resurrect it.
        if (generation === this.generation) {
          this.generation++;
          this.pending = null;
        }
        throw new Error(
          `timed out after ${Math.round(this.startTimeoutMs / 1000)} s requesting a device code`,
        );
      }
      if (first === "authorized") {
        return this.poll();
      }
      return this.describe(first, replacedExpired);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
