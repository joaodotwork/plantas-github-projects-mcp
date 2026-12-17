import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The API client is mocked: no test here talks to GitHub.
vi.mock("@octokit/graphql", () => {
  const graphql = Object.assign(vi.fn(), { defaults: vi.fn() });
  return { graphql };
});

import { graphql } from "@octokit/graphql";
import { AuthSession, AuthNetworkError, DeviceFlowPendingError } from "./session.js";
import { AuthenticationError } from "./types.js";
import type { ExecFileFn } from "./gh-cli.js";
import { loadCredentials, saveCredentials } from "./token-store.js";
import {
  fakeDeviceAuth,
  tokenOf,
  unauthorizedResponse,
  viewerResponse,
} from "./test-helpers.js";

const GOOD_SCOPES = "gist, project, read:org, repo";
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** execFile fake for a logged-in gh that prints `token`. */
function ghPrints(...tokens: string[]) {
  const fn = vi.fn<ExecFileFn>();
  tokens.forEach((t, i) => {
    if (i === tokens.length - 1) fn.mockResolvedValue({ stdout: `${t}\n`, stderr: "" });
    else fn.mockResolvedValueOnce({ stdout: `${t}\n`, stderr: "" });
  });
  return fn;
}

function ghNotInstalled() {
  return vi
    .fn<ExecFileFn>()
    .mockRejectedValue(Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" }));
}

function ghNotLoggedIn() {
  return vi.fn<ExecFileFn>().mockRejectedValue(
    Object.assign(new Error("Command failed"), {
      code: 1,
      stderr: "no oauth token found for github.com",
    }),
  );
}

/** fetch fake: answers the validation call per token. Unknown tokens get 401. */
function github(tokens: Record<string, { login: string; scopes: string | null }>) {
  return vi.fn(async (_url: any, init?: RequestInit) => {
    const known = tokens[tokenOf(init)];
    return known ? viewerResponse(known.login, known.scopes) : unauthorizedResponse();
  });
}

describe("AuthSession", () => {
  let root: string;
  let configDir: string;
  const log = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    root = fs.mkdtempSync(path.join(os.tmpdir(), "gpm-session-"));
    configDir = path.join(root, "github-projects-mcp");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function session(deps: ConstructorParameters<typeof AuthSession>[0]) {
    return new AuthSession({ configDir, log, env: {}, ...deps });
  }

  describe("gh CLI source", () => {
    it("authenticates through gh with no env vars, no prompt and no stored file", async () => {
      const execFile = ghPrints("gho_from_gh");
      const fake = fakeDeviceAuth();
      const s = session({
        execFile,
        fetch: github({ gho_from_gh: { login: "octocat", scopes: GOOD_SCOPES } }),
        createDeviceAuth: fake.createAuth,
      });

      expect(await s.getToken()).toBe("gho_from_gh");
      expect(await s.status()).toMatchObject({ source: "gh", login: "octocat" });
      expect(fake.createAuth).not.toHaveBeenCalled();
      // nothing persisted for a gh token
      expect(fs.existsSync(configDir)).toBe(false);
    });

    it("caches the validated credential in memory: gh runs once across calls", async () => {
      const execFile = ghPrints("gho_from_gh");
      const fetch = github({ gho_from_gh: { login: "octocat", scopes: GOOD_SCOPES } });
      const s = session({ execFile, fetch });
      await s.ensure();
      await s.ensure();
      await s.getToken();
      expect(execFile).toHaveBeenCalledOnce();
      expect(fetch).toHaveBeenCalledOnce();
    });

    it("shares one resolution between concurrent first calls", async () => {
      const execFile = ghPrints("gho_from_gh");
      const s = session({
        execFile,
        fetch: github({ gho_from_gh: { login: "octocat", scopes: GOOD_SCOPES } }),
      });
      await Promise.all([s.ensure(), s.ensure(), s.ensure()]);
      expect(execFile).toHaveBeenCalledOnce();
    });

    it("ignores an unreadable credentials.enc: no device flow, file left untouched", async () => {
      fs.mkdirSync(configDir, { recursive: true });
      const legacy = path.join(configDir, "credentials.enc");
      const garbage = Buffer.from("garbage that no longer decrypts");
      fs.writeFileSync(legacy, garbage);

      const fake = fakeDeviceAuth();
      const s = session({
        // client id set: the device flow is available, but must not be reached
        env: { GITHUB_CLIENT_ID: "cid" },
        execFile: ghPrints("gho_from_gh"),
        fetch: github({ gho_from_gh: { login: "octocat", scopes: GOOD_SCOPES } }),
        createDeviceAuth: fake.createAuth,
      });

      expect(await s.status()).toMatchObject({ source: "gh", login: "octocat" });
      expect(fake.createAuth).not.toHaveBeenCalled();
      expect(fs.readFileSync(legacy)).toEqual(garbage);
      expect(fs.readdirSync(configDir)).toEqual(["credentials.enc"]);
    });

    it("after a 401 from the API, re-reads the gh token exactly once and retries", async () => {
      const execFile = ghPrints("gho_old", "gho_new");
      const fetch = github({
        gho_old: { login: "octocat", scopes: GOOD_SCOPES },
        gho_new: { login: "octocat", scopes: GOOD_SCOPES },
      });

      const calls: string[] = [];
      vi.mocked(graphql.defaults).mockImplementation(((options: any) => {
        const token = String(options.headers.authorization).replace(/^token /, "");
        return async () => {
          calls.push(token);
          if (token === "gho_old") {
            throw Object.assign(new Error("Bad credentials"), { status: 401 });
          }
          return { viewer: { login: "octocat" } };
        };
      }) as any);

      const s = session({ execFile, fetch });
      await s.ensure();
      expect(execFile).toHaveBeenCalledTimes(1);

      // gho_old is revoked between validation and use (user ran `gh auth refresh`)
      const result = await s.graphql("query { viewer { login } }");

      expect(result).toEqual({ viewer: { login: "octocat" } });
      expect(calls).toEqual(["gho_old", "gho_new"]);
      expect(execFile).toHaveBeenCalledTimes(2); // initial read + exactly one re-read
      expect(await s.getToken()).toBe("gho_new");
    });

    it("stops after one retry when the re-read token is rejected too", async () => {
      const execFile = ghPrints("gho_same");
      const fetch = github({ gho_same: { login: "octocat", scopes: GOOD_SCOPES } });
      const query = vi.fn().mockRejectedValue(
        Object.assign(new Error("Bad credentials"), { status: 401 }),
      );
      vi.mocked(graphql.defaults).mockReturnValue(query as any);

      const s = session({ execFile, fetch });
      await expect(s.graphql("query { viewer { login } }")).rejects.toThrow(AuthenticationError);
      expect(query).toHaveBeenCalledTimes(2);
      expect(execFile).toHaveBeenCalledTimes(2);
    });

    it("asks gh for the configured GH_HOST and validates against it", async () => {
      const execFile = ghPrints("ghe_tok");
      const fetch = github({ ghe_tok: { login: "corp", scopes: GOOD_SCOPES } });
      const s = session({ env: { GH_HOST: "ghe.example.com" }, execFile, fetch });
      expect(await s.status()).toMatchObject({ host: "ghe.example.com", source: "gh" });
      expect(execFile.mock.calls[0][1]).toEqual(["auth", "token", "--hostname", "ghe.example.com"]);
      expect(fetch.mock.calls[0][0]).toBe("https://ghe.example.com/api/graphql");
      expect(s.restBaseUrl).toBe("https://ghe.example.com/api/v3");
    });
  });

  describe("environment variables", () => {
    const all = {
      GITHUB_PROJECTS_MCP_TOKEN: "tok_mcp",
      GITHUB_TOKEN: "tok_github",
      GH_TOKEN: "tok_gh",
    };
    const everyTokenValid = () =>
      github({
        tok_mcp: { login: "mcp", scopes: GOOD_SCOPES },
        tok_github: { login: "github", scopes: GOOD_SCOPES },
        tok_gh: { login: "gh", scopes: GOOD_SCOPES },
        gho_from_gh: { login: "cli", scopes: GOOD_SCOPES },
      });

    it("prefers GITHUB_PROJECTS_MCP_TOKEN, then GITHUB_TOKEN, then GH_TOKEN, then gh", async () => {
      const cases: Array<[NodeJS.ProcessEnv, string]> = [
        [all, "GITHUB_PROJECTS_MCP_TOKEN"],
        [{ GITHUB_TOKEN: all.GITHUB_TOKEN, GH_TOKEN: all.GH_TOKEN }, "GITHUB_TOKEN"],
        [{ GH_TOKEN: all.GH_TOKEN }, "GH_TOKEN"],
        [{}, "gh"],
      ];
      for (const [env, expected] of cases) {
        const execFile = ghPrints("gho_from_gh");
        const s = session({ env, execFile, fetch: everyTokenValid() });
        expect((await s.status()).source).toBe(expected);
        // gh is only consulted when no env token worked
        expect(execFile).toHaveBeenCalledTimes(expected === "gh" ? 1 : 0);
      }
    });

    it("falls through a 401 env token to the next source", async () => {
      const execFile = ghPrints("gho_from_gh");
      const s = session({
        env: { GITHUB_TOKEN: "tok_revoked" },
        execFile,
        fetch: github({ gho_from_gh: { login: "cli", scopes: GOOD_SCOPES } }),
      });
      expect(await s.status()).toMatchObject({ source: "gh", login: "cli" });
    });

    it("validates a token that appears in two env vars only once", async () => {
      const fetch = github({});
      const s = session({
        env: { GITHUB_TOKEN: "dup", GH_TOKEN: "dup" },
        execFile: ghNotLoggedIn(),
        fetch,
      });
      const error = await s.ensure().catch((e) => e);
      expect(fetch).toHaveBeenCalledOnce();
      expect(error.message).toContain("GH_TOKEN: same token as GITHUB_TOKEN");
    });

    it("accepts a token whose scopes GitHub does not report (fine-grained PAT)", async () => {
      const s = session({
        env: { GITHUB_TOKEN: "github_pat_x" },
        execFile: ghNotInstalled(),
        fetch: github({ github_pat_x: { login: "fine", scopes: null } }),
      });
      expect(await s.status()).toMatchObject({ source: "GITHUB_TOKEN", scopes: null });
    });
  });

  describe("scopes", () => {
    it("rejects a gh token without `project` and tells the user to run gh auth refresh", async () => {
      const s = session({
        execFile: ghPrints("gho_noscope"),
        fetch: github({ gho_noscope: { login: "octocat", scopes: "gist, read:org, repo" } }),
      });
      const error = await s.ensure().catch((e) => e);
      expect(error).toBeInstanceOf(AuthenticationError);
      expect(error.message).toContain("lacks the `project` scope");
      expect(error.message).toContain("scopes: gist, read:org, repo");
      expect(error.message).toContain("gh auth refresh -s project,read:org");
      expect(error.message).not.toMatch(/restart/i);
    });

    it("picks up the scope on the next call once the user has run gh auth refresh", async () => {
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(viewerResponse("octocat", "repo"))
        .mockResolvedValue(viewerResponse("octocat", GOOD_SCOPES));
      const s = session({ execFile: ghPrints("gho_tok"), fetch });
      await expect(s.ensure()).rejects.toThrow(/gh auth refresh/);
      await expect(s.ensure()).resolves.toBeUndefined();
    });

    it("accepts read:project alone but warns that writes will fail", async () => {
      const s = session({
        execFile: ghPrints("gho_ro"),
        fetch: github({ gho_ro: { login: "octocat", scopes: "read:project, repo" } }),
      });
      const status = await s.status();
      expect(status.scopes).toEqual(["read:project", "repo"]);
      expect(status.warnings.join(" ")).toContain("read:project");
    });
  });

  describe("network errors", () => {
    it("reports a network error as a network error, never as invalid credentials", async () => {
      const fetch = vi.fn().mockRejectedValue(
        Object.assign(new TypeError("fetch failed"), {
          cause: Object.assign(new Error("getaddrinfo ENOTFOUND api.github.com"), {
            code: "ENOTFOUND",
          }),
        }),
      );
      const fake = fakeDeviceAuth();
      const execFile = ghPrints("gho_from_gh");
      const s = session({
        env: { GITHUB_CLIENT_ID: "cid" },
        execFile,
        fetch,
        createDeviceAuth: fake.createAuth,
      });

      const error = await s.ensure().catch((e) => e);
      expect(error).toBeInstanceOf(AuthNetworkError);
      expect(error.message).toMatch(/^Network error: could not reach github\.com/);
      expect(error.message).toContain("ENOTFOUND");
      expect(error.message).toContain("was not rejected");
      expect(error.message).not.toMatch(/invalid|expired|gh auth login|restart/i);
      // an outage must not push the user into a device flow
      expect(fake.createAuth).not.toHaveBeenCalled();
    });

    it("does not cache the network failure: the next call succeeds", async () => {
      const fetch = vi
        .fn()
        .mockRejectedValueOnce(new TypeError("fetch failed"))
        .mockResolvedValue(viewerResponse("octocat", GOOD_SCOPES));
      const s = session({ execFile: ghPrints("gho_from_gh"), fetch });
      await expect(s.ensure()).rejects.toThrow(AuthNetworkError);
      await expect(s.ensure()).resolves.toBeUndefined();
    });
  });

  describe("no working source", () => {
    it("returns one message listing every source, why it failed, and the fix (gh not installed)", async () => {
      const s = session({ execFile: ghNotInstalled(), fetch: github({}) });
      const error = await s.ensure().catch((e) => e);
      expect(error).toBeInstanceOf(AuthenticationError);
      expect(error.message.split("\n").slice(0, 6)).toEqual([
        "GitHub authentication failed for github.com. Sources tried, in order:",
        "1. GITHUB_PROJECTS_MCP_TOKEN: not set",
        "2. GITHUB_TOKEN: not set",
        "3. GH_TOKEN: not set",
        "4. gh CLI (`gh auth token`): GitHub CLI not installed (gh not found on PATH, /opt/homebrew/bin/gh or /usr/local/bin/gh)",
        "5. Device flow (GITHUB_CLIENT_ID): disabled (GITHUB_CLIENT_ID not set)",
      ]);
      expect(error.message).toContain("https://cli.github.com");
      expect(error.message).toContain("gh auth login -s project,read:org");
      expect(error.message).not.toMatch(/restart/i);
    });

    it("says to run gh auth login when gh is installed but not logged in", async () => {
      const s = session({ execFile: ghNotLoggedIn(), fetch: github({}) });
      const error = await s.ensure().catch((e) => e);
      expect(error.message).toContain(
        "4. gh CLI (`gh auth token`): not logged in to github.com (no oauth token found for github.com)",
      );
      expect(error.message).toContain(
        "Fix: run `gh auth login -s project,read:org` in a terminal, then call the tool again.",
      );
    });

    it("explains a rejected env token alongside the gh failure", async () => {
      const s = session({
        env: { GITHUB_TOKEN: "tok_revoked" },
        execFile: ghNotLoggedIn(),
        fetch: github({}),
      });
      const error = await s.ensure().catch((e) => e);
      expect(error.message).toContain("2. GITHUB_TOKEN: token rejected by GitHub (401");
      expect(error.message).not.toContain("tok_revoked");
    });

    it("never caches the failure: after `gh auth login` the next call works", async () => {
      const execFile = vi
        .fn<ExecFileFn>()
        .mockRejectedValueOnce(Object.assign(new Error("failed"), { code: 1, stderr: "not logged in" }))
        .mockResolvedValue({ stdout: "gho_fresh\n", stderr: "" });
      const s = session({
        execFile,
        fetch: github({ gho_fresh: { login: "octocat", scopes: GOOD_SCOPES } }),
      });
      await expect(s.ensure()).rejects.toThrow(/gh auth login/);
      expect(await s.getToken()).toBe("gho_fresh");
    });
  });

  describe("device flow (opt-in via GITHUB_CLIENT_ID)", () => {
    const env = { GITHUB_CLIENT_ID: "cid" };

    it("is not started without GITHUB_CLIENT_ID, even with a stored credential", async () => {
      saveCredentials(
        { token: "gho_stored", clientId: "cid", host: "github.com", createdAt: "" },
        configDir,
      );
      const fake = fakeDeviceAuth();
      const fetch = github({ gho_stored: { login: "octocat", scopes: GOOD_SCOPES } });
      const s = session({ execFile: ghNotInstalled(), fetch, createDeviceAuth: fake.createAuth });
      await expect(s.ensure()).rejects.toThrow(/disabled \(GITHUB_CLIENT_ID not set\)/);
      expect(fake.createAuth).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    });

    it("returns promptly with the code, URL and expiry while authorization is pending", async () => {
      const fake = fakeDeviceAuth();
      const now = Date.parse("2026-12-17T10:00:00Z");
      const s = session({
        env,
        execFile: ghNotInstalled(),
        fetch: github({}),
        createDeviceAuth: fake.createAuth,
        now: () => now,
      });

      for (let call = 0; call < 2; call++) {
        const started = Date.now();
        const error = await s.ensure().catch((e) => e);
        expect(Date.now() - started).toBeLessThan(1000);
        expect(error).toBeInstanceOf(DeviceFlowPendingError);
        expect(error.message).toContain("still pending");
        expect(error.message).toContain("Enter code: CODE-0001");
        expect(error.message).toContain("Open: https://github.com/login/device");
        expect(error.message).toContain("expires at 2026-12-17T10:15:00.000Z");
        expect(error.userCode).toBe("CODE-0001");
      }
      // the second call reused the code instead of blocking on, or restarting, the poll
      expect(fake.createAuth).toHaveBeenCalledOnce();
    });

    it("does not cache an expired code: the next call issues a new one", async () => {
      const fake = fakeDeviceAuth();
      const s = session({
        env,
        execFile: ghNotInstalled(),
        fetch: github({}),
        createDeviceAuth: fake.createAuth,
      });

      const first = await s.ensure().catch((e) => e);
      expect(first.userCode).toBe("CODE-0001");

      fake.flows[0].fail(new Error("expired_token"));
      await tick();

      const second = await s.ensure().catch((e) => e);
      expect(second).toBeInstanceOf(DeviceFlowPendingError);
      expect(second.userCode).toBe("CODE-0002");
      expect(second.message).toContain("previous code expired");
    });

    it("authenticates on the call after the user authorizes, storing plain JSON 0600", async () => {
      const fake = fakeDeviceAuth();
      const s = session({
        env,
        execFile: ghNotInstalled(),
        fetch: github({ gho_device: { login: "octocat", scopes: "project, repo" } }),
        createDeviceAuth: fake.createAuth,
      });

      await expect(s.ensure()).rejects.toThrow(DeviceFlowPendingError);
      fake.flows[0].authorize("gho_device");
      await tick();

      expect(await s.status()).toMatchObject({ source: "device-flow", login: "octocat" });
      expect(loadCredentials(configDir)).toMatchObject({
        token: "gho_device",
        clientId: "cid",
        host: "github.com",
      });
      if (process.platform !== "win32") {
        const file = path.join(configDir, "credentials.json");
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
        expect(fs.statSync(configDir).mode & 0o777).toBe(0o700);
      }
    });

    it("reuses a stored device-flow credential without a new flow", async () => {
      saveCredentials(
        { token: "gho_stored", clientId: "cid", host: "github.com", createdAt: "" },
        configDir,
      );
      const fake = fakeDeviceAuth();
      const s = session({
        env,
        execFile: ghNotInstalled(),
        fetch: github({ gho_stored: { login: "octocat", scopes: GOOD_SCOPES } }),
        createDeviceAuth: fake.createAuth,
      });
      expect(await s.status()).toMatchObject({ source: "device-flow" });
      expect(fake.createAuth).not.toHaveBeenCalled();
    });

    it("keeps the stored credential on disk when GitHub is unreachable", async () => {
      saveCredentials(
        { token: "gho_stored", clientId: "cid", host: "github.com", createdAt: "" },
        configDir,
      );
      const s = session({
        env,
        execFile: ghNotInstalled(),
        fetch: vi.fn().mockRejectedValue(new TypeError("fetch failed")),
      });
      await expect(s.ensure()).rejects.toThrow(AuthNetworkError);
      expect(loadCredentials(configDir)?.token).toBe("gho_stored");
    });

    it("reports a device flow that cannot start in the combined message, uncached", async () => {
      const fake = fakeDeviceAuth();
      fake.failNextStart(new Error("Not Found"));
      const s = session({
        env,
        execFile: ghNotLoggedIn(),
        fetch: github({}),
        createDeviceAuth: fake.createAuth,
      });
      const error = await s.ensure().catch((e) => e);
      expect(error.message).toContain("5. Device flow (GITHUB_CLIENT_ID): could not start (Not Found)");
      expect(error.message).toContain("gh auth login");

      fake.clearStartFailure();
      await expect(s.ensure()).rejects.toThrow(DeviceFlowPendingError);
    });
  });

  describe("status()", () => {
    it("never includes the token, in any field or in the logs", async () => {
      const secret = "gho_SUPER_SECRET_VALUE";
      const s = session({
        env: { GITHUB_TOKEN: secret },
        execFile: ghNotInstalled(),
        fetch: github({ [secret]: { login: "octocat", scopes: GOOD_SCOPES } }),
      });
      const status = await s.status();
      expect(status).toEqual({
        authenticated: true,
        source: "GITHUB_TOKEN",
        login: "octocat",
        scopes: ["gist", "project", "read:org", "repo"],
        host: "github.com",
        warnings: [],
      });
      expect(JSON.stringify(status)).not.toContain(secret);
      expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
    });

    it("re-checks the credential on every call", async () => {
      const execFile = ghPrints("gho_from_gh");
      const s = session({
        execFile,
        fetch: github({ gho_from_gh: { login: "octocat", scopes: GOOD_SCOPES } }),
      });
      await s.status();
      await s.status();
      expect(execFile).toHaveBeenCalledTimes(2);
    });

    it("keeps tokens out of failure messages", async () => {
      const s = session({
        env: { GITHUB_TOKEN: "tok_SECRET_1" },
        execFile: ghPrints("gho_SECRET_2"),
        fetch: github({}),
      });
      const error = await s.status().catch((e) => e);
      expect(error).toBeInstanceOf(AuthenticationError);
      expect(error.message).not.toContain("tok_SECRET_1");
      expect(error.message).not.toContain("gho_SECRET_2");
    });
  });
});
