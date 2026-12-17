import { describe, it, expect, vi } from "vitest";
import { readGhToken, type ExecFileFn } from "./gh-cli.js";

function enoent(): Error {
  return Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" });
}

describe("readGhToken", () => {
  it("runs `gh auth token` without a shell and returns the trimmed token", async () => {
    const execFile = vi.fn<ExecFileFn>().mockResolvedValue({ stdout: "gho_abc\n", stderr: "" });
    const result = await readGhToken({ env: { PATH: "/usr/bin" }, execFile });
    expect(result).toEqual({ ok: true, token: "gho_abc" });
    expect(execFile).toHaveBeenCalledOnce();
    const [file, args, options] = execFile.mock.calls[0];
    expect(file).toBe("gh");
    expect(args).toEqual(["auth", "token"]);
    expect(options.timeout).toBe(5000);
  });

  it("passes --hostname when GH_HOST is set", async () => {
    const execFile = vi.fn<ExecFileFn>().mockResolvedValue({ stdout: "t", stderr: "" });
    await readGhToken({ env: { GH_HOST: "ghe.example.com" }, execFile });
    expect(execFile.mock.calls[0][1]).toEqual(["auth", "token", "--hostname", "ghe.example.com"]);
  });

  it("strips token env vars from the child so gh reports its own stored login", async () => {
    const execFile = vi.fn<ExecFileFn>().mockResolvedValue({ stdout: "t", stderr: "" });
    await readGhToken({
      env: { GH_TOKEN: "a", GITHUB_TOKEN: "b", GH_ENTERPRISE_TOKEN: "c", HOME: "/h" },
      execFile,
    });
    expect(execFile.mock.calls[0][2].env).toEqual({ HOME: "/h" });
  });

  it("falls back to /opt/homebrew/bin/gh then /usr/local/bin/gh when PATH has no gh", async () => {
    const execFile = vi
      .fn<ExecFileFn>()
      .mockRejectedValueOnce(enoent())
      .mockRejectedValueOnce(enoent())
      .mockResolvedValueOnce({ stdout: "gho_local\n", stderr: "" });
    const result = await readGhToken({ env: {}, execFile });
    expect(result).toEqual({ ok: true, token: "gho_local" });
    expect(execFile.mock.calls.map((c) => c[0])).toEqual([
      "gh",
      "/opt/homebrew/bin/gh",
      "/usr/local/bin/gh",
    ]);
  });

  it("reports not-installed when gh is nowhere", async () => {
    const execFile = vi.fn<ExecFileFn>().mockRejectedValue(enoent());
    const result = await readGhToken({ env: {}, execFile });
    expect(result).toMatchObject({ ok: false, reason: "not-installed" });
    expect(execFile).toHaveBeenCalledTimes(3);
  });

  it("reports not-logged-in on a non-zero exit, with gh's first stderr line", async () => {
    const execFile = vi.fn<ExecFileFn>().mockRejectedValue(
      Object.assign(new Error("Command failed"), {
        code: 1,
        stderr: "no oauth token found for github.com\n",
      }),
    );
    const result = await readGhToken({ env: {}, execFile });
    expect(result).toEqual({
      ok: false,
      reason: "not-logged-in",
      detail: "no oauth token found for github.com",
    });
    expect(execFile).toHaveBeenCalledOnce();
  });

  it("reports not-logged-in when gh prints nothing", async () => {
    const execFile = vi.fn<ExecFileFn>().mockResolvedValue({ stdout: "\n", stderr: "" });
    expect(await readGhToken({ env: {}, execFile })).toMatchObject({
      ok: false,
      reason: "not-logged-in",
    });
  });

  it("reports a timeout when gh is killed", async () => {
    const execFile = vi.fn<ExecFileFn>().mockRejectedValue(
      Object.assign(new Error("killed"), { killed: true, signal: "SIGTERM" }),
    );
    expect(await readGhToken({ env: {}, execFile })).toMatchObject({
      ok: false,
      reason: "timeout",
    });
  });
});
