import { describe, it, expect, vi } from "vitest";
import type { GraphQLFn } from "./graphql.js";
import {
  getOwnerId,
  getRepositoryId,
  getUserId,
  parseIssueRef,
  resolveIssueOrPullRequest,
  resolveOwner,
  resolveProjectId,
  resolveProjectItem,
  resolveProjectItemId,
} from "./resolve.js";

function mockGql(...responses: unknown[]) {
  const fn = vi.fn();
  for (const r of responses) {
    if (r instanceof Error) fn.mockRejectedValueOnce(r);
    else fn.mockResolvedValueOnce(r);
  }
  return { gql: fn as unknown as GraphQLFn, fn };
}

describe("getOwnerId / getRepositoryId / getUserId", () => {
  it("getOwnerId resolves through repositoryOwner so users and organizations both work", async () => {
    const { gql, fn } = mockGql({ repositoryOwner: { id: "O_1" } });
    expect(await getOwnerId(gql, "netliferesearch")).toBe("O_1");
    expect(fn.mock.calls[0][0]).toContain("repositoryOwner(login: $login)");
    expect(fn.mock.calls[0][1]).toEqual({ login: "netliferesearch" });
  });

  it("getRepositoryId returns the repository node ID", async () => {
    const { gql, fn } = mockGql({ repository: { id: "R_1" } });
    expect(await getRepositoryId(gql, "o", "r")).toBe("R_1");
    expect(fn.mock.calls[0][1]).toEqual({ owner: "o", repo: "r" });
  });

  it("getUserId returns the user node ID", async () => {
    const { gql, fn } = mockGql({ user: { id: "U_1" } });
    expect(await getUserId(gql, "octocat")).toBe("U_1");
    expect(fn.mock.calls[0][0]).toContain("user(login: $login)");
    expect(fn.mock.calls[0][1]).toEqual({ login: "octocat" });
  });
});

describe("resolveOwner", () => {
  it("resolves an organization", async () => {
    const { gql, fn } = mockGql({
      repositoryOwner: { __typename: "Organization", id: "O_1", login: "NetlifeResearch" },
    });
    expect(await resolveOwner(gql, "netliferesearch")).toEqual({
      id: "O_1",
      login: "NetlifeResearch",
      type: "Organization",
    });
    expect(fn.mock.calls[0][1]).toEqual({ login: "netliferesearch" });
  });

  it("resolves a user", async () => {
    const { gql } = mockGql({
      repositoryOwner: { __typename: "User", id: "U_1", login: "octocat" },
    });
    expect((await resolveOwner(gql, "octocat")).type).toBe("User");
  });

  it("throws a clear error for an unknown login", async () => {
    const { gql } = mockGql({ repositoryOwner: null });
    await expect(resolveOwner(gql, "ghost")).rejects.toThrow(
      'No user or organization with the login "ghost"'
    );
  });
});

describe("resolveProjectId", () => {
  it("returns the project ID from either owner branch", async () => {
    const { gql, fn } = mockGql({ repositoryOwner: { projectV2: { id: "PVT_1" } } });
    expect(await resolveProjectId(gql, "octocat", 7)).toBe("PVT_1");
    expect(fn.mock.calls[0][0]).toContain("... on Organization");
    expect(fn.mock.calls[0][0]).toContain("... on User");
    expect(fn.mock.calls[0][1]).toEqual({ owner: "octocat", number: 7 });
  });

  it("reports a missing owner clearly", async () => {
    const { gql } = mockGql({ repositoryOwner: null });
    await expect(resolveProjectId(gql, "ghost", 1)).rejects.toThrow(
      'Project #1 not found for owner "ghost"'
    );
  });

  it("reports a missing project clearly (null project or NOT_FOUND error)", async () => {
    const nullProject = mockGql({ repositoryOwner: { projectV2: null } });
    await expect(resolveProjectId(nullProject.gql, "octocat", 99)).rejects.toThrow(
      'Project #99 not found for owner "octocat"'
    );

    const notFound = mockGql(
      Object.assign(new Error("Could not resolve to a ProjectV2 with the number 99."), {
        errors: [{ type: "NOT_FOUND" }],
      })
    );
    await expect(resolveProjectId(notFound.gql, "octocat", 99)).rejects.toThrow(
      'Project #99 not found for owner "octocat"'
    );
  });

  it("lets other API errors through untouched", async () => {
    const { gql } = mockGql(Object.assign(new Error("Bad credentials"), { status: 401 }));
    await expect(resolveProjectId(gql, "octocat", 1)).rejects.toThrow("Bad credentials");
  });
});

