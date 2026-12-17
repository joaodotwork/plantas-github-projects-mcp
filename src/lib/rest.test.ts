import { describe, it, expect, vi, afterEach } from "vitest";
import { createRest } from "./rest.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createRest", () => {
  it("reads the token and base URL on every call", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    const auth = { getToken: vi.fn(async () => "t1"), restBaseUrl: "https://api.github.com" };
    const rest = createRest(auth);

    await rest("GET", "/user");
    auth.getToken.mockResolvedValue("t2");
    auth.restBaseUrl = "https://ghe.example.com/api/v3";
    await rest("GET", "/user");

    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      "https://api.github.com/user",
      "https://ghe.example.com/api/v3/user",
    ]);
    expect(
      fetchMock.mock.calls.map((c) => (c[1]!.headers as Record<string, string>).Authorization)
    ).toEqual(["Bearer t1", "Bearer t2"]);
  });

  it("sends no body when none is given and JSON when one is", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{"ok":true}'));
    vi.stubGlobal("fetch", fetchMock);
    const rest = createRest({ getToken: async () => "t", restBaseUrl: "https://h" });

    expect(await rest("GET", "/a")).toEqual({ ok: true });
    await rest("PATCH", "/a", { title: "x" });

    expect("body" in fetchMock.mock.calls[0][1]!).toBe(false);
    expect(fetchMock.mock.calls[1][1]).toMatchObject({
      method: "PATCH",
      body: '{"title":"x"}',
    });
  });

  it("throws with status and response body on a non-2xx answer", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("Not Found", { status: 404 })));
    const rest = createRest({ getToken: async () => "t", restBaseUrl: "https://h" });
    await expect(rest("GET", "/missing")).rejects.toThrow(
      "GitHub REST API error (404): Not Found"
    );
  });
});
