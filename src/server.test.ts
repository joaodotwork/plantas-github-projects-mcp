import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import { fileURLToPath } from "url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AuthenticationError } from "./auth/index.js";
import type { GraphQLFn } from "./lib/graphql.js";
import { createServer, type ServerSession } from "./server.js";

const SNAPSHOT = fileURLToPath(
  new URL("./tools/__fixtures__/tools-list.snapshot.json", import.meta.url)
);

const STATUS = {
  authenticated: true as const,
  source: "gh",
  login: "octocat",
  scopes: ["project", "repo"],
  host: "github.com",
  warnings: [],
};

function fakeSession() {
  const graphql = vi.fn();
  const session = {
    graphql: graphql as unknown as GraphQLFn,
    ensure: vi.fn(async () => {}),
    status: vi.fn(async () => STATUS),
    invalidate: vi.fn(),
    getToken: vi.fn(async () => "test-token"),
    restBaseUrl: "https://api.example.test",
  };
  return { session: session satisfies ServerSession, graphql };
}

/** A real MCP client talking to the real server handlers over an in-memory transport. */
async function connect(session: ServerSession) {
  const server = createServer({ session });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

function text(result: any): string {
  return result.content[0].text;
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("tools/list", () => {
  it("serves the same 20 tools as before the registry refactor", async () => {
    const { session } = fakeSession();
    const client = await connect(session);

    const listed = await client.listTools();
    const snapshot = JSON.parse(fs.readFileSync(SNAPSHOT, "utf8"));

    expect(listed.tools.slice(0, 20)).toEqual(snapshot.tools);
    expect(listed.tools.slice(0, 20).map((t) => t.name)).toEqual(
      snapshot.tools.map((t: { name: string }) => t.name)
    );
    // Listing never authenticates.
    expect(session.ensure).not.toHaveBeenCalled();
  });
});

describe("tools/call dispatch", () => {
  it("runs a tool through the registry and returns its JSON result", async () => {
    const { session, graphql } = fakeSession();
    const repository = {
      id: "R_1",
      name: "cli",
      labels: { nodes: [{ id: "L_1", name: "bug" }] },
      milestones: { nodes: [] },
    };
    graphql.mockResolvedValueOnce({ repository });
    const client = await connect(session);

    const result = await client.callTool({
      name: "get_repository_info",
      arguments: { owner: "cli", repo: "cli" },
    });

    expect(result.isError).toBeUndefined();
    expect(text(result)).toBe(JSON.stringify(repository, null, 2));
    expect(session.ensure).toHaveBeenCalledTimes(1);
    expect(graphql).toHaveBeenCalledTimes(1);
    expect(graphql.mock.calls[0][0]).toContain("repository(owner: $owner, name: $repo)");
    expect(graphql.mock.calls[0][1]).toEqual({ owner: "cli", repo: "cli" });
  });

  it("chains the shared lookups for create_issue", async () => {
    const { session, graphql } = fakeSession();
    graphql
      .mockResolvedValueOnce({ repository: { id: "R_1" } })
      .mockResolvedValueOnce({ repository: { milestone: { id: "MI_3", title: "v1" } } })
      .mockResolvedValueOnce({ user: { id: "U_1" } })
      .mockResolvedValueOnce({
        createIssue: { issue: { id: "I_1", number: 7, title: "T", url: "https://x/7" } },
      });
    const client = await connect(session);

    const result = await client.callTool({
      name: "create_issue",
      arguments: {
        owner: "o",
        repo: "r",
        title: "T",
        body: "B",
        milestoneNumber: 3,
        assignees: ["octocat"],
      },
    });

    expect(JSON.parse(text(result))).toEqual({
      id: "I_1",
      number: 7,
      title: "T",
      url: "https://x/7",
    });
    expect(graphql).toHaveBeenCalledTimes(4);
    expect(graphql.mock.calls[3][0]).toContain("createIssue(input:");
    expect(graphql.mock.calls[3][1]).toEqual({
      repoId: "R_1",
      title: "T",
      body: "B",
      milestoneId: "MI_3",
      labelIds: [],
      assigneeIds: ["U_1"],
    });
  });

  it("answers an unknown tool with an isError result", async () => {
    const { session, graphql } = fakeSession();
    const client = await connect(session);

    const result = await client.callTool({ name: "no_such_tool", arguments: {} });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: "text", text: "Error: Unknown tool: no_such_tool" },
    ]);
    expect(graphql).not.toHaveBeenCalled();
  });

  it("returns the authentication error message verbatim, as isError, without running the tool", async () => {
    const { session, graphql } = fakeSession();
    const message =
      "No working GitHub credential.\nTried: GITHUB_TOKEN (not set), gh (not logged in).\nFix: run `gh auth login`.";
    session.ensure.mockRejectedValue(new AuthenticationError(message));
    const client = await connect(session);

    const result = await client.callTool({
      name: "get_repository_info",
      arguments: { owner: "cli", repo: "cli" },
    });

    expect(result.isError).toBe(true);
    // The full message, with no "Error: " prefix.
    expect(result.content).toEqual([{ type: "text", text: message }]);
    expect(graphql).not.toHaveBeenCalled();
  });

  it("does not turn a non-auth failure of ensure() into a tool result", async () => {
    const { session } = fakeSession();
    session.ensure.mockRejectedValue(new Error("boom"));
    const client = await connect(session);

    await expect(
      client.callTool({ name: "get_repository_info", arguments: { owner: "a", repo: "b" } })
    ).rejects.toThrow(/boom/);
  });

  it("wraps a handler error as 'Error: <message>' with isError", async () => {
    const { session, graphql } = fakeSession();
    graphql.mockRejectedValueOnce(new Error("Could not resolve to a Repository"));
    const client = await connect(session);

    const result = await client.callTool({
      name: "get_repository_info",
      arguments: { owner: "a", repo: "b" },
    });

    expect(result.isError).toBe(true);
    expect(text(result)).toBe("Error: Could not resolve to a Repository");
    expect(session.invalidate).not.toHaveBeenCalled();
  });

  it("invalidates the session when a handler fails with a 401", async () => {
    const { session, graphql } = fakeSession();
    graphql.mockRejectedValueOnce(Object.assign(new Error("Bad credentials"), { status: 401 }));
    const client = await connect(session);

    const result = await client.callTool({
      name: "get_repository_info",
      arguments: { owner: "a", repo: "b" },
    });

    expect(result.isError).toBe(true);
    expect(text(result)).toBe("Error: Bad credentials");
    expect(session.invalidate).toHaveBeenCalledTimes(1);
  });

  it("returns an AuthenticationError raised mid-call verbatim", async () => {
    const { session, graphql } = fakeSession();
    graphql.mockRejectedValueOnce(new AuthenticationError("GitHub rejected the credential (401) again", 401));
    const client = await connect(session);

    const result = await client.callTool({
      name: "get_repository_info",
      arguments: { owner: "a", repo: "b" },
    });

    expect(result.isError).toBe(true);
    expect(text(result)).toBe("GitHub rejected the credential (401) again");
    expect(session.invalidate).not.toHaveBeenCalled();
  });
});