describe("parseIssueRef", () => {
  it.each([
    ["cli/cli#123", { owner: "cli", repo: "cli", number: 123 }],
    ["  my-org/my.repo_x#7 ", { owner: "my-org", repo: "my.repo_x", number: 7 }],
    ["https://github.com/cli/cli/issues/123", { owner: "cli", repo: "cli", number: 123 }],
    ["https://github.com/cli/cli/pull/45", { owner: "cli", repo: "cli", number: 45 }],
    ["https://github.com/cli/cli/pull/45/files", { owner: "cli", repo: "cli", number: 45 }],
    [
      "https://github.com/cli/cli/issues/123?foo=1#issuecomment-9",
      { owner: "cli", repo: "cli", number: 123 },
    ],
    ["http://ghe.example.com/team/app/issues/9", { owner: "team", repo: "app", number: 9 }],
  ])("parses %s", (input, expected) => {
    expect(parseIssueRef(input)).toEqual(expected);
  });

  it.each([
    "cli/cli",
    "#123",
    "cli#123",
    "cli/cli#abc",
    "https://github.com/cli/cli",
    "https://github.com/cli/cli/discussions/5",
    "https://github.com/orgs/cli/projects/3",
    "",
  ])("rejects %j", (input) => {
    expect(() => parseIssueRef(input)).toThrow(/Cannot parse/);
  });
});

describe("resolveIssueOrPullRequest", () => {
  it("resolves an issue from owner/repo#number", async () => {
    const { gql, fn } = mockGql({
      repository: {
        issueOrPullRequest: {
          __typename: "Issue",
          id: "I_1",
          number: 12,
          title: "Bug",
          url: "https://github.com/o/r/issues/12",
        },
      },
    });
    expect(await resolveIssueOrPullRequest(gql, "o/r#12")).toEqual({
      owner: "o",
      repo: "r",
      number: 12,
      id: "I_1",
      type: "Issue",
      title: "Bug",
      url: "https://github.com/o/r/issues/12",
    });
    expect(fn.mock.calls[0][0]).toContain("issueOrPullRequest(number: $number)");
    expect(fn.mock.calls[0][1]).toEqual({ owner: "o", repo: "r", number: 12 });
  });

  it("resolves a pull request from a URL or a parsed ref", async () => {
    const pr = {
      __typename: "PullRequest",
      id: "PR_1",
      number: 5,
      title: "Fix",
      url: "https://github.com/o/r/pull/5",
    };
    const a = mockGql({ repository: { issueOrPullRequest: pr } });
    expect((await resolveIssueOrPullRequest(a.gql, "https://github.com/o/r/pull/5")).type).toBe(
      "PullRequest"
    );
    const b = mockGql({ repository: { issueOrPullRequest: pr } });
    expect(
      (await resolveIssueOrPullRequest(b.gql, { owner: "o", repo: "r", number: 5 })).id
    ).toBe("PR_1");
  });

  it("throws when the number does not exist", async () => {
    const { gql } = mockGql({ repository: { issueOrPullRequest: null } });
    await expect(resolveIssueOrPullRequest(gql, "o/r#404")).rejects.toThrow(
      "No issue or pull request #404 in o/r"
    );
  });

  it("rejects an unparseable reference before calling the API", async () => {
    const { gql, fn } = mockGql();
    await expect(resolveIssueOrPullRequest(gql, "nonsense")).rejects.toThrow(/Cannot parse/);
    expect(fn).not.toHaveBeenCalled();
  });
});

