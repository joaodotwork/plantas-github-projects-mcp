import { execFile as nodeExecFile } from "node:child_process";

export interface ExecFileOptions {
  timeout: number;
  env: NodeJS.ProcessEnv;
}

/** Promise-style execFile. Injected in tests; never goes through a shell. */
export type ExecFileFn = (
  file: string,
  args: string[],
  options: ExecFileOptions,
) => Promise<{ stdout: string; stderr: string }>;

export const defaultExecFile: ExecFileFn = (file, args, options) =>
  new Promise((resolve, reject) => {
    nodeExecFile(
      file,
      args,
      {
        timeout: options.timeout,
        env: options.env,
        encoding: "utf8",
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(Object.assign(error, { stdout, stderr }));
        } else {
          resolve({ stdout, stderr });
        }
      },
    );
  });

export type GhTokenResult =
  | { ok: true; token: string }
  | {
      ok: false;
      reason: "not-installed" | "not-logged-in" | "timeout" | "error";
      detail: string;
    };

/** PATH lookup first; GUI-launched MCP hosts often have a PATH without Homebrew. */
export const GH_CANDIDATES = ["gh", "/opt/homebrew/bin/gh", "/usr/local/bin/gh"];

export const GH_TIMEOUT_MS = 5000;

/**
 * Token env vars that make `gh auth token` echo the environment instead of
 * its own stored login. They are tried as their own sources before gh, so gh
 * must be asked without them.
 */
const TOKEN_ENV_VARS = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
];

function firstLine(text: unknown): string {
  return String(text ?? "")
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0)
    ?.slice(0, 200) ?? "";
}

/**
 * Run `gh auth token` and return the token gh has stored.
 * The token is returned to the caller only: never logged, never persisted.
 */
export async function readGhToken(
  options: {
    env?: NodeJS.ProcessEnv;
    execFile?: ExecFileFn;
    timeoutMs?: number;
  } = {},
): Promise<GhTokenResult> {
  const env = options.env ?? process.env;
  const exec = options.execFile ?? defaultExecFile;
  const timeout = options.timeoutMs ?? GH_TIMEOUT_MS;

  const ghHost = (env.GH_HOST ?? "").trim();
  const args = ["auth", "token"];
  if (ghHost) args.push("--hostname", ghHost);

  const childEnv: NodeJS.ProcessEnv = { ...env };
  for (const name of TOKEN_ENV_VARS) delete childEnv[name];

  for (const bin of GH_CANDIDATES) {
    try {
      const { stdout } = await exec(bin, args, { timeout, env: childEnv });
      const token = String(stdout ?? "").trim();
      if (!token) {
        return {
          ok: false,
          reason: "not-logged-in",
          detail: "`gh auth token` printed nothing",
        };
      }
      return { ok: true, token };
    } catch (error: any) {
      if (error?.code === "ENOENT") continue; // not at this location, try the next
      if (error?.killed || error?.signal === "SIGTERM" || error?.code === "ETIMEDOUT") {
        return {
          ok: false,
          reason: "timeout",
          detail: `\`gh auth token\` did not answer within ${Math.round(timeout / 1000)} s`,
        };
      }
      if (typeof error?.code === "number") {
        // gh ran and exited non-zero: no stored login for this host
        return {
          ok: false,
          reason: "not-logged-in",
          detail: firstLine(error.stderr) || `gh exited with code ${error.code}`,
        };
      }
      return {
        ok: false,
        reason: "error",
        detail: firstLine(error?.message) || "could not run gh",
      };
    }
  }

  return {
    ok: false,
    reason: "not-installed",
    detail: `gh not found on PATH, ${GH_CANDIDATES.slice(1).join(" or ")}`,
  };
}
