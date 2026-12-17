import { describe, it, expect, vi } from "vitest";
import { flattenItem, readTools } from "./read.js";
import type { ToolContext } from "./registry.js";

function setup() {
  const graphql = vi.fn();
  const ctx = {
    graphql,
    rest: vi.fn(),
    auth: { status: vi.fn() },
  } as unknown as ToolContext;
  return { graphql, ctx };
}

async function call(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<any> {
  const entry = readTools.find((tool) => tool.definition.name === name);
  if (!entry) throw new Error(`no tool ${name}`);
  const result = await entry.handler(args, ctx);
  return JSON.parse(result.content[0].text);
}

function variablesOf(graphql: ReturnType<typeof vi.fn>, index: number): Record<string, any> {
  return graphql.mock.calls[index][1];
}

function queryOf(graphql: ReturnType<typeof vi.fn>, index: number): string {
  return graphql.mock.calls[index][0];
}

/** What octokit throws for a NOT_FOUND answer. */
function notFoundError(message = "Could not resolve") {
  return Object.assign(new Error(message), { errors: [{ type: "NOT_FOUND", message }] });
}

const field = (name: string, dataType: string) => ({ id: `F_${name}`, name, dataType });

const PROJECT_FIELDS = [
  field("Title", "TITLE"),
  field("Status", "SINGLE_SELECT"),
  field("Estimate", "NUMBER"),
  field("Due", "DATE"),
  field("Notes", "TEXT"),
  field("Areas", "MULTI_SELECT"),
  {
    ...field("Sprint name", "ITERATION"),
    configuration: {
      iterations: [{ id: "it-2", title: "Sprint 2" }],
      completedIterations: [{ id: "it-1", title: "Sprint 1" }],
    },
  },
  field("Assignees", "ASSIGNEES"),
  field("Labels", "LABELS"),
  field("Milestone", "MILESTONE"),
  field("Repository", "REPOSITORY"),
  field("Linked pull requests", "LINKED_PULL_REQUESTS"),
  field("Reviewers", "REVIEWERS"),
  field("Epic", "PARENT_ISSUE"),
  field("Sub-issues progress", "SUB_ISSUES_PROGRESS"),
  field("Kind", "ISSUE_TYPE"),
  field("Severity", "SINGLE_SELECT"),
];

const HEADER = {
  node: {
    __typename: "ProjectV2",
    id: "PVT_1",
    number: 7,
    title: "Board",
    url: "https://github.com/users/octocat/projects/7",
    fields: { totalCount: PROJECT_FIELDS.length, nodes: PROJECT_FIELDS },
  },
};

const fv = (typename: string, fieldName: string, dataType: string, value: object) => ({
  __typename: typename,
  field: field(fieldName, dataType),
  ...value,
});

const ISSUE_ITEM = {
  id: "PVTI_issue",
  type: "ISSUE",
  isArchived: false,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-02T00:00:00Z",
  content: {
    __typename: "Issue",
    id: "I_1",
    number: 12,
    title: "Fix login",
    url: "https://github.com/octocat/app/issues/12",
    state: "OPEN",
    stateReason: null,
    repository: { nameWithOwner: "octocat/app" },
    issueType: { name: "Bug" },
    parent: {
      number: 3,
      title: "Auth epic",
      url: "https://github.com/octocat/app/issues/3",
      state: "OPEN",
      repository: { nameWithOwner: "octocat/app" },
    },
    subIssuesSummary: { total: 4, completed: 1, percentCompleted: 25 },
  },
  fieldValues: {
    totalCount: 13,
    pageInfo: { hasNextPage: false, endCursor: "fv" },
    nodes: [
      fv("ProjectV2ItemFieldTextValue", "Title", "TITLE", { text: "Fix login" }),
      fv("ProjectV2ItemFieldSingleSelectValue", "Status", "SINGLE_SELECT", { name: "In Progress" }),
      fv("ProjectV2ItemFieldNumberValue", "Estimate", "NUMBER", { number: 3.5 }),
      fv("ProjectV2ItemFieldDateValue", "Due", "DATE", { date: "2026-02-01" }),
      fv("ProjectV2ItemFieldTextValue", "Notes", "TEXT", { text: "needs design" }),
      fv("ProjectV2ItemFieldMultiSelectValue", "Areas", "MULTI_SELECT", {
        options: [{ name: "api" }, { name: "web" }],
      }),
      fv("ProjectV2ItemFieldIterationValue", "Sprint name", "ITERATION", {
        title: "Sprint 2",
        startDate: "2026-01-12",
        duration: 14,
        iterationId: "it-2",
      }),
      fv("ProjectV2ItemFieldUserValue", "Assignees", "ASSIGNEES", {
        users: { totalCount: 2, nodes: [{ login: "octocat" }, { login: "hubot" }] },
      }),
      fv("ProjectV2ItemFieldLabelValue", "Labels", "LABELS", {
        labels: { totalCount: 25, nodes: [{ name: "bug" }, { name: "auth" }] },
      }),
      fv("ProjectV2ItemFieldMilestoneValue", "Milestone", "MILESTONE", {
        milestone: { title: "v1" },
      }),
      fv("ProjectV2ItemFieldRepositoryValue", "Repository", "REPOSITORY", {
        repository: { nameWithOwner: "octocat/app" },
      }),
      fv("ProjectV2ItemFieldPullRequestValue", "Linked pull requests", "LINKED_PULL_REQUESTS", {
        pullRequests: {
          totalCount: 1,
          nodes: [
            {
              number: 14,
              title: "Fix it",
              url: "https://github.com/octocat/app/pull/14",
              state: "OPEN",
              isDraft: true,
              repository: { nameWithOwner: "octocat/app" },
            },
          ],
        },
      }),
      fv("ProjectV2ItemIssueFieldValue", "Severity", "SINGLE_SELECT", {
        issueFieldValue: { __typename: "IssueFieldSingleSelectValue", name: "High" },
      }),
      // A union member this server does not know yet: ignored, not a crash.
      { __typename: "ProjectV2ItemFieldFutureValue" },
    ],
  },
};

const PR_ITEM = {
  id: "PVTI_pr",
  type: "PULL_REQUEST",
  isArchived: true,
  createdAt: "2026-01-03T00:00:00Z",
  updatedAt: "2026-01-04T00:00:00Z",
  content: {
    __typename: "PullRequest",
    id: "PR_1",
    number: 14,
    title: "Fix it",
    url: "https://github.com/octocat/app/pull/14",
    state: "OPEN",
    isDraft: true,
    reviewDecision: "REVIEW_REQUIRED",
    repository: { nameWithOwner: "octocat/app" },
  },
  fieldValues: {
    totalCount: 2,
    pageInfo: { hasNextPage: false, endCursor: "fv" },
    nodes: [
      fv("ProjectV2ItemFieldTextValue", "Title", "TITLE", { text: "Fix it" }),
      fv("ProjectV2ItemFieldReviewerValue", "Reviewers", "REVIEWERS", {
        reviewers: {
          totalCount: 2,
          nodes: [
            { __typename: "User", login: "hubot" },
            { __typename: "Team", slug: "core" },
          ],
        },
      }),
    ],
  },
};

const DRAFT_ITEM = {
  id: "PVTI_draft",
  type: "DRAFT_ISSUE",
  isArchived: false,
  createdAt: "2026-01-05T00:00:00Z",
  updatedAt: "2026-01-06T00:00:00Z",
  content: { __typename: "DraftIssue", id: "DI_1", title: "An idea", body: "write it down" },
  fieldValues: {
    totalCount: 2,
    pageInfo: { hasNextPage: false, endCursor: "fv" },
    nodes: [
      fv("ProjectV2ItemFieldTextValue", "Title", "TITLE", { text: "An idea" }),
      fv("ProjectV2ItemFieldSingleSelectValue", "Status", "SINGLE_SELECT", { name: "Todo" }),
    ],
  },
};

const REDACTED_ITEM = {
  id: "PVTI_redacted",
  type: "REDACTED",
  isArchived: false,
  createdAt: "2026-01-07T00:00:00Z",
  updatedAt: "2026-01-08T00:00:00Z",
  content: null,
  fieldValues: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
};

function itemsPage(nodes: any[], pageInfo: { hasNextPage: boolean; endCursor: string | null }, totalCount = nodes.length) {
  return { node: { __typename: "ProjectV2", items: { totalCount, pageInfo, nodes } } };
}

function bareItem(index: number) {
  return {
    id: `PVTI_${index}`,
    type: "ISSUE",
    isArchived: false,
    content: { __typename: "Issue", id: `I_${index}`, number: index, title: `Issue ${index}` },
    fieldValues: { totalCount: 0, pageInfo: { hasNextPage: false }, nodes: [] },
  };
}

describe("flattenItem", () => {
  it("flattens every field value type of an issue, keyed by field name", () => {
    expect(flattenItem(ISSUE_ITEM, PROJECT_FIELDS)).toEqual({
      id: "PVTI_issue",
      type: "ISSUE",
      isArchived: false,
      contentId: "I_1",
      number: 12,
      title: "Fix login",
      url: "https://github.com/octocat/app/issues/12",
      state: "OPEN",
      repository: "octocat/app",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-02T00:00:00Z",
      fields: {
        Status: "In Progress",
        Estimate: 3.5,
        Due: "2026-02-01",
        Notes: "needs design",
        Areas: ["api", "web"],
        "Sprint name": {
          title: "Sprint 2",
          startDate: "2026-01-12",
          duration: 14,
          iterationId: "it-2",
        },
        Assignees: ["octocat", "hubot"],
        Labels: ["bug", "auth"],
        Milestone: "v1",
        Repository: "octocat/app",
        "Linked pull requests": [
          {
            number: 14,
            title: "Fix it",
            url: "https://github.com/octocat/app/pull/14",
            state: "OPEN",
            isDraft: true,
            repository: "octocat/app",
          },
        ],
        Severity: "High",
        // Read from the issue, keyed by the names this project gives the built-in fields.
        Kind: "Bug",
        Epic: {
          number: 3,
          title: "Auth epic",
          url: "https://github.com/octocat/app/issues/3",
          state: "OPEN",
          repository: "octocat/app",
        },
        "Sub-issues progress": { total: 4, completed: 1, percentCompleted: 25 },
      },
      // 25 labels on the issue, 2 fetched.
      truncatedFields: ["Labels"],
    });
  });

  it("falls back to GitHub's default names for built-in fields the project list lacks", () => {
    const flat = flattenItem(ISSUE_ITEM) as any;
    expect(flat.fields.Type).toBe("Bug");
    expect(flat.fields["Parent issue"].number).toBe(3);
    expect(flat.fields["Sub-issues progress"].total).toBe(4);
  });

  it("flattens a pull request with reviewers", () => {
    expect(flattenItem(PR_ITEM, PROJECT_FIELDS)).toMatchObject({
      id: "PVTI_pr",
      type: "PULL_REQUEST",
      isArchived: true,
      contentId: "PR_1",
      number: 14,
      state: "OPEN",
      isDraft: true,
      reviewDecision: "REVIEW_REQUIRED",
      fields: { Reviewers: ["hubot", "team:core"] },
    });
  });

  it("flattens a draft issue: no number, url, state or repository", () => {
    expect(flattenItem(DRAFT_ITEM, PROJECT_FIELDS)).toEqual({
      id: "PVTI_draft",
      type: "DRAFT_ISSUE",
      isArchived: false,
      contentId: "DI_1",
      number: null,
      title: "An idea",
      url: null,
      state: null,
      repository: null,
      body: "write it down",
      createdAt: "2026-01-05T00:00:00Z",
      updatedAt: "2026-01-06T00:00:00Z",
      fields: { Status: "Todo" },
    });
  });

  it("flattens a redacted item: no content at all", () => {
    expect(flattenItem(REDACTED_ITEM, PROJECT_FIELDS)).toEqual({
      id: "PVTI_redacted",
      type: "REDACTED",
      isArchived: false,
      contentId: null,
      number: null,
      title: null,
      url: null,
      state: null,
      repository: null,
      createdAt: "2026-01-07T00:00:00Z",
      updatedAt: "2026-01-08T00:00:00Z",
      fields: {},
    });
  });

  it("flattens the other issue-field value types and null values", () => {
    const item = {
      id: "PVTI_x",
      type: "ISSUE",
      content: { __typename: "Issue", id: "I_x", number: 1, title: "t" },
      fieldValues: {
        nodes: [
          fv("ProjectV2ItemIssueFieldValue", "A", "TEXT", {
            issueFieldValue: { __typename: "IssueFieldTextValue", textValue: "abc" },
          }),
          fv("ProjectV2ItemIssueFieldValue", "B", "NUMBER", {
            issueFieldValue: { __typename: "IssueFieldNumberValue", numberValue: 0 },
          }),
          fv("ProjectV2ItemIssueFieldValue", "C", "DATE", {
            issueFieldValue: { __typename: "IssueFieldDateValue", dateValue: "2026-03-01" },
          }),
          fv("ProjectV2ItemIssueFieldValue", "D", "MULTI_SELECT", {
            issueFieldValue: {
              __typename: "IssueFieldMultiSelectValue",
              options: [{ name: "x" }, { name: "y" }],
            },
          }),
          fv("ProjectV2ItemFieldMilestoneValue", "Milestone", "MILESTONE", { milestone: null }),
          fv("ProjectV2ItemFieldNumberValue", "Estimate", "NUMBER", { number: 0 }),
        ],
      },
    };
    expect((flattenItem(item) as any).fields).toEqual({
      A: "abc",
      B: 0,
      C: "2026-03-01",
      D: ["x", "y"],
      Milestone: null,
      Estimate: 0,
    });
  });
});

describe("list_project_items", () => {
  it("resolves owner + number, sizes fieldValues to the project and returns one page", async () => {
    const { graphql, ctx } = setup();
    graphql
      .mockResolvedValueOnce({ repositoryOwner: { projectV2: { id: "PVT_1" } } })
      .mockResolvedValueOnce(HEADER)
      .mockResolvedValueOnce(
        itemsPage([ISSUE_ITEM, PR_ITEM, DRAFT_ITEM, REDACTED_ITEM], { hasNextPage: true, endCursor: "c4" }, 9)
      );

    const result = await call("list_project_items", { owner: "octocat", projectNumber: 7 }, ctx);

    expect(variablesOf(graphql, 0)).toEqual({ owner: "octocat", number: 7 });
    expect(variablesOf(graphql, 2)).toEqual({
      id: "PVT_1",
      first: 50,
      after: null,
      filter: "",
      states: ["NOT_ARCHIVED"],
      direction: "ASC",
      fv: PROJECT_FIELDS.length,
    });
    expect(queryOf(graphql, 2)).toContain(
      "items(first: $first, after: $after, query: $filter, archivedStates: $states, orderBy: { field: POSITION, direction: $direction })"
    );
    // Bodies are not selected unless asked for.
    expect(queryOf(graphql, 2)).not.toMatch(/\bbody\b/);

    expect(result).toMatchObject({
      project: { id: "PVT_1", number: 7, title: "Board" },
      query: null,
      totalCount: 9,
      returned: 4,
      hasNextPage: true,
      endCursor: "c4",
      truncated: false,
    });
    expect(result.items.map((item: any) => item.type)).toEqual([
      "ISSUE",
      "PULL_REQUEST",
      "DRAFT_ISSUE",
      "REDACTED",
    ]);
    expect(result.items[0].fields.Kind).toBe("Bug");
  });

  it("takes a project ID, a cursor, a limit, archived and order options", async () => {
    const { graphql, ctx } = setup();
    graphql
      .mockResolvedValueOnce(HEADER)
      .mockResolvedValueOnce(itemsPage([DRAFT_ITEM], { hasNextPage: false, endCursor: "c9" }));

    const result = await call(
      "list_project_items",
      {
        projectId: "PVT_1",
        after: "c8",
        limit: 5,
        archived: "include",
        orderDirection: "DESC",
        includeBody: true,
      },
      ctx
    );

    expect(graphql).toHaveBeenCalledTimes(2);
    expect(variablesOf(graphql, 1)).toMatchObject({
      first: 5,
      after: "c8",
      states: ["NOT_ARCHIVED", "ARCHIVED"],
      direction: "DESC",
    });
    expect(queryOf(graphql, 1)).toMatch(/\bbody\b/);
    expect(result.items[0].body).toBe("write it down");
    expect(result.endCursor).toBe("c9");
  });

  it("composes query, status and iteration shortcuts into the server-side filter", async () => {
    const { graphql, ctx } = setup();
    graphql.mockResolvedValue(itemsPage([], { hasNextPage: false, endCursor: null }));
    const filterFor = async (args: Record<string, unknown>) => {
      graphql.mockResolvedValueOnce(HEADER);
      const result = await call("list_project_items", { projectId: "PVT_1", ...args }, ctx);
      return result.query;
    };

    expect(await filterFor({ query: "is:open label:bug", status: "In Progress" })).toBe(
      'is:open label:bug status:"In Progress"'
    );
    // The iteration field is called "Sprint name": its qualifier is sprint-name.
    expect(await filterFor({ iteration: "sprint 1" })).toBe('sprint-name:"sprint 1"');
    expect(await filterFor({ iteration: "@current" })).toBe("sprint-name:@current");
    expect(await filterFor({ iterationId: "it-1" })).toBe('sprint-name:"Sprint 1"');
    await expect(filterFor({ iterationId: "it-404" })).rejects.toThrow(
      'No iteration with the ID "it-404" in project #7 "Board"'
    );
  });

  it("says so when the project has no iteration field", async () => {
    const { graphql, ctx } = setup();
    graphql.mockResolvedValueOnce({
      node: { ...HEADER.node, fields: { totalCount: 1, nodes: [field("Title", "TITLE")] } },
    });
    await expect(
      call("list_project_items", { projectId: "PVT_1", iteration: "Sprint 1" }, ctx)
    ).rejects.toThrow('Project #7 "Board" has no iteration field');
  });

  it("auto-paginates across more than 100 items", async () => {
    const { graphql, ctx } = setup();
    const all = Array.from({ length: 230 }, (_, i) => bareItem(i + 1));
    graphql
      .mockResolvedValueOnce(HEADER)
      .mockResolvedValueOnce(itemsPage(all.slice(0, 100), { hasNextPage: true, endCursor: "c100" }, 230))
      .mockResolvedValueOnce(itemsPage(all.slice(100, 200), { hasNextPage: true, endCursor: "c200" }, 230))
      .mockResolvedValueOnce(itemsPage(all.slice(200), { hasNextPage: false, endCursor: "c230" }, 230));

    const result = await call(
      "list_project_items",
      { projectId: "PVT_1", all: true, limit: 100 },
      ctx
    );

    expect(graphql).toHaveBeenCalledTimes(4);
    expect([1, 2, 3].map((i) => variablesOf(graphql, i).after)).toEqual([null, "c100", "c200"]);
    expect(result).toMatchObject({
      totalCount: 230,
      returned: 230,
      hasNextPage: false,
      endCursor: "c230",
      truncated: false,
    });
    expect(result.items[229].number).toBe(230);
  });

  it("stops at maxItems and flags the truncation with a cursor to continue from", async () => {
    const { graphql, ctx } = setup();
    const all = Array.from({ length: 150 }, (_, i) => bareItem(i + 1));
    graphql
      .mockResolvedValueOnce(HEADER)
      .mockResolvedValueOnce(itemsPage(all.slice(0, 100), { hasNextPage: true, endCursor: "c100" }, 400))
      .mockResolvedValueOnce(itemsPage(all.slice(100, 150), { hasNextPage: true, endCursor: "c150" }, 400));

    const result = await call(
      "list_project_items",
      { projectId: "PVT_1", all: true, limit: 100, maxItems: 150 },
      ctx
    );

    // The last page only asks for what is still missing.
    expect(variablesOf(graphql, 2).first).toBe(50);
    expect(result).toMatchObject({
      totalCount: 400,
      returned: 150,
      hasNextPage: true,
      endCursor: "c150",
      truncated: true,
    });
  });

  it("fetches the rest of an item's field values when they overflow the page", async () => {
    const { graphql, ctx } = setup();
    const item = {
      ...DRAFT_ITEM,
      fieldValues: {
        totalCount: 3,
        pageInfo: { hasNextPage: true, endCursor: "fv2" },
        nodes: [...DRAFT_ITEM.fieldValues.nodes],
      },
    };
    graphql
      .mockResolvedValueOnce(HEADER)
      .mockResolvedValueOnce(itemsPage([item], { hasNextPage: false, endCursor: "c1" }))
      .mockResolvedValueOnce({
        node: {
          fieldValues: {
            pageInfo: { hasNextPage: false, endCursor: "fv3" },
            nodes: [fv("ProjectV2ItemFieldNumberValue", "Estimate", "NUMBER", { number: 8 })],
          },
        },
      });

    const result = await call("list_project_items", { projectId: "PVT_1" }, ctx);

    expect(variablesOf(graphql, 2)).toEqual({ id: "PVTI_draft", after: "fv2" });
    expect(result.items[0].fields).toEqual({ Status: "Todo", Estimate: 8 });
  });

  it("names the project that was not found (by number, and by ID)", async () => {
    const byNumber = setup();
    byNumber.graphql.mockRejectedValueOnce(notFoundError());
    await expect(
      call("list_project_items", { owner: "octocat", projectNumber: 99 }, byNumber.ctx)
    ).rejects.toThrow('Project #99 not found for owner "octocat"');

    const byId = setup();
    byId.graphql.mockResolvedValueOnce({ node: null });
    await expect(call("list_project_items", { projectId: "PVT_gone" }, byId.ctx)).rejects.toThrow(
      "Project PVT_gone not found"
    );

    const wrongType = setup();
    wrongType.graphql.mockResolvedValueOnce({ node: { __typename: "Issue" } });
    await expect(call("list_project_items", { projectId: "I_1" }, wrongType.ctx)).rejects.toThrow(
      "I_1 is a Issue, not a ProjectV2 project"
    );
  });

  it("rejects missing project arguments and bad options before calling the API", async () => {
    const { graphql, ctx } = setup();
    await expect(call("list_project_items", { owner: "octocat" }, ctx)).rejects.toThrow(
      "Give either 'projectId', or 'owner' and 'projectNumber'"
    );
    await expect(
      call("list_project_items", { projectId: "PVT_1", limit: 500 }, ctx)
    ).rejects.toThrow("'limit' must be an integer between 1 and 100");
    await expect(
      call("list_project_items", { projectId: "PVT_1", archived: "maybe" }, ctx)
    ).rejects.toThrow("'archived' must be");
    expect(graphql).not.toHaveBeenCalled();
  });
});

describe("get_project_item", () => {
  const itemNode = (item: any) => ({
    node: { __typename: "ProjectV2Item", ...item, project: HEADER.node },
  });

  it("gets an item by ID, body included by default", async () => {
    const { graphql, ctx } = setup();
    graphql.mockResolvedValueOnce(itemNode(ISSUE_ITEM));

    const result = await call("get_project_item", { itemId: "PVTI_issue" }, ctx);

    expect(graphql).toHaveBeenCalledTimes(1);
    expect(variablesOf(graphql, 0)).toEqual({ id: "PVTI_issue", fv: 100 });
    expect(queryOf(graphql, 0)).toMatch(/\bbody\b/);
    expect(result.project).toEqual({
      id: "PVT_1",
      number: 7,
      title: "Board",
      url: "https://github.com/users/octocat/projects/7",
    });
    expect(result.item).toEqual(flattenItem(ISSUE_ITEM, PROJECT_FIELDS));
  });

  it("gets an item by issue reference and project", async () => {
    const { graphql, ctx } = setup();
    graphql
      .mockResolvedValueOnce({
        repository: {
          issueOrPullRequest: {
            __typename: "PullRequest",
            id: "PR_1",
            projectItems: {
              nodes: [
                { id: "PVTI_other", project: { id: "PVT_2", number: 7, owner: { login: "acme" } } },
                { id: "PVTI_pr", project: { id: "PVT_1", number: 7, owner: { login: "octocat" } } },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      })
      .mockResolvedValueOnce(itemNode(PR_ITEM));

    const result = await call(
      "get_project_item",
      { issue: "https://github.com/octocat/app/pull/14", owner: "octocat", projectNumber: 7 },
      ctx
    );

    expect(variablesOf(graphql, 0)).toMatchObject({ owner: "octocat", repo: "app", number: 14 });
    expect(variablesOf(graphql, 1).id).toBe("PVTI_pr");
    expect(result.item.type).toBe("PULL_REQUEST");
  });

  it("names what was not found", async () => {
    const missingItem = setup();
    missingItem.graphql.mockRejectedValueOnce(notFoundError());
    await expect(call("get_project_item", { itemId: "PVTI_gone" }, missingItem.ctx)).rejects.toThrow(
      "Project item PVTI_gone not found"
    );

    const wrongType = setup();
    wrongType.graphql.mockResolvedValueOnce({ node: { __typename: "ProjectV2" } });
    await expect(call("get_project_item", { itemId: "PVT_1" }, wrongType.ctx)).rejects.toThrow(
      "PVT_1 is a ProjectV2, not a project item"
    );

    // The live API throws NOT_FOUND for a missing issue number.
    const missingIssue = setup();
    missingIssue.graphql.mockRejectedValueOnce(notFoundError());
    await expect(
      call("get_project_item", { issue: "octocat/app#404", projectId: "PVT_1" }, missingIssue.ctx)
    ).rejects.toThrow("No issue or pull request #404 in octocat/app");

    const notOnProject = setup();
    notOnProject.graphql.mockResolvedValueOnce({
      repository: {
        issueOrPullRequest: {
          __typename: "Issue",
          id: "I_1",
          projectItems: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
        },
      },
    });
    await expect(
      call("get_project_item", { issue: "octocat/app#12", owner: "octocat", projectNumber: 7 }, notOnProject.ctx)
    ).rejects.toThrow("Issue octocat/app#12 is not on project #7 of octocat");
  });

  it("needs an item ID, or an issue and a project", async () => {
    const { graphql, ctx } = setup();
    await expect(call("get_project_item", {}, ctx)).rejects.toThrow("Give either 'itemId'");
    await expect(call("get_project_item", { issue: "octocat/app#12" }, ctx)).rejects.toThrow(
      "also give the project"
    );
    expect(graphql).not.toHaveBeenCalled();
  });
});

describe("list_projects", () => {
  const project = (number: number, extra: object = {}) => ({
    number,
    title: `Project ${number}`,
    id: `PVT_${number}`,
    url: `https://github.com/users/octocat/projects/${number}`,
    closed: false,
    public: true,
    shortDescription: null,
    updatedAt: "2026-01-01T00:00:00Z",
    items: { totalCount: number * 2 },
    ...extra,
  });

  it("lists the viewer's open projects when no owner is given", async () => {
    const { graphql, ctx } = setup();
    graphql.mockResolvedValueOnce({
      owner: {
        login: "octocat",
        projectsV2: {
          totalCount: 1,
          pageInfo: { hasNextPage: false, endCursor: "p1" },
          nodes: [project(3, { shortDescription: "roadmap" })],
        },
      },
    });

    const result = await call("list_projects", {}, ctx);

    expect(queryOf(graphql, 0)).toContain("owner: viewer");
    expect(variablesOf(graphql, 0)).toEqual({ search: "is:open", first: 30, after: null });
    expect(result).toEqual({
      owner: { login: "octocat", type: "User" },
      totalCount: 1,
      returned: 1,
      hasNextPage: false,
      endCursor: "p1",
      truncated: false,
      projects: [
        {
          number: 3,
          title: "Project 3",
          id: "PVT_3",
          url: "https://github.com/users/octocat/projects/3",
          closed: false,
          public: true,
          shortDescription: "roadmap",
          itemCount: 6,
          updatedAt: "2026-01-01T00:00:00Z",
        },
      ],
    });
  });

  it.each([
    ["User", "user(login: $login)"],
    ["Organization", "organization(login: $login)"],
  ])("queries a %s owner through the matching root field", async (type, root) => {
    const { graphql, ctx } = setup();
    graphql
      .mockResolvedValueOnce({ repositoryOwner: { __typename: type, id: "O_1", login: "Acme" } })
      .mockResolvedValueOnce({
        owner: {
          login: "Acme",
          projectsV2: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
        },
      });

    const result = await call("list_projects", { owner: "acme", includeClosed: true }, ctx);

    expect(queryOf(graphql, 1)).toContain(root);
    expect(variablesOf(graphql, 1)).toMatchObject({ login: "Acme", search: null });
    expect(result.owner).toEqual({ login: "Acme", type });
  });

  // Seen live: `query: "road map"` alone returns open projects only, so a
  // closed project was missing from includeClosed: true results.
  it("searches each state and merges when a text query is combined with includeClosed", async () => {
    const { graphql, ctx } = setup();
    const page = (nodes: any[]) => ({
      owner: {
        login: "octocat",
        projectsV2: { totalCount: nodes.length, pageInfo: { hasNextPage: false, endCursor: "c" }, nodes },
      },
    });
    graphql
      .mockResolvedValueOnce(page([project(9), project(4)]))
      .mockResolvedValueOnce(page([project(7, { closed: true })]));

    const result = await call("list_projects", { query: "road map", includeClosed: true }, ctx);

    expect(variablesOf(graphql, 0).search).toBe("road map is:open");
    expect(variablesOf(graphql, 1).search).toBe("road map is:closed");
    expect(result.projects.map((p: any) => [p.number, p.closed])).toEqual([
      [9, false],
      [7, true],
      [4, false],
    ]);
    expect(result).toMatchObject({ totalCount: 3, returned: 3, hasNextPage: false, truncated: false });

    await expect(
      call("list_projects", { query: "road map", includeClosed: true, after: "c" }, ctx)
    ).rejects.toThrow(/one search per state/);
  });

  it("does not add is:open when the query already picks a state", async () => {
    const { graphql, ctx } = setup();
    graphql.mockResolvedValueOnce({
      owner: { login: "octocat", projectsV2: { totalCount: 0, pageInfo: { hasNextPage: false }, nodes: [] } },
    });
    await call("list_projects", { query: "is:closed" }, ctx);
    expect(variablesOf(graphql, 0).search).toBe("is:closed");
  });

  it("paginates past 100 projects and flags the cap", async () => {
    const { graphql, ctx } = setup();
    const all = Array.from({ length: 130 }, (_, i) => project(i + 1));
    const page = (nodes: any[], hasNextPage: boolean, endCursor: string) => ({
      owner: { login: "octocat", projectsV2: { totalCount: 130, pageInfo: { hasNextPage, endCursor }, nodes } },
    });
    graphql
      .mockResolvedValueOnce(page(all.slice(0, 100), true, "p100"))
      .mockResolvedValueOnce(page(all.slice(100), false, "p130"));

    const everything = await call("list_projects", { all: true, limit: 100 }, ctx);
    expect(everything).toMatchObject({ returned: 130, truncated: false, hasNextPage: false });
    expect(variablesOf(graphql, 1).after).toBe("p100");

    graphql.mockReset();
    graphql
      .mockResolvedValueOnce(page(all.slice(0, 100), true, "p100"))
      .mockResolvedValueOnce(page(all.slice(100, 120), true, "p120"));
    const capped = await call("list_projects", { all: true, limit: 100, maxItems: 120 }, ctx);
    expect(capped).toMatchObject({ returned: 120, truncated: true, endCursor: "p120" });
  });

  it("names the owner that does not exist", async () => {
    const { graphql, ctx } = setup();
    graphql.mockResolvedValueOnce({ repositoryOwner: null });
    await expect(call("list_projects", { owner: "ghost-town" }, ctx)).rejects.toThrow(
      'No user or organization with the login "ghost-town"'
    );
  });
});

describe("list_project_fields", () => {
  it("returns every field across pages with options and iteration configuration", async () => {
    const { graphql, ctx } = setup();
    const plain = Array.from({ length: 100 }, (_, i) => ({
      __typename: "ProjectV2Field",
      id: `F_${i}`,
      name: `Field ${i}`,
      dataType: "TEXT",
      isIssueField: false,
    }));
    const special = [
      {
        __typename: "ProjectV2SingleSelectField",
        id: "F_status",
        name: "Status",
        dataType: "SINGLE_SELECT",
        isIssueField: false,
        options: [{ id: "o1", name: "Todo", color: "GREEN", description: "not started" }],
      },
      {
        __typename: "ProjectV2MultiSelectField",
        id: "F_areas",
        name: "Areas",
        dataType: "MULTI_SELECT",
        isIssueField: true,
        multiSelectOptions: [{ id: "m1", name: "api", color: "BLUE", description: "" }],
      },
      {
        __typename: "ProjectV2IterationField",
        id: "F_sprint",
        name: "Sprint",
        dataType: "ITERATION",
        isIssueField: false,
        configuration: {
          duration: 14,
          startDay: 1,
          iterations: [{ id: "it-2", title: "Sprint 2", startDate: "2026-01-12", duration: 14 }],
          completedIterations: [
            { id: "it-1", title: "Sprint 1", startDate: "2025-12-29", duration: 14 },
          ],
        },
      },
    ];
    const page = (nodes: any[], hasNextPage: boolean, endCursor: string) => ({
      node: {
        __typename: "ProjectV2",
        id: "PVT_1",
        number: 7,
        title: "Board",
        url: "u",
        fields: { totalCount: 103, pageInfo: { hasNextPage, endCursor }, nodes },
      },
    });
    graphql
      .mockResolvedValueOnce({ repositoryOwner: { projectV2: { id: "PVT_1" } } })
      .mockResolvedValueOnce(page(plain, true, "f100"))
      .mockResolvedValueOnce(page(special, false, "f103"));

    const result = await call("list_project_fields", { owner: "acme", projectNumber: 7 }, ctx);

    expect(variablesOf(graphql, 1)).toEqual({ id: "PVT_1", first: 100, after: null });
    expect(variablesOf(graphql, 2).after).toBe("f100");
    expect(result).toMatchObject({
      project: { id: "PVT_1", number: 7, title: "Board" },
      totalCount: 103,
      returned: 103,
      truncated: false,
    });
    expect(result.fields[0]).toEqual({ id: "F_0", name: "Field 0", dataType: "TEXT" });
    expect(result.fields.slice(100)).toEqual([
      {
        id: "F_status",
        name: "Status",
        dataType: "SINGLE_SELECT",
        options: [{ id: "o1", name: "Todo", color: "GREEN", description: "not started" }],
      },
      {
        id: "F_areas",
        name: "Areas",
        dataType: "MULTI_SELECT",
        isIssueField: true,
        options: [{ id: "m1", name: "api", color: "BLUE", description: "" }],
      },
      {
        id: "F_sprint",
        name: "Sprint",
        dataType: "ITERATION",
        duration: 14,
        startDay: 1,
        iterations: [{ id: "it-2", title: "Sprint 2", startDate: "2026-01-12", duration: 14 }],
        completedIterations: [
          { id: "it-1", title: "Sprint 1", startDate: "2025-12-29", duration: 14 },
        ],
      },
    ]);
  });

  it("names the project that was not found", async () => {
    const { graphql, ctx } = setup();
    graphql.mockResolvedValueOnce({ repositoryOwner: null });
    await expect(
      call("list_project_fields", { owner: "ghost", projectNumber: 1 }, ctx)
    ).rejects.toThrow('Project #1 not found for owner "ghost"');
  });
});

describe("list_project_views", () => {
  it("returns layout, filter, visible fields, grouping and sorting", async () => {
    const { graphql, ctx } = setup();
    graphql.mockResolvedValueOnce({
      node: {
        __typename: "ProjectV2",
        id: "PVT_1",
        number: 7,
        title: "Board",
        url: "u",
        views: {
          totalCount: 1,
          pageInfo: { hasNextPage: false, endCursor: "v1" },
          nodes: [
            {
              id: "PVTV_1",
              name: "Sprint board",
              number: 2,
              layout: "BOARD_LAYOUT",
              filter: "sprint:@current",
              createdAt: "2026-01-01T00:00:00Z",
              updatedAt: "2026-01-02T00:00:00Z",
              fields: { nodes: [field("Title", "TITLE"), field("Status", "SINGLE_SELECT")] },
              groupByFields: { nodes: [field("Assignees", "ASSIGNEES")] },
              verticalGroupByFields: { nodes: [field("Status", "SINGLE_SELECT")] },
              sortByFields: { nodes: [{ direction: "DESC", field: field("Estimate", "NUMBER") }] },
            },
          ],
        },
      },
    });

    const result = await call("list_project_views", { projectId: "PVT_1" }, ctx);

    // configuration.visibleFields fails on the live API; `fields` is used instead.
    expect(queryOf(graphql, 0)).not.toContain("visibleFields");
    expect(result).toEqual({
      project: { id: "PVT_1", number: 7, title: "Board", url: "u" },
      totalCount: 1,
      returned: 1,
      truncated: false,
      views: [
        {
          id: "PVTV_1",
          name: "Sprint board",
          number: 2,
          layout: "BOARD_LAYOUT",
          filter: "sprint:@current",
          visibleFields: ["Title", "Status"],
          groupBy: ["Assignees"],
          verticalGroupBy: ["Status"],
          sortBy: [{ field: "Estimate", direction: "DESC" }],
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-02T00:00:00Z",
        },
      ],
    });
  });

  it("names the project that was not found", async () => {
    const { graphql, ctx } = setup();
    graphql.mockResolvedValueOnce({ node: null });
    await expect(call("list_project_views", { projectId: "PVT_gone" }, ctx)).rejects.toThrow(
      "Project PVT_gone not found"
    );
  });
});

describe("list_sub_issues", () => {
  const child = (number: number, state = "OPEN") => ({
    id: `I_${number}`,
    number,
    title: `Child ${number}`,
    url: `https://github.com/octocat/app/issues/${number}`,
    state,
    stateReason: state === "CLOSED" ? "COMPLETED" : null,
    repository: { nameWithOwner: "octocat/app" },
    issueType: number === 11 ? { name: "Task" } : null,
    assignees: { nodes: [{ login: "octocat" }] },
    subIssuesSummary: { total: 0, completed: 0, percentCompleted: 0 },
  });
  const page = (nodes: any[], hasNextPage: boolean, endCursor: string | null, total: number) => ({
    repository: {
      issueOrPullRequest: {
        __typename: "Issue",
        id: "I_10",
        number: 10,
        title: "Parent",
        url: "https://github.com/octocat/app/issues/10",
        state: "OPEN",
        repository: { nameWithOwner: "octocat/app" },
        subIssuesSummary: { total, completed: 1, percentCompleted: 50 },
        parent: {
          id: "I_1",
          number: 1,
          title: "Grandparent",
          url: "https://github.com/octocat/app/issues/1",
          state: "OPEN",
          repository: { nameWithOwner: "octocat/app" },
        },
        subIssues: { totalCount: total, pageInfo: { hasNextPage, endCursor }, nodes },
      },
    },
  });

  it("returns the children with state, the summary and the parent", async () => {
    const { graphql, ctx } = setup();
    graphql.mockResolvedValueOnce(page([child(11, "CLOSED"), child(12)], false, "s2", 2));

    const result = await call("list_sub_issues", { issue: "octocat/app#10" }, ctx);

    expect(variablesOf(graphql, 0)).toEqual({
      owner: "octocat",
      repo: "app",
      number: 10,
      first: 50,
      after: null,
    });
    expect(result).toEqual({
      issue: {
        id: "I_10",
        number: 10,
        title: "Parent",
        url: "https://github.com/octocat/app/issues/10",
        state: "OPEN",
        repository: "octocat/app",
      },
      parent: {
        id: "I_1",
        number: 1,
        title: "Grandparent",
        url: "https://github.com/octocat/app/issues/1",
        state: "OPEN",
        repository: "octocat/app",
      },
      summary: { total: 2, completed: 1, percentCompleted: 50 },
      totalCount: 2,
      returned: 2,
      hasNextPage: false,
      endCursor: "s2",
      truncated: false,
      subIssues: [
        {
          id: "I_11",
          number: 11,
          title: "Child 11",
          url: "https://github.com/octocat/app/issues/11",
          state: "CLOSED",
          repository: "octocat/app",
          stateReason: "COMPLETED",
          issueType: "Task",
          assignees: ["octocat"],
          subIssues: { total: 0, completed: 0, percentCompleted: 0 },
        },
        {
          id: "I_12",
          number: 12,
          title: "Child 12",
          url: "https://github.com/octocat/app/issues/12",
          state: "OPEN",
          repository: "octocat/app",
          stateReason: null,
          issueType: null,
          assignees: ["octocat"],
          subIssues: { total: 0, completed: 0, percentCompleted: 0 },
        },
      ],
    });
  });

  it("paginates with owner / repo / issueNumber and a cap", async () => {
    const { graphql, ctx } = setup();
    const all = Array.from({ length: 120 }, (_, i) => child(i + 100));
    graphql
      .mockResolvedValueOnce(page(all.slice(0, 100), true, "s100", 120))
      .mockResolvedValueOnce(page(all.slice(100, 110), true, "s110", 120));

    const result = await call(
      "list_sub_issues",
      { owner: "octocat", repo: "app", issueNumber: 10, all: true, limit: 100, maxItems: 110 },
      ctx
    );

    expect(variablesOf(graphql, 1)).toMatchObject({ after: "s100", first: 10 });
    expect(result).toMatchObject({
      totalCount: 120,
      returned: 110,
      truncated: true,
      endCursor: "s110",
    });
  });

  it("names the issue that was not found, and refuses a pull request", async () => {
    const thrown = setup();
    thrown.graphql.mockRejectedValueOnce(notFoundError());
    await expect(call("list_sub_issues", { issue: "octocat/app#404" }, thrown.ctx)).rejects.toThrow(
      "No issue octocat/app#404"
    );

    const nullRepo = setup();
    nullRepo.graphql.mockResolvedValueOnce({ repository: null });
    await expect(call("list_sub_issues", { issue: "octocat/gone#1" }, nullRepo.ctx)).rejects.toThrow(
      "No issue octocat/gone#1"
    );

    const pr = setup();
    pr.graphql.mockResolvedValueOnce({
      repository: { issueOrPullRequest: { __typename: "PullRequest" } },
    });
    await expect(call("list_sub_issues", { issue: "octocat/app#14" }, pr.ctx)).rejects.toThrow(
      "octocat/app#14 is a pull request; only issues have sub-issues"
    );

    const noArgs = setup();
    await expect(call("list_sub_issues", { owner: "octocat" }, noArgs.ctx)).rejects.toThrow(
      "Give either 'issue'"
    );
  });
});

describe("list_issue_types", () => {
  const TYPES = [
    { id: "IT_1", name: "Task", description: "A piece of work", color: "YELLOW", isEnabled: true },
    { id: "IT_2", name: "Bug", description: null, color: "RED", isEnabled: false },
  ];

  it("lists the types of a repository (the route that works for user-owned repos)", async () => {
    const { graphql, ctx } = setup();
    graphql.mockResolvedValueOnce({ repository: { issueTypes: { totalCount: 2, nodes: TYPES } } });

    const result = await call("list_issue_types", { owner: "octocat", repo: "app" }, ctx);

    expect(graphql).toHaveBeenCalledTimes(1);
    expect(queryOf(graphql, 0)).toContain("repository(owner: $owner, name: $repo)");
    expect(result).toEqual({ scope: "octocat/app", totalCount: 2, issueTypes: TYPES });
  });

  it("lists the types of an organization", async () => {
    const { graphql, ctx } = setup();
    graphql
      .mockResolvedValueOnce({ repositoryOwner: { __typename: "Organization", id: "O_1", login: "acme" } })
      .mockResolvedValueOnce({ organization: { issueTypes: { totalCount: 2, nodes: TYPES } } });

    const result = await call("list_issue_types", { owner: "acme" }, ctx);

    expect(queryOf(graphql, 1)).toContain("organization(login: $login)");
    expect(result.scope).toBe("acme");
    expect(result.issueTypes).toHaveLength(2);
  });

  it("explains that a user account needs a repo", async () => {
    const { graphql, ctx } = setup();
    graphql.mockResolvedValueOnce({ repositoryOwner: { __typename: "User", id: "U_1", login: "octocat" } });
    await expect(call("list_issue_types", { owner: "octocat" }, ctx)).rejects.toThrow(
      '"octocat" is a user account'
    );
    expect(graphql).toHaveBeenCalledTimes(1);
  });

  it("returns an empty list when the repository has no issue types", async () => {
    const { graphql, ctx } = setup();
    graphql.mockResolvedValueOnce({ repository: { issueTypes: null } });
    const result = await call("list_issue_types", { owner: "octocat", repo: "app" }, ctx);
    expect(result).toEqual({ scope: "octocat/app", totalCount: 0, issueTypes: [] });
  });

  it("names the repository or owner that was not found", async () => {
    const repo = setup();
    repo.graphql.mockRejectedValueOnce(notFoundError());
    await expect(call("list_issue_types", { owner: "octocat", repo: "gone" }, repo.ctx)).rejects.toThrow(
      "Repository octocat/gone not found"
    );

    const owner = setup();
    owner.graphql.mockResolvedValueOnce({ repositoryOwner: null });
    await expect(call("list_issue_types", { owner: "ghost" }, owner.ctx)).rejects.toThrow(
      'No user or organization with the login "ghost"'
    );
  });
});