describe("resolveProjectItem / resolveProjectItemId", () => {
  const item = (id: string, projectId: string, number: number, login: string) => ({
    id,
    project: { id: projectId, number, owner: { login } },
  });
  const page = (typename: string, nodes: unknown[], next: string | null = null) => ({
    repository: {
      issueOrPullRequest: {
        __typename: typename,
        id: typename === "Issue" ? "I_1" : "PR_1",
        projectItems: { nodes, pageInfo: { hasNextPage: next !== null, endCursor: next } },
      },
    },
  });

  it("finds the item by project node ID", async () => {
    const { gql, fn } = mockGql(
      page("Issue", [item("PVTI_a", "PVT_1", 1, "octocat"), item("PVTI_b", "PVT_2", 3, "acme")])
    );
    expect(await resolveProjectItem(gql, { projectId: "PVT_2" }, "o/r#12")).toEqual({
      itemId: "PVTI_b",
      projectId: "PVT_2",
      projectNumber: 3,
      contentId: "I_1",
      contentType: "Issue",
    });
    expect(fn.mock.calls[0][1]).toEqual({
      owner: "o",
      repo: "r",
      number: 12,
      first: 100,
      after: null,
    });
  });

  it("finds a pull request's item by project number", async () => {
    const { gql } = mockGql(page("PullRequest", [item("PVTI_pr", "PVT_9", 9, "acme")]));
    expect(
      await resolveProjectItemId(gql, { projectNumber: 9 }, "https://github.com/o/r/pull/5")
    ).toBe("PVTI_pr");
  });

  it("uses the owner to tell apart projects that share a number", async () => {
    const nodes = [item("PVTI_user", "PVT_u", 1, "octocat"), item("PVTI_org", "PVT_o", 1, "Acme")];
    const a = mockGql(page("Issue", nodes));
    expect(await resolveProjectItemId(a.gql, { projectNumber: 1, owner: "acme" }, "o/r#1")).toBe(
      "PVTI_org"
    );
    const b = mockGql(page("Issue", nodes));
    expect(await resolveProjectItemId(b.gql, { projectNumber: 1 }, "o/r#1")).toBe("PVTI_user");
  });

  it("pages through project items", async () => {
    const { gql, fn } = mockGql(
      page("Issue", [item("PVTI_a", "PVT_1", 1, "x")], "cursor1"),
      page("Issue", [item("PVTI_b", "PVT_2", 2, "x")])
    );
    expect(await resolveProjectItemId(gql, { projectId: "PVT_2" }, "o/r#1")).toBe("PVTI_b");
    expect(fn).toHaveBeenCalledTimes(2);
    expect(fn.mock.calls[1][1]).toMatchObject({ after: "cursor1" });
  });

  it("throws when the issue is not on the project", async () => {
    const a = mockGql(page("Issue", [item("PVTI_a", "PVT_1", 1, "x")]));
    await expect(resolveProjectItemId(a.gql, { projectId: "PVT_2" }, "o/r#12")).rejects.toThrow(
      "Issue o/r#12 is not on project PVT_2"
    );
    const b = mockGql(page("PullRequest", []));
    await expect(
      resolveProjectItemId(b.gql, { projectNumber: 4, owner: "acme" }, "o/r#12")
    ).rejects.toThrow("Pull request o/r#12 is not on project #4 of acme");
  });

  it("throws when the issue or pull request does not exist", async () => {
    const { gql } = mockGql({ repository: { issueOrPullRequest: null } });
    await expect(resolveProjectItemId(gql, { projectId: "PVT_1" }, "o/r#404")).rejects.toThrow(
      "No issue or pull request #404 in o/r"
    );
  });
});

describe("NOT_FOUND from the API", () => {
  const notFound = Object.assign(new Error("Could not resolve to an issue or pull request with the number of 99999."), {
    errors: [{ type: "NOT_FOUND" }],
  });
  const gql = (async () => {
    throw notFound;
  }) as any;

  it("resolveIssueOrPullRequest names the repository", async () => {
    await expect(resolveIssueOrPullRequest(gql, "o/r#99999")).rejects.toThrow(
      "No issue or pull request #99999 in o/r"
    );
  });

  it("resolveProjectItem names the repository", async () => {
    await expect(resolveProjectItem(gql, { projectId: "PVT_x" }, "o/r#99999")).rejects.toThrow(
      "No issue or pull request #99999 in o/r"
    );
  });

  it("other errors pass through unchanged", async () => {
    const boom = (async () => {
      throw new Error("boom");
    }) as any;
    await expect(resolveIssueOrPullRequest(boom, "o/r#1")).rejects.toThrow("boom");
  });
});
