import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GraphQLFn } from "../lib/graphql.js";
import { itemTools, MUTATIONS } from "./items.js";
import type { ToolContext } from "./registry.js";

// ---------------------------------------------------------------------------
// A fake GitHub: answers reads from fixtures, records every call.
// ---------------------------------------------------------------------------

const PROJECT = { id: "PVT_1", number: 5, title: "Roadmap" };

const FIELDS = [
  { __typename: "ProjectV2Field", id: "F_title", name: "Title", dataType: "TITLE" },
  { __typename: "ProjectV2Field", id: "F_assignees", name: "Assignees", dataType: "ASSIGNEES" },
  { __typename: "ProjectV2Field", id: "F_labels", name: "Labels", dataType: "LABELS" },
  { __typename: "ProjectV2Field", id: "F_milestone", name: "Milestone", dataType: "MILESTONE" },
  { __typename: "ProjectV2Field", id: "F_repo", name: "Repository", dataType: "REPOSITORY" },
  {
    __typename: "ProjectV2SingleSelectField",
    id: "F_status",
    name: "Status",
    dataType: "SINGLE_SELECT",
    options: [
      { id: "o_todo", name: "Todo" },
      { id: "o_prog", name: "In Progress" },
      { id: "o_done", name: "Done" },
    ],
  },
  {
    __typename: "ProjectV2MultiSelectField",
    id: "F_areas",
    name: "Areas",
    dataType: "MULTI_SELECT",
    multiSelectOptions: [
      { id: "m_api", name: "API" },
      { id: "m_ui", name: "UI" },
      { id: "m_docs", name: "Docs" },
    ],
  },
  { __typename: "ProjectV2Field", id: "F_notes", name: "Notes", dataType: "TEXT" },
  { __typename: "ProjectV2Field", id: "F_estimate", name: "Estimate", dataType: "NUMBER" },
  { __typename: "ProjectV2Field", id: "F_due", name: "Due Date", dataType: "DATE" },
  {
    __typename: "ProjectV2IterationField",
    id: "F_sprint",
    name: "Sprint",
    dataType: "ITERATION",
    configuration: {
      iterations: [
        { id: "it_7", title: "Sprint 7", startDate: "2026-12-14", duration: 7 },
        { id: "it_8", title: "Sprint 8", startDate: "2026-12-21", duration: 7 },
        { id: "it_9", title: "Sprint 9", startDate: "2026-12-28", duration: 7 },
      ],
      completedIterations: [
        { id: "it_6", title: "Sprint 6", startDate: "2026-12-07", duration: 7 },
      ],
    },
  },
];

const ISSUE_ITEM = {
  __typename: "ProjectV2Item",
  id: "PVTI_issue",
  type: "ISSUE",
  isArchived: false,
  project: PROJECT,
  content: {
    __typename: "Issue",
    id: "I_42",
    number: 42,
    title: "Fix login",
    url: "https://github.com/octo/app/issues/42",
    repository: { nameWithOwner: "octo/app" },
  },
};

const DRAFT_ITEM = {
  __typename: "ProjectV2Item",
  id: "PVTI_draft",
  type: "DRAFT_ISSUE",
  isArchived: false,
  project: PROJECT,
  content: { __typename: "DraftIssue", id: "DI_9", title: "Idea" },
};

const DRAFT_NODE = {
  __typename: "DraftIssue",
  id: "DI_9",
  title: "Idea",
  projectV2Items: { nodes: [{ id: "PVTI_draft", type: "DRAFT_ISSUE", project: PROJECT }] },
};

const NODES: Record<string, unknown> = {
  PVTI_issue: ISSUE_ITEM,
  PVTI_draft: DRAFT_ITEM,
  DI_9: DRAFT_NODE,
  U_1: { __typename: "User" },
};

interface Call {
  query: string;
  variables: any;
}