describe("auth_status", () => {
  it("reports the session status without calling ensure()", async () => {
    const { session } = fakeSession();
    const client = await connect(session);

    const result = await client.callTool({ name: "auth_status", arguments: {} });

    expect(result.isError).toBeUndefined();
    expect(text(result)).toBe(JSON.stringify(STATUS, null, 2));
    expect(session.status).toHaveBeenCalledTimes(1);
    expect(session.ensure).not.toHaveBeenCalled();
  });

  it("returns the authentication error as isError when no credential works", async () => {
    const { session } = fakeSession();
    session.status.mockRejectedValue(new AuthenticationError("No working GitHub credential."));
    const client = await connect(session);

    const result = await client.callTool({ name: "auth_status", arguments: {} });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: "No working GitHub credential." }]);
  });
});

describe("create_milestone (REST through ctx.rest)", () => {
  it("posts to the session's REST base URL with the session token", async () => {
    const { session, graphql } = fakeSession();
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify({ number: 4, title: "v2", node_id: "MI_4", extra: 1 }), {
          status: 201,
        })
    );
    vi.stubGlobal("fetch", fetchMock);
    const client = await connect(session);

    const result = await client.callTool({
      name: "create_milestone",
      arguments: { owner: "my org", repo: "r", title: "v2", dueOn: "2027-01-01T00:00:00Z" },
    });

    expect(JSON.parse(text(result))).toEqual({ number: 4, title: "v2", id: "MI_4" });
    expect(graphql).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.example.test/repos/my%20org/r/milestones");
    expect(init).toEqual({
      method: "POST",
      headers: {
        Authorization: "Bearer test-token",
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: JSON.stringify({ title: "v2", due_on: "2027-01-01T00:00:00Z" }),
    });
  });

  it("reports a REST failure with status and body", async () => {
    const { session } = fakeSession();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response('{"message":"Validation Failed"}', { status: 422 }))
    );
    const client = await connect(session);

    const result = await client.callTool({
      name: "create_milestone",
      arguments: { owner: "o", repo: "r", title: "dup" },
    });

    expect(result.isError).toBe(true);
    expect(text(result)).toBe(
      'Error: GitHub REST API error (422): {"message":"Validation Failed"}'
    );
  });
});
