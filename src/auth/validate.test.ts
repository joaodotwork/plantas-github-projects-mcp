import { describe, it, expect, vi } from "vitest";
import { validateToken } from "./validate.js";
import { resolveHost } from "./host.js";

const host = resolveHost({});

function json(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}) {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
}

describe("validateToken", () => {
  it("returns login and scopes from X-OAuth-Scopes", async () => {
    const fetch = vi.fn().mockResolvedValue(
      json({ data: { viewer: { login: "octocat" } } }, {
        headers: { "x-oauth-scopes": "gist, project, read:org, repo" },
      }),
    );
    const result = await validateToken("tok", host, { fetch });
    expect(result).toEqual({
      ok: true,
      login: "octocat",
      scopes: ["gist", "project", "read:org", "repo"],
    });
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("https://api.github.com/graphql");
    expect(init.headers.authorization).toBe("bearer tok");
    expect(JSON.parse(init.body).query).toContain("viewer");
  });

  it("reports scopes as null when GitHub sends no scopes header (fine-grained / app token)", async () => {
    const fetch = vi.fn().mockResolvedValue(json({ data: { viewer: { login: "octocat" } } }));
    expect(await validateToken("tok", host, { fetch })).toEqual({
      ok: true,
      login: "octocat",
      scopes: null,
    });
  });

  it("classifies 401 as unauthorized", async () => {
    const fetch = vi.fn().mockResolvedValue(json({ message: "Bad credentials" }, { status: 401 }));
    expect(await validateToken("tok", host, { fetch })).toMatchObject({
      ok: false,
      kind: "unauthorized",
    });
  });

  it("classifies a thrown fetch as a network error, not as bad credentials", async () => {
    const fetch = vi.fn().mockRejectedValue(
      Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("getaddrinfo ENOTFOUND api.github.com"), { code: "ENOTFOUND" }),
      }),
    );
    const result = await validateToken("tok", host, { fetch });
    expect(result).toEqual({
      ok: false,
      kind: "network",
      detail: "getaddrinfo ENOTFOUND api.github.com",
    });
  });

  it("classifies a timeout as a network error", async () => {
    const fetch = vi.fn().mockRejectedValue(
      Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }),
    );
    expect(await validateToken("tok", host, { fetch })).toEqual({
      ok: false,
      kind: "network",
      detail: "request timed out",
    });
  });

  it("classifies 5xx as a network-side failure", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response("bad gateway", { status: 502 }));
    expect(await validateToken("tok", host, { fetch })).toMatchObject({
      ok: false,
      kind: "network",
    });
  });

  it("classifies 403 as rejected with GitHub's message", async () => {
    const fetch = vi.fn().mockResolvedValue(
      json({ message: "Resource protected by organization SAML enforcement" }, { status: 403 }),
    );
    expect(await validateToken("tok", host, { fetch })).toEqual({
      ok: false,
      kind: "rejected",
      detail: "HTTP 403: Resource protected by organization SAML enforcement",
    });
  });

  it("uses the GitHub Enterprise endpoint for a custom GH_HOST", async () => {
    const fetch = vi.fn().mockResolvedValue(json({ data: { viewer: { login: "o" } } }));
    await validateToken("tok", resolveHost({ GH_HOST: "ghe.example.com" }), { fetch });
    expect(fetch.mock.calls[0][0]).toBe("https://ghe.example.com/api/graphql");
  });
});