function fakeGithub(
  overrides: {
    failMutation?: (input: any) => string | undefined;
    /** Mutations that answer with a null payload, as GitHub does for a no-op. */
    nullPayload?: string[];
  } = {},
) {
  const calls: Call[] = [];
  const gql = vi.fn(async (query: string, variables: any = {}) => {
    calls.push({ query, variables });

    if (/^\s*mutation/.test(query)) {
      const reason = overrides.failMutation?.(variables.input);
      if (reason) throw new Error(reason);
      const name = /(\w+)\(input: \$input\)/.exec(query)![1];
      const input = variables.input;
      const payloads: Record<string, unknown> = {
        updateProjectV2ItemFieldValue: { projectV2Item: { id: input.itemId } },
        clearProjectV2ItemFieldValue: { projectV2Item: { id: input.itemId } },
        addProjectV2ItemById: { item: { id: "PVTI_new", type: "ISSUE", isArchived: false } },
        archiveProjectV2Item: { item: { id: input.itemId, isArchived: true } },
        unarchiveProjectV2Item: { item: { id: input.itemId, isArchived: false } },
        deleteProjectV2Item: { deletedItemId: input.itemId },
        updateProjectV2ItemPosition: { clientMutationId: null },
        addProjectV2DraftIssue: {
          projectItem: { id: "PVTI_newdraft", content: { id: "DI_new", title: input.title } },
        },
        updateProjectV2DraftIssue: {
          draftIssue: {
            id: input.draftIssueId,
            title: input.title ?? "Idea",
            body: input.body ?? "",
            assignees: { nodes: [{ login: "octocat" }] },
          },
        },
        convertProjectV2DraftIssueItemToIssue: {
          item: {
            id: input.itemId,
            type: "ISSUE",
            content: { id: "I_100", number: 100, title: "Idea", url: "https://x/100" },
          },
        },
      };
      if (overrides.nullPayload?.includes(name)) return { [name]: null };
      return { [name]: payloads[name] };
    }

    // resolveProjectItem (src/lib/resolve.ts)
    if (query.includes("issueOrPullRequest") && query.includes("projectItems")) {
      if (variables.number !== 42 && variables.number !== 43) {
        return { repository: { issueOrPullRequest: null } };
      }
      return {
        repository: {
          issueOrPullRequest: {
            __typename: "Issue",
            id: `I_${variables.number}`,
            projectItems: {
              nodes: [
                {
                  id: variables.number === 42 ? "PVTI_issue" : "PVTI_other",
                  project: { ...PROJECT, owner: { login: "octo" } },
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      };
    }
    // resolveIssueOrPullRequest
    if (query.includes("issueOrPullRequest")) {
      return {
        repository: {
          issueOrPullRequest: {
            __typename: "Issue",
            id: "I_42",
            number: 42,
            title: "Fix login",
            url: "https://github.com/octo/app/issues/42",
          },
        },
      };
    }
    // getProjectId
    if (query.includes("projectV2(number: $number)")) {
      return { repositoryOwner: { projectV2: { id: PROJECT.id } } };
    }
    if (query.includes("fields(first: $first")) {
      return {
        node: {
          __typename: "ProjectV2",
          fields: { nodes: FIELDS, pageInfo: { hasNextPage: false, endCursor: null } },
        },
      };
    }
    if (query.includes("node(id: $id)")) {
      return { node: NODES[variables.id] ?? null };
    }
    if (query.includes("user(login: $login)")) {
      return { user: variables.login === "ghost" ? null : { id: `U_${variables.login}` } };
    }
    if (query.includes("repository(owner: $owner, name: $name)")) {
      return { repository: { id: "R_1", nameWithOwner: `${variables.owner}/${variables.name}` } };
    }
    throw new Error(`fake GitHub: unexpected query ${query}`);
  });

  const ctx = {
    graphql: gql as unknown as GraphQLFn,
    rest: vi.fn(),
    auth: { status: vi.fn() },
  } as unknown as ToolContext;

  const mutations = () =>
    calls
      .filter((c) => /^\s*mutation/.test(c.query))
      .map((c) => ({
        name: /(\w+)\(input: \$input\)/.exec(c.query)![1],
        input: c.variables.input,
      }));

  return { ctx, calls, mutations };
}

async function call(ctx: ToolContext, name: string, args: Record<string, unknown>) {
  const tool = itemTools.find((t) => t.definition.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  const result = await tool.handler(args, ctx);
  return JSON.parse(result.content[0].text);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  // Local noon on Thursday 17 Dec 2026: inside "Sprint 7" (14..20 Dec).
  vi.setSystemTime(new Date(2026, 11, 17, 12, 0, 0));
});

afterEach(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------

describe("itemTools", () => {
  it("exports the ten item tools with unique names and object schemas", () => {
    expect(itemTools.map((t) => t.definition.name)).toEqual([
      "set_item_field_value",
      "clear_item_field_value",
      "add_item_to_project",
      "archive_item",
      "unarchive_item",
      "delete_item",
      "move_item",
      "create_draft_issue",
      "update_draft_issue",
      "convert_draft_to_issue",
    ]);
    for (const tool of itemTools) {
      expect(tool.definition.inputSchema.type).toBe("object");
      expect(tool.definition.description).toBeTruthy();
    }
  });

  it("every mutation takes a single $input of its own input type", () => {
    for (const [name, query] of Object.entries(MUTATIONS)) {
      const type = `${name[0].toUpperCase()}${name.slice(1)}Input!`;
      expect(query).toContain(`mutation($input: ${type})`);
      expect(query).toContain(`${name}(input: $input)`);
    }
  });
});

describe("set_item_field_value", () => {
  const cases: Array<[string, string, unknown, Record<string, unknown>]> = [
    ["text", "Notes", "hello", { text: "hello" }],
    ["number", "Estimate", 3.5, { number: 3.5 }],
    ["number given as a string", "Estimate", "8", { number: 8 }],
    ["date", "Due Date", "2026-12-31", { date: "2026-12-31" }],
    ["single select by option name", "Status", "In Progress", { singleSelectOptionId: "o_prog" }],
    ["single select by option ID", "Status", "o_done", { singleSelectOptionId: "o_done" }],
    [
      "multi select by option names",
      "Areas",
      ["API", "docs"],
      { multiSelectOptionIds: ["m_api", "m_docs"] },
    ],
    ["iteration by title", "Sprint", "Sprint 8", { iterationId: "it_8" }],
    ["completed iteration by title", "Sprint", "sprint 6", { iterationId: "it_6" }],
    ["iteration @current", "Sprint", "@current", { iterationId: "it_7" }],
    ["iteration @next", "Sprint", "@next", { iterationId: "it_8" }],
  ];

  it.each(cases)("sets a %s field", async (_label, field, value, expected) => {
    const { ctx, mutations } = fakeGithub();

    const result = await call(ctx, "set_item_field_value", {
      itemId: "PVTI_issue",
      field,
      value,
    });

    expect(result.success).toBe(true);
    expect(result.results).toHaveLength(1);
    expect(result.results[0]).toMatchObject({ field, ok: true, value: expected });
    expect(mutations()).toEqual([
      {
        name: "updateProjectV2ItemFieldValue",
        input: {
          projectId: "PVT_1",
          itemId: "PVTI_issue",
          fieldId: FIELDS.find((f) => f.name === field)!.id,
          value: expected,
        },
      },
    ]);
  });

  it("matches field and option names case-insensitively, and accepts a field ID", async () => {
    const { ctx, mutations } = fakeGithub();

    await call(ctx, "set_item_field_value", {
      itemId: "PVTI_issue",
      fields: { "  sTaTuS ": "in progress", F_estimate: 2 },
    });

    expect(mutations().map((m) => [m.input.fieldId, m.input.value])).toEqual([
      ["F_status", { singleSelectOptionId: "o_prog" }],
      ["F_estimate", { number: 2 }],
    ]);
  });

  it("addresses the item by project + issue reference", async () => {
    const { ctx, calls, mutations } = fakeGithub();

    const result = await call(ctx, "set_item_field_value", {
      owner: "octo",
      projectNumber: 5,
      issue: "https://github.com/octo/app/issues/42",
      field: "Status",
      value: "Done",
    });

    expect(result.itemId).toBe("PVTI_issue");
    expect(calls[0].variables).toMatchObject({ owner: "octo", repo: "app", number: 42 });
    expect(mutations()[0].input).toEqual({
      projectId: "PVT_1",
      itemId: "PVTI_issue",
      fieldId: "F_status",
      value: { singleSelectOptionId: "o_done" },
    });
  });

  it("addresses the item by projectId + owner/repo#123", async () => {
    const { ctx, mutations } = fakeGithub();

    await call(ctx, "set_item_field_value", {
      projectId: "PVT_1",
      issue: "octo/app#42",
      field: "Notes",
      value: "x",
    });

    expect(mutations()[0].input.itemId).toBe("PVTI_issue");
  });

  it("applies several fields in order and reports each", async () => {
    const { ctx, mutations } = fakeGithub();

    const result = await call(ctx, "set_item_field_value", {
      itemId: "PVTI_issue",
      fields: { Status: "Todo", Sprint: "Sprint 9", "Due Date": "2027-01-04" },
    });

    expect(result.results.map((r: any) => [r.field, r.ok])).toEqual([
      ["Status", true],
      ["Sprint", true],
      ["Due Date", true],
    ]);
    expect(mutations().map((m) => m.input.fieldId)).toEqual(["F_status", "F_sprint", "F_due"]);
  });

  it("reports which fields were applied when one mutation fails", async () => {
    const { ctx, mutations } = fakeGithub({
      failMutation: (input) => (input.fieldId === "F_estimate" ? "boom" : undefined),
    });

    await expect(
      call(ctx, "set_item_field_value", {
        itemId: "PVTI_issue",
        fields: { Status: "Todo", Estimate: 1, Notes: "n" },
      })
    ).rejects.toThrow("1 of 3 field update(s) failed: Estimate: boom. Applied: Status, Notes.");
    expect(mutations()).toHaveLength(3);
  });

  it("rejects an unknown field, listing the settable fields, before writing", async () => {
    const { ctx, mutations } = fakeGithub();

    const error = await call(ctx, "set_item_field_value", {
      itemId: "PVTI_issue",
      fields: { Status: "Done", Priority: "High" },
    }).catch((e) => e);

    expect(error.message).toContain('Unknown field "Priority"');
    expect(error.message).toContain(
      "Status (SINGLE_SELECT), Areas (MULTI_SELECT), Notes (TEXT), Estimate (NUMBER), Due Date (DATE), Sprint (ITERATION)"
    );
    expect(error.message).not.toContain("Title (");
    expect(mutations()).toEqual([]);
  });

  it("rejects an unknown option, listing the options", async () => {
    const { ctx, mutations } = fakeGithub();

    await expect(
      call(ctx, "set_item_field_value", { itemId: "PVTI_issue", field: "Status", value: "Blocked" })
    ).rejects.toThrow('Unknown option "Blocked" for field "Status". Options: Todo, In Progress, Done');
    await expect(
      call(ctx, "set_item_field_value", {
        itemId: "PVTI_issue",
        field: "Areas",
        value: ["API", "Infra"],
      })
    ).rejects.toThrow('Unknown option "Infra" for field "Areas". Options: API, UI, Docs');
    expect(mutations()).toEqual([]);
  });

  it("rejects an unknown iteration, listing the iterations", async () => {
    const { ctx, mutations } = fakeGithub();

    const error = await call(ctx, "set_item_field_value", {
      itemId: "PVTI_issue",
      field: "Sprint",
      value: "Sprint 99",
    }).catch((e) => e);

    expect(error.message).toContain('Unknown iteration "Sprint 99"');
    expect(error.message).toContain("Sprint 7 (2026-12-14, 7d)");
    expect(error.message).toContain("Sprint 6 (2026-12-07, 7d, completed)");
    expect(error.message).toContain("@current, @next");
    expect(mutations()).toEqual([]);
  });

  it.each([
    ["Title", "update_issue"],
    ["Assignees", "add_assignees"],
    ["Labels", "set_labels"],
    ["Milestone", "set_issue_milestone"],
    ["Repository", "convert_draft_to_issue"],
  ])("rejects the built-in %s field with a pointer", async (field, pointer) => {
    const { ctx, mutations } = fakeGithub();

    const error = await call(ctx, "set_item_field_value", {
      itemId: "PVTI_issue",
      field,
      value: "x",
    }).catch((e) => e);

    expect(error.message).toContain(`Field "${field}"`);
    expect(error.message).toContain("cannot be set through a project field mutation");
    expect(error.message).toContain(pointer);
    expect(mutations()).toEqual([]);
  });

  it.each([
    ["Due Date", "31/12/2026", "an ISO date (yyyy-mm-dd)"],
    ["Due Date", "2026-02-30", "an ISO date (yyyy-mm-dd)"],
    ["Estimate", "many", "a number"],
    ["Notes", { a: 1 }, "a string"],
  ])("rejects a bad value for %s (%j)", async (field, value, expected) => {
    const { ctx, mutations } = fakeGithub();

    await expect(
      call(ctx, "set_item_field_value", { itemId: "PVTI_issue", field, value })
    ).rejects.toThrow(expected);
    expect(mutations()).toEqual([]);
  });

  it("points at clear_item_field_value for a null value", async () => {
    const { ctx } = fakeGithub();

    await expect(
      call(ctx, "set_item_field_value", { itemId: "PVTI_issue", fields: { Notes: null } })
    ).rejects.toThrow("clear_item_field_value");
  });

  it("fails clearly without an item, a project, or a value", async () => {
    const { ctx, calls } = fakeGithub();

    await expect(call(ctx, "set_item_field_value", { field: "Status", value: "Done" })).rejects.toThrow(
      "Which item?"
    );
    await expect(
      call(ctx, "set_item_field_value", { issue: "octo/app#42", field: "Status", value: "Done" })
    ).rejects.toThrow("Which project is octo/app#42 on?");
    await expect(call(ctx, "set_item_field_value", { itemId: "PVTI_issue" })).rejects.toThrow(
      "Nothing to set"
    );
    expect(calls).toEqual([]);
  });

  it("rejects an itemId that is not a project item, or is on another project", async () => {
    const { ctx } = fakeGithub();

    await expect(
      call(ctx, "set_item_field_value", { itemId: "U_1", field: "Status", value: "Done" })
    ).rejects.toThrow('"U_1" is a User, not a project item');
    await expect(
      call(ctx, "set_item_field_value", {
        itemId: "PVTI_issue",
        projectId: "PVT_other",
        field: "Status",
        value: "Done",
      })
    ).rejects.toThrow("belongs to project PVT_1");
  });

  it("dryRun resolves everything and runs no mutation", async () => {
    const { ctx, mutations } = fakeGithub();

    const result = await call(ctx, "set_item_field_value", {
      itemId: "PVTI_issue",
      fields: { status: "done", sprint: "@next" },
      dryRun: true,
    });

    expect(mutations()).toEqual([]);
    expect(result.dryRun).toBe(true);
    expect(result.item).toMatchObject({
      itemId: "PVTI_issue",
      projectId: "PVT_1",
      ref: "octo/app#42",
      title: "Fix login",
    });
    expect(result.wouldRun).toEqual([
      {
        mutation: "updateProjectV2ItemFieldValue",
        input: {
          projectId: "PVT_1",
          itemId: "PVTI_issue",
          fieldId: "F_status",
          value: { singleSelectOptionId: "o_done" },
        },
        field: "Status",
        dataType: "SINGLE_SELECT",
        resolved: "Done",
      },
      {
        mutation: "updateProjectV2ItemFieldValue",
        input: {
          projectId: "PVT_1",
          itemId: "PVTI_issue",
          fieldId: "F_sprint",
          value: { iterationId: "it_8" },
        },
        field: "Sprint",
        dataType: "ITERATION",
        resolved: { title: "Sprint 8", startDate: "2026-12-21" },
      },
    ]);
  });
});

describe("clear_item_field_value", () => {
  it("clears a field by name", async () => {
    const { ctx, mutations } = fakeGithub();

    const result = await call(ctx, "clear_item_field_value", {
      itemId: "PVTI_issue",
      field: "sprint",
    });

    expect(result.results).toEqual([
      { field: "Sprint", fieldId: "F_sprint", dataType: "ITERATION", ok: true },
    ]);
    expect(mutations()).toEqual([
      {
        name: "clearProjectV2ItemFieldValue",
        input: { projectId: "PVT_1", itemId: "PVTI_issue", fieldId: "F_sprint" },
      },
    ]);
  });

  it("clears several fields, by reference, including Milestone", async () => {
    const { ctx, mutations } = fakeGithub();

    await call(ctx, "clear_item_field_value", {
      projectId: "PVT_1",
      issue: "octo/app#42",
      fields: ["Status", "Milestone", "status"],
    });

    expect(mutations().map((m) => m.input.fieldId)).toEqual(["F_status", "F_milestone"]);
  });

  it("rejects fields the API cannot clear and unknown fields", async () => {
    const { ctx, mutations } = fakeGithub();

    await expect(
      call(ctx, "clear_item_field_value", { itemId: "PVTI_issue", field: "Title" })
    ).rejects.toThrow('Field "Title" (TITLE) cannot be cleared');
    const error = await call(ctx, "clear_item_field_value", {
      itemId: "PVTI_issue",
      field: "Nope",
    }).catch((e) => e);
    expect(error.message).toContain('Unknown field "Nope"');
    expect(error.message).toContain("Milestone (MILESTONE)");
    expect(mutations()).toEqual([]);
  });

  it("dryRun runs no mutation", async () => {
    const { ctx, mutations } = fakeGithub();

    const result = await call(ctx, "clear_item_field_value", {
      itemId: "PVTI_issue",
      field: "Notes",
      dryRun: true,
    });

    expect(mutations()).toEqual([]);
    expect(result.wouldRun).toEqual([
      {
        mutation: "clearProjectV2ItemFieldValue",
        input: { projectId: "PVT_1", itemId: "PVTI_issue", fieldId: "F_notes" },
        field: "Notes",
        dataType: "TEXT",
      },
    ]);
  });
});

describe("add_item_to_project", () => {
  it("adds by reference and sets fields on the new item", async () => {
    const { ctx, mutations } = fakeGithub();

    const result = await call(ctx, "add_item_to_project", {
      owner: "octo",
      projectNumber: 5,
      issue: "octo/app#42",
      fields: { Status: "todo", Estimate: 5 },
    });

    expect(mutations()).toEqual([
      { name: "addProjectV2ItemById", input: { projectId: "PVT_1", contentId: "I_42" } },
      {
        name: "updateProjectV2ItemFieldValue",
        input: {
          projectId: "PVT_1",
          itemId: "PVTI_new",
          fieldId: "F_status",
          value: { singleSelectOptionId: "o_todo" },
        },
      },
      {
        name: "updateProjectV2ItemFieldValue",
        input: {
          projectId: "PVT_1",
          itemId: "PVTI_new",
          fieldId: "F_estimate",
          value: { number: 5 },
        },
      },
    ]);
    expect(result).toMatchObject({
      success: true,
      itemId: "PVTI_new",
      projectId: "PVT_1",
      content: { id: "I_42", ref: "octo/app#42", title: "Fix login" },
    });
    expect(result.fields.map((f: any) => f.ok)).toEqual([true, true]);
  });

  it("adds by node ID without reading fields", async () => {
    const { ctx, calls, mutations } = fakeGithub();

    await call(ctx, "add_item_to_project", { projectId: "PVT_1", contentId: "PR_7" });

    expect(calls).toHaveLength(1);
    expect(mutations()).toEqual([
      { name: "addProjectV2ItemById", input: { projectId: "PVT_1", contentId: "PR_7" } },
    ]);
  });

  it("does not add anything when a field value does not resolve", async () => {
    const { ctx, mutations } = fakeGithub();

    await expect(
      call(ctx, "add_item_to_project", {
        projectId: "PVT_1",
        issue: "octo/app#42",
        fields: { Status: "Nope" },
      })
    ).rejects.toThrow('Unknown option "Nope"');
    expect(mutations()).toEqual([]);
  });

  it("says the item was added when a later field update fails", async () => {
    const { ctx } = fakeGithub({
      failMutation: (input) => (input.fieldId ? "denied" : undefined),
    });

    await expect(
      call(ctx, "add_item_to_project", {
        projectId: "PVT_1",
        issue: "octo/app#42",
        fields: { Status: "Todo" },
      })
    ).rejects.toThrow("The item was added (itemId PVTI_new), but 1 of 1 field update(s) failed");
  });

  it("dryRun runs no mutation; a bad reference makes no request", async () => {
    const { ctx, calls, mutations } = fakeGithub();

    const result = await call(ctx, "add_item_to_project", {
      projectId: "PVT_1",
      issue: "octo/app#42",
      fields: { Status: "Done" },
      dryRun: true,
    });
    expect(mutations()).toEqual([]);
    expect(result.wouldRun[0]).toEqual({
      mutation: "addProjectV2ItemById",
      input: { projectId: "PVT_1", contentId: "I_42" },
    });
    expect(result.wouldRun[1].input.value).toEqual({ singleSelectOptionId: "o_done" });

    const before = calls.length;
    await expect(
      call(ctx, "add_item_to_project", { projectId: "PVT_1", issue: "not a ref" })
    ).rejects.toThrow("Cannot parse");
    await expect(call(ctx, "add_item_to_project", { issue: "octo/app#42" })).rejects.toThrow(
      "Which project?"
    );
    expect(calls.length).toBe(before);
  });
});

describe("archive_item / unarchive_item", () => {
  it("archives by item ID and unarchives by reference", async () => {
    const { ctx, mutations } = fakeGithub();

    const archived = await call(ctx, "archive_item", { itemId: "PVTI_issue" });
    const restored = await call(ctx, "unarchive_item", {
      projectNumber: 5,
      issue: "octo/app#42",
    });

    expect(archived).toMatchObject({ success: true, itemId: "PVTI_issue", isArchived: true });
    expect(restored).toMatchObject({ success: true, itemId: "PVTI_issue", isArchived: false });
    expect(mutations()).toEqual([
      { name: "archiveProjectV2Item", input: { projectId: "PVT_1", itemId: "PVTI_issue" } },
      { name: "unarchiveProjectV2Item", input: { projectId: "PVT_1", itemId: "PVTI_issue" } },
    ]);
  });

  // Seen live: archiving an archived item (or unarchiving one that is not)
  // returns `{ archiveProjectV2Item: null }` with no error.
  it("reports a no-op when GitHub answers with a null payload", async () => {
    const { ctx } = fakeGithub({
      nullPayload: ["archiveProjectV2Item", "unarchiveProjectV2Item"],
    });

    const again = await call(ctx, "unarchive_item", { itemId: "PVTI_issue" });
    expect(again).toMatchObject({
      success: true,
      changed: false,
      itemId: "PVTI_issue",
      isArchived: false,
    });
    expect(again.message).toContain("already");

    // The fake item is not archived, so a null answer to archive is not a success.
    const odd = await call(ctx, "archive_item", { projectNumber: 5, issue: "octo/app#42" });
    expect(odd).toMatchObject({ success: false, changed: false, isArchived: false });
  });

  it("dryRun runs no mutation", async () => {
    const { ctx, mutations } = fakeGithub();

    const result = await call(ctx, "archive_item", { itemId: "PVTI_issue", dryRun: true });

    expect(mutations()).toEqual([]);
    expect(result.wouldRun).toEqual({
      mutation: "archiveProjectV2Item",
      input: { projectId: "PVT_1", itemId: "PVTI_issue" },
    });
  });
});

describe("delete_item", () => {
  it("without confirm describes what would be deleted and deletes nothing", async () => {
    const { ctx, mutations } = fakeGithub();

    const result = await call(ctx, "delete_item", { projectId: "PVT_1", issue: "octo/app#42" });

    expect(mutations()).toEqual([]);
    expect(result.deleted).toBe(false);
    expect(result.message).toContain("confirm: true");
    expect(result.wouldDelete).toMatchObject({
      itemId: "PVTI_issue",
      projectTitle: "Roadmap",
      type: "ISSUE",
      title: "Fix login",
      ref: "octo/app#42",
    });
    expect(result.consequence).toContain("the issue or pull request itself stays");
  });

  it.each([[false], ["true"], [1]])("treats confirm: %j as not confirmed", async (confirm) => {
    const { ctx, mutations } = fakeGithub();

    const result = await call(ctx, "delete_item", { itemId: "PVTI_draft", confirm });

    expect(mutations()).toEqual([]);
    expect(result.deleted).toBe(false);
    expect(result.consequence).toContain("deleted permanently");
  });

  it("deletes with confirm: true", async () => {
    const { ctx, mutations } = fakeGithub();

    const result = await call(ctx, "delete_item", { itemId: "PVTI_issue", confirm: true });

    expect(result).toMatchObject({ deleted: true, deletedItemId: "PVTI_issue" });
    expect(mutations()).toEqual([
      { name: "deleteProjectV2Item", input: { projectId: "PVT_1", itemId: "PVTI_issue" } },
    ]);
  });

  it("dryRun wins over confirm", async () => {
    const { ctx, mutations } = fakeGithub();

    const result = await call(ctx, "delete_item", {
      itemId: "PVTI_issue",
      confirm: true,
      dryRun: true,
    });

    expect(mutations()).toEqual([]);
    expect(result).toMatchObject({ deleted: false, dryRun: true });
  });
});

describe("move_item", () => {
  it("moves to the top without afterId", async () => {
    const { ctx, mutations } = fakeGithub();

    const result = await call(ctx, "move_item", { itemId: "PVTI_issue" });

    expect(result.position).toBe("top");
    expect(mutations()).toEqual([
      { name: "updateProjectV2ItemPosition", input: { projectId: "PVT_1", itemId: "PVTI_issue" } },
    ]);
  });

  it("moves after another item, given by ID or by reference", async () => {
    const { ctx, mutations } = fakeGithub();

    await call(ctx, "move_item", { itemId: "PVTI_issue", afterId: "PVTI_x" });
    await call(ctx, "move_item", { itemId: "PVTI_issue", afterIssue: "octo/app#43" });

    expect(mutations().map((m) => m.input)).toEqual([
      { projectId: "PVT_1", itemId: "PVTI_issue", afterId: "PVTI_x" },
      { projectId: "PVT_1", itemId: "PVTI_issue", afterId: "PVTI_other" },
    ]);
  });

  it("refuses to place an item after itself; dryRun runs no mutation", async () => {
    const { ctx, mutations } = fakeGithub();

    await expect(
      call(ctx, "move_item", { itemId: "PVTI_issue", afterIssue: "octo/app#42" })
    ).rejects.toThrow("after itself");
    const result = await call(ctx, "move_item", {
      itemId: "PVTI_issue",
      afterId: "PVTI_x",
      dryRun: true,
    });

    expect(mutations()).toEqual([]);
    expect(result.wouldRun.input.afterId).toBe("PVTI_x");
  });

  it("documents that the position is project-global", () => {
    const tool = itemTools.find((t) => t.definition.name === "move_item")!;
    expect(tool.definition.description).toContain("PROJECT-GLOBAL");
  });
});

describe("create_draft_issue", () => {
  it("creates a draft with assignees and field values", async () => {
    const { ctx, mutations } = fakeGithub();

    const result = await call(ctx, "create_draft_issue", {
      owner: "octo",
      projectNumber: 5,
      title: "New idea",
      body: "Details",
      assignees: ["octocat", "@hubot"],
      fields: { Status: "Todo" },
    });

    expect(mutations()).toEqual([
      {
        name: "addProjectV2DraftIssue",
        input: {
          projectId: "PVT_1",
          title: "New idea",
          body: "Details",
          assigneeIds: ["U_octocat", "U_hubot"],
        },
      },
      {
        name: "updateProjectV2ItemFieldValue",
        input: {
          projectId: "PVT_1",
          itemId: "PVTI_newdraft",
          fieldId: "F_status",
          value: { singleSelectOptionId: "o_todo" },
        },
      },
    ]);
    expect(result).toMatchObject({
      success: true,
      itemId: "PVTI_newdraft",
      draftIssueId: "DI_new",
      title: "New idea",
    });
  });

  it("fails before creating when an assignee or the title is missing", async () => {
    const { ctx, mutations } = fakeGithub();

    await expect(
      call(ctx, "create_draft_issue", { projectId: "PVT_1", title: "T", assignees: ["ghost"] })
    ).rejects.toThrow('No user with the login "ghost"');
    await expect(call(ctx, "create_draft_issue", { projectId: "PVT_1" })).rejects.toThrow(
      "Missing required parameter: title"
    );
    expect(mutations()).toEqual([]);
  });

  it("dryRun runs no mutation", async () => {
    const { ctx, mutations } = fakeGithub();

    const result = await call(ctx, "create_draft_issue", {
      projectId: "PVT_1",
      title: "T",
      dryRun: true,
    });

    expect(mutations()).toEqual([]);
    expect(result.wouldRun).toEqual([
      { mutation: "addProjectV2DraftIssue", input: { projectId: "PVT_1", title: "T" } },
    ]);
  });
});

describe("update_draft_issue", () => {
  it("resolves the DraftIssue content ID from the project item ID", async () => {
    const { ctx, calls, mutations } = fakeGithub();

    const result = await call(ctx, "update_draft_issue", {
      itemId: "PVTI_draft",
      title: "Better idea",
      body: "",
    });

    expect(calls[0].variables).toEqual({ id: "PVTI_draft" });
    expect(mutations()).toEqual([
      {
        name: "updateProjectV2DraftIssue",
        input: { draftIssueId: "DI_9", title: "Better idea", body: "" },
      },
    ]);
    expect(result).toMatchObject({
      success: true,
      draftIssueId: "DI_9",
      itemId: "PVTI_draft",
      title: "Better idea",
    });
  });

  it("accepts the DraftIssue ID directly, in either parameter", async () => {
    const { ctx, mutations } = fakeGithub();

    await call(ctx, "update_draft_issue", { draftIssueId: "DI_9", assignees: ["octocat"] });
    await call(ctx, "update_draft_issue", { itemId: "DI_9", assignees: [] });

    expect(mutations().map((m) => m.input)).toEqual([
      { draftIssueId: "DI_9", assigneeIds: ["U_octocat"] },
      { draftIssueId: "DI_9", assigneeIds: [] },
    ]);
  });

  it("refuses an item that is not a draft, and a call with nothing to change", async () => {
    const { ctx, mutations } = fakeGithub();

    await expect(
      call(ctx, "update_draft_issue", { itemId: "PVTI_issue", title: "x" })
    ).rejects.toThrow("Item PVTI_issue is an issue, not a draft issue");
    await expect(call(ctx, "update_draft_issue", { itemId: "PVTI_draft" })).rejects.toThrow(
      "Nothing to update"
    );
    expect(mutations()).toEqual([]);
  });

  it("dryRun runs no mutation", async () => {
    const { ctx, mutations } = fakeGithub();

    const result = await call(ctx, "update_draft_issue", {
      itemId: "PVTI_draft",
      title: "x",
      dryRun: true,
    });

    expect(mutations()).toEqual([]);
    expect(result.wouldRun).toEqual({
      mutation: "updateProjectV2DraftIssue",
      input: { draftIssueId: "DI_9", title: "x" },
    });
  });
});

describe("convert_draft_to_issue", () => {
  it("converts with the project item ID and the repository ID", async () => {
    const { ctx, mutations } = fakeGithub();

    const result = await call(ctx, "convert_draft_to_issue", {
      itemId: "PVTI_draft",
      repository: "octo/app",
    });

    expect(mutations()).toEqual([
      {
        name: "convertProjectV2DraftIssueItemToIssue",
        input: { itemId: "PVTI_draft", repositoryId: "R_1" },
      },
    ]);
    expect(result).toMatchObject({
      success: true,
      repository: "octo/app",
      issue: { number: 100 },
    });
  });

  it("finds the project item from a DraftIssue ID", async () => {
    const { ctx, mutations } = fakeGithub();

    await call(ctx, "convert_draft_to_issue", { draftIssueId: "DI_9", repository: "octo/app" });

    expect(mutations()[0].input.itemId).toBe("PVTI_draft");
  });

  it("validates the repository and the item type; dryRun runs no mutation", async () => {
    const { ctx, mutations } = fakeGithub();

    await expect(
      call(ctx, "convert_draft_to_issue", { itemId: "PVTI_draft", repository: "app" })
    ).rejects.toThrow('"repository" must be owner/repo');
    await expect(
      call(ctx, "convert_draft_to_issue", { itemId: "PVTI_issue", repository: "octo/app" })
    ).rejects.toThrow("not a draft issue");
    const result = await call(ctx, "convert_draft_to_issue", {
      itemId: "PVTI_draft",
      repository: "octo/app",
      dryRun: true,
    });

    expect(mutations()).toEqual([]);
    expect(result.wouldRun).toEqual({
      mutation: "convertProjectV2DraftIssueItemToIssue",
      input: { itemId: "PVTI_draft", repositoryId: "R_1" },
    });
  });
});
