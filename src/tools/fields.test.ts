import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "fs";
import os from "os";
import {
  fieldTools,
  fieldSnapshotDir,
  planOptionChanges,
  resolveProjectRef,
  type FieldOption,
} from "./fields.js";
import type { GraphQLFn } from "../lib/graphql.js";
import { restoreVerification } from "../lib/verify-restore.js";
import type { ToolContext } from "./registry.js";

vi.mock("fs");
vi.mock("os");

const mockFs = vi.mocked(fs);
const mockOs = vi.mocked(os);

beforeEach(() => {
  vi.resetAllMocks();
  // No real waiting between restore retries.
  restoreVerification.delayMs = 0;
  restoreVerification.retries = 2;
  mockOs.homedir.mockReturnValue("/home/test");
});

// ---------------------------------------------------------------------------
// A fake GitHub: routes each query to a handler by a substring of its text.
// ---------------------------------------------------------------------------

type Call = { query: string; variables: any };
type Route = [match: string, respond: (variables: any, calls: Call[]) => unknown];

function fakeGithub(routes: Route[]) {
  const calls: Call[] = [];
  const graphql = vi.fn(async (query: string, variables: any) => {
    calls.push({ query, variables });
    const route = routes.find(([match]) => query.includes(match));
    if (!route) throw new Error(`Unexpected query: ${query}`);
    return route[1](variables, calls);
  });
  const isMutation = (query: string) => /^\s*mutation/.test(query);
  return {
    ctx: { graphql: graphql as unknown as GraphQLFn } as unknown as ToolContext,
    calls,
    mutations: () => calls.filter((c) => isMutation(c.query)),
    /** Calls whose query contains `match`. */
    callsTo: (match: string) => calls.filter((c) => c.query.includes(match)),
  };
}

async function call(name: string, args: Record<string, unknown>, ctx: ToolContext) {
  const tool = fieldTools.find((t) => t.definition.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  const result = await tool.handler(args, ctx);
  return JSON.parse(result.content[0].text);
}

const PROJECT_ID = "PVT_project";
const STATUS_ID = "PVTSSF_status";

const STATUS_OPTIONS: FieldOption[] = [
  { id: "o-todo", name: "Todo", color: "GREEN", description: "Not started" },
  { id: "o-doing", name: "In Progress", color: "YELLOW", description: "" },
  { id: "o-done", name: "Done", color: "PURPLE", description: "Finished" },
];

function fieldsResponse(extra: any[] = []) {
  return {
    node: {
      id: PROJECT_ID,
      title: "Roadmap",
      number: 7,
      url: "https://github.com/orgs/acme/projects/7",
      fields: {
        nodes: [
          { __typename: "ProjectV2Field", id: "PVTF_title", name: "Title", dataType: "TITLE" },
          {
            __typename: "ProjectV2SingleSelectField",
            id: STATUS_ID,
            name: "Status",
            dataType: "SINGLE_SELECT",
            options: STATUS_OPTIONS,
          },
          { __typename: "ProjectV2Field", id: "PVTF_notes", name: "Notes", dataType: "TEXT" },
          ...extra,
        ],
      },
    },
  };
}

/** Items page: `values` maps item id -> option (single) or options (multi), by {id, name}. */
function itemsResponse(
  values: Record<string, { id: string; name: string } | Array<{ id: string; name: string }> | null>,
) {
  return {
    node: {
      items: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: Object.entries(values).map(([id, value], i) => ({
          id,
          content: { __typename: "Issue", number: i + 1 },
          fieldValueByName:
            value == null
              ? null
              : Array.isArray(value)
                ? { __typename: "ProjectV2ItemFieldMultiSelectValue", options: value }
                : {
                    __typename: "ProjectV2ItemFieldSingleSelectValue",
                    name: value.name,
                    optionId: value.id,
                  },
        })),
      },
    },
  };
}

const TODO = { id: "o-todo", name: "Todo" };
const DOING = { id: "o-doing", name: "In Progress" };
const DONE = { id: "o-done", name: "Done" };

/** The field as the update mutation would return it, echoing the input options. */
function echoUpdate(ids: "keep" | "regenerate" = "keep") {
  return (variables: any) => {
    const input = variables.input;
    const options = input.singleSelectOptions ?? input.multiSelectOptions;
    return {
      updateProjectV2Field: {
        projectV2Field: {
          __typename: "ProjectV2SingleSelectField",
          id: input.fieldId,
          name: input.name ?? "Status",
          dataType: "SINGLE_SELECT",
          ...(options
            ? {
                options: options.map((o: any, i: number) => ({
                  ...o,
                  id: ids === "keep" && o.id ? o.id : `new-${i}`,
                })),
              }
            : { options: STATUS_OPTIONS }),
        },
      },
    };
  };
}

const ITEM_VALUE_OK: Route = [
  "updateProjectV2ItemFieldValue",
  () => ({ updateProjectV2ItemFieldValue: { projectV2Item: { id: "x" } } }),
];

const VERIFY = "nodes(ids: $ids)";

/**
 * The read that verifies a restore, answered the way GitHub does when every
 * write landed: each item holds the option(s) of the last accepted
 * `updateProjectV2ItemFieldValue` for it. `names` maps option ID to name.
 * `lost(itemId, read)` says a value did not stick (`read` counts from 1).
 * Must come before any "fieldValueByName" route: this query contains that too.
 */
function verifyRoute(
  names: Record<string, string>,
  lost: (itemId: string, read: number) => boolean = () => false,
): Route {
  let reads = 0;
  return [
    VERIFY,
    (variables, calls) => {
      reads += 1;
      const written = new Map<string, any>();
      for (const c of calls) {
        if (c.query.includes("updateProjectV2ItemFieldValue")) {
          written.set(c.variables.input.itemId, c.variables.input.value);
        }
      }
      return {
        nodes: (variables.ids as string[]).map((id) => {
          const value = written.get(id);
          if (!value || lost(id, reads)) return { id, fieldValueByName: null };
          return {
            id,
            fieldValueByName: value.multiSelectOptionIds
              ? {
                  __typename: "ProjectV2ItemFieldMultiSelectValue",
                  options: value.multiSelectOptionIds.map((o: string) => ({ id: o, name: names[o] })),
                }
              : {
                  __typename: "ProjectV2ItemFieldSingleSelectValue",
                  optionId: value.singleSelectOptionId,
                  name: names[value.singleSelectOptionId],
                },
          };
        }),
      };
    },
  ];
}

const STATUS_NAMES = { "o-todo": "Todo", "o-doing": "In Progress", "o-done": "Done" };

// ---------------------------------------------------------------------------

describe("resolveProjectRef", () => {
  it("uses projectId as given, without a lookup", async () => {
    const gh = fakeGithub([]);
    await expect(resolveProjectRef(gh.ctx.graphql, { projectId: " PVT_1 " })).resolves.toBe("PVT_1");
    expect(gh.calls).toHaveLength(0);
  });

  it.each(["User", "Organization"])(
    "looks up owner + projectNumber for a %s owner",
    async () => {
      const gh = fakeGithub([
        ["repositoryOwner(login: $owner)", () => ({ repositoryOwner: { projectV2: { id: "PVT_9" } } })],
      ]);
      await expect(
        resolveProjectRef(gh.ctx.graphql, { owner: "acme", projectNumber: 7 }),
      ).resolves.toBe("PVT_9");
      expect(gh.calls[0].variables).toEqual({ owner: "acme", number: 7 });
      // One query with both `... on User` and `... on Organization` branches.
      expect(gh.calls[0].query).toContain("... on User");
      expect(gh.calls[0].query).toContain("... on Organization");
    },
  );

  it("throws when the project cannot be identified", async () => {
    const gh = fakeGithub([]);
    await expect(resolveProjectRef(gh.ctx.graphql, { owner: "acme" })).rejects.toThrow(
      "pass projectId, or owner + projectNumber",
    );
    await expect(
      resolveProjectRef(gh.ctx.graphql, { owner: "acme", projectNumber: 1.5 }),
    ).rejects.toThrow("Cannot identify the project");
  });

  it("reports a missing project clearly", async () => {
    const gh = fakeGithub([["repositoryOwner", () => ({ repositoryOwner: null })]]);
    await expect(
      resolveProjectRef(gh.ctx.graphql, { owner: "nobody", projectNumber: 3 }),
    ).rejects.toThrow('Project #3 not found for owner "nobody"');
  });
});

describe("create_project_field", () => {
  const created = (variables: any) => ({
    createProjectV2Field: {
      projectV2Field: {
        __typename: "ProjectV2Field",
        id: "PVTF_new",
        name: variables.input.name,
        dataType: variables.input.dataType,
      },
    },
  });

  it.each(["TEXT", "NUMBER", "DATE"])("creates a %s field", async (dataType) => {
    const gh = fakeGithub([["createProjectV2Field", created]]);
    const result = await call(
      "create_project_field",
      { projectId: PROJECT_ID, name: "Estimate", dataType: dataType.toLowerCase() },
      gh.ctx,
    );
    expect(gh.calls).toHaveLength(1);
    expect(gh.calls[0].query).toContain("mutation($input: CreateProjectV2FieldInput!)");
    expect(gh.calls[0].variables).toEqual({
      input: { projectId: PROJECT_ID, name: "Estimate", dataType },
    });
    expect(result).toEqual({ id: "PVTF_new", name: "Estimate", dataType });
  });

  it("creates a single-select field, defaulting color and description", async () => {
    const gh = fakeGithub([
      ["repositoryOwner", () => ({ repositoryOwner: { projectV2: { id: PROJECT_ID } } })],
      [
        "createProjectV2Field",
        (v) => ({
          createProjectV2Field: {
            projectV2Field: {
              __typename: "ProjectV2SingleSelectField",
              id: "PVTSSF_new",
              name: "Priority",
              dataType: "SINGLE_SELECT",
              options: v.input.singleSelectOptions.map((o: any, i: number) => ({ ...o, id: `p${i}` })),
            },
          },
        }),
      ],
    ]);
    const result = await call(
      "create_project_field",
      {
        owner: "acme",
        projectNumber: 7,
        name: "Priority",
        dataType: "SINGLE_SELECT",
        options: [{ name: "High", color: "red", description: "Now" }, { name: "Low" }],
      },
      gh.ctx,
    );
    expect(gh.mutations()[0].variables.input).toEqual({
      projectId: PROJECT_ID,
      name: "Priority",
      dataType: "SINGLE_SELECT",
      singleSelectOptions: [
        { name: "High", color: "RED", description: "Now" },
        { name: "Low", color: "GRAY", description: "" },
      ],
    });
    expect(result.options.map((o: any) => o.id)).toEqual(["p0", "p1"]);
  });

  it("sends multiSelectOptions for a multi-select field", async () => {
    const gh = fakeGithub([
      [
        "createProjectV2Field",
        () => ({
          createProjectV2Field: {
            projectV2Field: {
              __typename: "ProjectV2MultiSelectField",
              id: "PVTMSF_new",
              name: "Areas",
              dataType: "MULTI_SELECT",
              multiSelectOptions: [{ id: "a", name: "API", color: "BLUE", description: "" }],
            },
          },
        }),
      ],
    ]);
    const result = await call(
      "create_project_field",
      { projectId: PROJECT_ID, name: "Areas", dataType: "MULTI_SELECT", options: [{ name: "API", color: "BLUE" }] },
      gh.ctx,
    );
    const input = gh.calls[0].variables.input;
    expect(input.multiSelectOptions).toEqual([{ name: "API", color: "BLUE", description: "" }]);
    expect(input).not.toHaveProperty("singleSelectOptions");
    expect(result.options).toEqual([{ id: "a", name: "API", color: "BLUE", description: "" }]);
  });

  it("points to create_iteration_field for ITERATION, without calling GitHub", async () => {
    const gh = fakeGithub([]);
    await expect(
      call("create_project_field", { projectId: PROJECT_ID, name: "Sprint", dataType: "ITERATION" }, gh.ctx),
    ).rejects.toThrow("create_iteration_field");
    expect(gh.calls).toHaveLength(0);
  });

  it("validates before calling GitHub", async () => {
    const gh = fakeGithub([]);
    const base = { projectId: PROJECT_ID, name: "X" };
    await expect(call("create_project_field", { ...base, dataType: "BOOLEAN" }, gh.ctx)).rejects.toThrow(
      "Invalid dataType 'BOOLEAN'",
    );
    await expect(call("create_project_field", { ...base, dataType: "SINGLE_SELECT" }, gh.ctx)).rejects.toThrow(
      "at least one entry in 'options'",
    );
    await expect(
      call("create_project_field", { ...base, dataType: "TEXT", options: [{ name: "a" }] }, gh.ctx),
    ).rejects.toThrow("only applies to SINGLE_SELECT and MULTI_SELECT");
    await expect(
      call("create_project_field", { ...base, dataType: "SINGLE_SELECT", options: [{ name: "a", color: "TEAL" }] }, gh.ctx),
    ).rejects.toThrow("Invalid color 'TEAL'");
    await expect(
      call("create_project_field", { ...base, dataType: "SINGLE_SELECT", options: [{ name: "a" }, { name: "a" }] }, gh.ctx),
    ).rejects.toThrow("Option names must be unique");
    await expect(call("create_project_field", { projectId: PROJECT_ID, dataType: "TEXT" }, gh.ctx)).rejects.toThrow(
      "Missing required parameter: 'name'",
    );
    expect(gh.calls).toHaveLength(0);
  });
});

describe("planOptionChanges", () => {
  it("classifies kept, renamed, updated, added and removed options", () => {
    const plan = planOptionChanges(STATUS_OPTIONS, {
      add: [{ name: "Blocked", color: "red" }],
      update: [
        { option: "in progress", name: "Doing" },
        { option: "o-done", color: "GREEN", description: "Shipped" },
      ],
      remove: [],
    });
    expect(plan.kept).toEqual([{ id: "o-todo", name: "Todo" }]);
    expect(plan.renamed).toEqual([{ id: "o-doing", from: "In Progress", to: "Doing" }]);
    expect(plan.updated).toEqual([
      {
        id: "o-done",
        name: "Done",
        color: { from: "PURPLE", to: "GREEN" },
        description: { from: "Finished", to: "Shipped" },
      },
    ]);
    expect(plan.added).toEqual([{ name: "Blocked", color: "RED", description: "" }]);
    expect(plan.removed).toEqual([]);
    expect(plan.reordered).toBe(false);
    // Existing options keep their IDs; the new one has none.
    expect(plan.options).toEqual([
      { id: "o-todo", name: "Todo", color: "GREEN", description: "Not started" },
      { id: "o-doing", name: "Doing", color: "YELLOW", description: "" },
      { id: "o-done", name: "Done", color: "GREEN", description: "Shipped" },
      { name: "Blocked", color: "RED", description: "" },
    ]);
    expect([...plan.finalNameByOldId]).toEqual([
      ["o-todo", "Todo"],
      ["o-doing", "Doing"],
      ["o-done", "Done"],
    ]);
    expect(plan.hasChanges).toBe(true);
  });

  it("removes options and leaves them out of the ID map", () => {
    const plan = planOptionChanges(STATUS_OPTIONS, { remove: ["Done", "o-done"] });
    expect(plan.removed).toEqual([{ id: "o-done", name: "Done" }]);
    expect(plan.options.map((o) => o.id)).toEqual(["o-todo", "o-doing"]);
    expect(plan.finalNameByOldId.has("o-done")).toBe(false);
  });

  it("reorders, placing listed options first and the rest in their current order", () => {
    const plan = planOptionChanges(STATUS_OPTIONS, {
      add: [{ name: "Blocked" }],
      order: ["Blocked", "o-done"],
    });
    expect(plan.orderBefore).toEqual(["Todo", "In Progress", "Done"]);
    expect(plan.orderAfter).toEqual(["Blocked", "Done", "Todo", "In Progress"]);
    expect(plan.reordered).toBe(true);
    expect(plan.kept).toHaveLength(3);
  });

  it("accepts a renamed option's new name in the order", () => {
    const plan = planOptionChanges(STATUS_OPTIONS, {
      update: [{ option: "Todo", name: "Backlog" }],
      order: ["Done", "Backlog"],
    });
    expect(plan.orderAfter).toEqual(["Done", "Backlog", "In Progress"]);
  });

  it("reports no changes when the result equals the current options", () => {
    const plan = planOptionChanges(STATUS_OPTIONS, {
      update: [{ option: "Todo", color: "GREEN" }],
      order: ["Todo", "In Progress", "Done"],
    });
    expect(plan.hasChanges).toBe(false);
  });

  it("refuses anything ambiguous", () => {
    expect(() => planOptionChanges(STATUS_OPTIONS, { remove: ["Nope"] })).toThrow(
      "removeOptions: no option 'Nope'. Options: 'Todo', 'In Progress', 'Done'",
    );
    expect(() =>
      planOptionChanges(STATUS_OPTIONS, { update: [{ option: "Todo", name: "Done" }] }),
    ).toThrow("would leave duplicates: 'Done'");
    expect(() => planOptionChanges(STATUS_OPTIONS, { add: [{ name: "Todo" }] })).toThrow(
      "would leave duplicates: 'Todo'",
    );
    expect(() =>
      planOptionChanges(STATUS_OPTIONS, { remove: ["Todo"], update: [{ option: "Todo", color: "RED" }] }),
    ).toThrow("both removeOptions and updateOptions");
    expect(() =>
      planOptionChanges(STATUS_OPTIONS, { remove: ["Todo", "In Progress", "Done"] }),
    ).toThrow("needs at least one option");
    expect(() => planOptionChanges(STATUS_OPTIONS, { order: ["Todo", "o-todo"] })).toThrow(
      "optionOrder lists 'Todo' more than once",
    );
    expect(() =>
      planOptionChanges(
        [...STATUS_OPTIONS, { id: "o-dup", name: "Todo", color: "GRAY", description: "" }],
        { remove: ["Todo"] },
      ),
    ).toThrow("more than one option is named 'Todo'; use the option ID");
  });
});

describe("update_project_field", () => {
  const VALUES = { i1: TODO, i2: DOING, i3: DOING, i4: DONE, i5: null };

  it("dryRun reports the option diff and item counts, and changes nothing", async () => {
    const gh = fakeGithub([
      ["fields(first: 100)", () => fieldsResponse()],
      ["fieldValueByName", () => itemsResponse(VALUES)],
    ]);
    const result = await call(
      "update_project_field",
      {
        projectId: PROJECT_ID,
        fieldName: "status",
        addOptions: [{ name: "Blocked", color: "RED" }],
        updateOptions: [{ option: "In Progress", name: "Doing" }],
        removeOptions: ["Done"],
        dryRun: true,
      },
      gh.ctx,
    );

    expect(gh.mutations()).toHaveLength(0);
    expect(mockFs.writeFileSync).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      dryRun: true,
      field: { id: STATUS_ID, name: "Status", dataType: "SINGLE_SELECT" },
      rename: null,
      options: {
        kept: [{ id: "o-todo", name: "Todo", items: 1 }],
        renamed: [{ id: "o-doing", from: "In Progress", to: "Doing", items: 2 }],
        updated: [],
        added: [{ name: "Blocked", color: "RED", description: "" }],
        removed: [{ id: "o-done", name: "Done", items: 1 }],
        reordered: false,
        orderBefore: ["Todo", "In Progress", "Done"],
        orderAfter: ["Todo", "Doing", "Blocked"],
      },
      items: {
        withValue: 4,
        byOption: { Todo: 1, "In Progress": 2, Done: 1 },
        wouldKeepValue: 3,
        wouldLoseAnOption: 1,
        wouldBeLeftEmpty: 1,
      },
    });
  });

  it("reads archived items too, and pages through them", async () => {
    let page = 0;
    const gh = fakeGithub([
      ["fields(first: 100)", () => fieldsResponse()],
      [
        "fieldValueByName",
        () => {
          page++;
          const response = itemsResponse(page === 1 ? { i1: TODO } : { i2: DONE });
          response.node.items.pageInfo =
            page === 1 ? { hasNextPage: true, endCursor: "c1" as any } : { hasNextPage: false, endCursor: null };
          return response;
        },
      ],
    ]);
    const result = await call(
      "update_project_field",
      { projectId: PROJECT_ID, fieldId: STATUS_ID, addOptions: [{ name: "Blocked" }], dryRun: true },
      gh.ctx,
    );
    const reads = gh.callsTo("fieldValueByName");
    expect(reads).toHaveLength(2);
    expect(reads[0].query).toContain("archivedStates: [ARCHIVED, NOT_ARCHIVED]");
    expect(reads[0].variables).toMatchObject({ projectId: PROJECT_ID, fieldName: "Status", after: null });
    expect(reads[1].variables.after).toBe("c1");
    expect(result.items.byOption).toEqual({ Todo: 1, Done: 1 });
  });

  it("sends existing options with their IDs and restores nothing when values survive", async () => {
    let reads = 0;
    const gh = fakeGithub([
      ["fields(first: 100)", () => fieldsResponse()],
      [
        "fieldValueByName",
        () =>
          // After the mutation the renamed option reads back under its new name.
          ++reads === 1
            ? itemsResponse(VALUES)
            : itemsResponse({ ...VALUES, i2: { id: "o-doing", name: "Doing" }, i3: { id: "o-doing", name: "Doing" } }),
      ],
      ["updateProjectV2Field(", echoUpdate("keep")],
      ITEM_VALUE_OK,
    ]);
    const result = await call(
      "update_project_field",
      {
        projectId: PROJECT_ID,
        fieldName: "Status",
        addOptions: [{ name: "Blocked", color: "RED" }],
        updateOptions: [{ option: "In Progress", name: "Doing" }],
      },
      gh.ctx,
    );

    const mutations = gh.mutations();
    expect(mutations).toHaveLength(1);
    expect(mutations[0].query).toContain("mutation($input: UpdateProjectV2FieldInput!)");
    expect(mutations[0].variables).toEqual({
      input: {
        fieldId: STATUS_ID,
        singleSelectOptions: [
          { id: "o-todo", name: "Todo", color: "GREEN", description: "Not started" },
          { id: "o-doing", name: "Doing", color: "YELLOW", description: "" },
          { id: "o-done", name: "Done", color: "PURPLE", description: "Finished" },
          { name: "Blocked", color: "RED", description: "" },
        ],
      },
    });

    expect(result.optionIdsPreserved).toBe(true);
    expect(result.values).toEqual({
      snapshotted: 4,
      intact: 4,
      wiped: 0,
      restored: 0,
      verified: 0,
      retried: 0,
      restoredViaUnarchive: 0,
      restoredByOption: {},
      failed: [],
      clearedByRemoval: 0,
    });
    expect(result.field.options).toHaveLength(4);

    // The snapshot is on disk before the mutation runs.
    expect(mockFs.writeFileSync).toHaveBeenCalledTimes(1);
    expect(mockFs.writeFileSync.mock.invocationCallOrder[0]).toBeLessThan(
      (gh.ctx.graphql as any).mock.invocationCallOrder[gh.calls.indexOf(mutations[0])],
    );
    const [file, body] = mockFs.writeFileSync.mock.calls[0];
    expect(String(file)).toContain("/home/test/.config/github-projects-mcp/field-snapshots/PVT_project-PVTSSF_status-");
    expect(result.snapshotPath).toBe(file);
    const snapshot = JSON.parse(String(body));
    expect(snapshot).toMatchObject({
      version: 1,
      kind: "select_field_options",
      operation: "update_project_field",
      projectId: PROJECT_ID,
      fieldId: STATUS_ID,
      fieldName: "Status",
      optionsBefore: STATUS_OPTIONS,
      clearedByRemoval: [],
    });
    // Keyed by option name, already remapped for the rename.
    expect(snapshot.assignments).toEqual([
      { itemId: "i1", label: "Issue #1", optionNames: ["Todo"] },
      { itemId: "i2", label: "Issue #2", optionNames: ["Doing"], originalOptionNames: ["In Progress"] },
      { itemId: "i3", label: "Issue #3", optionNames: ["Doing"], originalOptionNames: ["In Progress"] },
      { itemId: "i4", label: "Issue #4", optionNames: ["Done"] },
    ]);
  });

  it("restores every value when the update regenerates option IDs and wipes them", async () => {
    let reads = 0;
    const gh = fakeGithub([
      ["fields(first: 100)", () => fieldsResponse()],
      verifyRoute({ "new-0": "Todo", "new-1": "Doing", "new-2": "Done" }),
      [
        "fieldValueByName",
        () => (++reads === 1 ? itemsResponse(VALUES) : itemsResponse({ i1: null, i2: null, i3: null, i4: null, i5: null })),
      ],
      ["updateProjectV2Field(", echoUpdate("regenerate")],
      ITEM_VALUE_OK,
    ]);
    const result = await call(
      "update_project_field",
      { projectId: PROJECT_ID, fieldName: "Status", updateOptions: [{ option: "In Progress", name: "Doing" }] },
      gh.ctx,
    );

    expect(result.optionIdsPreserved).toBe(false);
    expect(result.values).toMatchObject({
      snapshotted: 4,
      intact: 0,
      wiped: 4,
      restored: 4,
      verified: 4,
      retried: 0,
      restoredByOption: { Todo: 1, Doing: 2, Done: 1 },
      failed: [],
    });
    // One read verifies the four restores, by item ID and under the field's name.
    expect(gh.callsTo(VERIFY).map((c) => c.variables)).toEqual([
      { ids: ["i1", "i2", "i3", "i4"], fieldName: "Status" },
    ]);
    expect(gh.calls[gh.calls.length - 1].query).toContain(VERIFY);

    const restores = gh.callsTo("updateProjectV2ItemFieldValue");
    expect(restores.map((c) => c.variables.input)).toEqual([
      { projectId: PROJECT_ID, itemId: "i1", fieldId: STATUS_ID, value: { singleSelectOptionId: "new-0" } },
      // Items on the renamed option land on its fresh ID.
      { projectId: PROJECT_ID, itemId: "i2", fieldId: STATUS_ID, value: { singleSelectOptionId: "new-1" } },
      { projectId: PROJECT_ID, itemId: "i3", fieldId: STATUS_ID, value: { singleSelectOptionId: "new-1" } },
      { projectId: PROJECT_ID, itemId: "i4", fieldId: STATUS_ID, value: { singleSelectOptionId: "new-2" } },
    ]);
  });

  it("restores only the items that lost their value, and reports failures", async () => {
    let reads = 0;
    const gh = fakeGithub([
      ["fields(first: 100)", () => fieldsResponse()],
      verifyRoute(STATUS_NAMES),
      [
        "fieldValueByName",
        () => (++reads === 1 ? itemsResponse(VALUES) : itemsResponse({ ...VALUES, i1: null, i4: null })),
      ],
      ["updateProjectV2Field(", echoUpdate("keep")],
      [
        "updateProjectV2ItemFieldValue",
        (v) => {
          if (v.input.itemId === "i4") throw new Error("boom");
          return { updateProjectV2ItemFieldValue: { projectV2Item: { id: "x" } } };
        },
      ],
    ]);
    const result = await call(
      "update_project_field",
      { projectId: PROJECT_ID, fieldName: "Status", addOptions: [{ name: "Blocked" }] },
      gh.ctx,
    );
    expect(gh.callsTo("updateProjectV2ItemFieldValue").map((c) => c.variables.input.itemId)).toEqual(["i1", "i4"]);
    expect(result.values).toMatchObject({
      intact: 2,
      wiped: 2,
      restored: 1,
      verified: 1,
      retried: 0,
      restoredByOption: { Todo: 1 },
      failed: [{ itemId: "i4", label: "Issue #4", optionNames: ["Done"], reason: "boom" }],
    });
    // Only the accepted write is verified; the refused one is not retried.
    expect(gh.callsTo(VERIFY).map((c) => c.variables.ids)).toEqual([["i1"]]);
  });

  // Seen live: GitHub rejects a field update on an archived item, so the
  // restore has to take the item out of the archive for one write.
  it("restores an archived item by unarchiving it, setting the value and archiving it again", async () => {
    let reads = 0;
    let i1Archived = true;
    const gh = fakeGithub([
      ["fields(first: 100)", () => fieldsResponse()],
      verifyRoute(STATUS_NAMES),
      [
        "fieldValueByName",
        () => (++reads === 1 ? itemsResponse(VALUES) : itemsResponse({ ...VALUES, i1: null, i4: null })),
      ],
      ["updateProjectV2Field(", echoUpdate("keep")],
      [
        "updateProjectV2ItemFieldValue",
        (v) => {
          if (v.input.itemId === "i1" && i1Archived) {
            throw new Error("The item is archived and cannot be updated");
          }
          return { updateProjectV2ItemFieldValue: { projectV2Item: { id: "x" } } };
        },
      ],
      ["unarchiveProjectV2Item", () => ((i1Archived = false), { unarchiveProjectV2Item: { item: { id: "i1" } } })],
      ["archiveProjectV2Item", () => ((i1Archived = true), { archiveProjectV2Item: { item: { id: "i1" } } })],
    ]);
    const result = await call(
      "update_project_field",
      { projectId: PROJECT_ID, fieldName: "Status", addOptions: [{ name: "Blocked" }] },
      gh.ctx,
    );

    expect(result.values).toMatchObject({
      wiped: 2,
      restored: 2,
      verified: 2,
      retried: 0,
      restoredViaUnarchive: 1,
      failed: [],
    });
    expect(i1Archived).toBe(true);
    const item = { projectId: PROJECT_ID, itemId: "i1" };
    const value = { ...item, fieldId: STATUS_ID, value: { singleSelectOptionId: "o-todo" } };
    expect(
      gh.mutations().filter((c) => c.variables.input.itemId === "i1").map((c) => c.variables.input),
    ).toEqual([value, item, value, item]);
  });

  it("verifies its own restore: a restored value that did not stick is written again", async () => {
    let reads = 0;
    const gh = fakeGithub([
      ["fields(first: 100)", () => fieldsResponse()],
      verifyRoute(STATUS_NAMES, (itemId, read) => itemId === "i4" && read === 1),
      [
        "fieldValueByName",
        () => (++reads === 1 ? itemsResponse(VALUES) : itemsResponse({ ...VALUES, i1: null, i4: null })),
      ],
      ["updateProjectV2Field(", echoUpdate("keep")],
      ITEM_VALUE_OK,
    ]);
    const result = await call(
      "update_project_field",
      { projectId: PROJECT_ID, fieldName: "Status", addOptions: [{ name: "Blocked" }] },
      gh.ctx,
    );
    expect(gh.callsTo("updateProjectV2ItemFieldValue").map((c) => c.variables.input.itemId)).toEqual(["i1", "i4", "i4"]);
    expect(gh.callsTo(VERIFY).map((c) => c.variables.ids)).toEqual([["i1", "i4"], ["i4"]]);
    expect(result.values).toMatchObject({ wiped: 2, restored: 2, verified: 2, retried: 1, failed: [] });
  });

  it("reports a restored value still missing after the retries, with the snapshot to replay", async () => {
    let reads = 0;
    const gh = fakeGithub([
      ["fields(first: 100)", () => fieldsResponse()],
      verifyRoute(STATUS_NAMES, (itemId) => itemId === "i4"),
      [
        "fieldValueByName",
        () => (++reads === 1 ? itemsResponse(VALUES) : itemsResponse({ ...VALUES, i1: null, i4: null })),
      ],
      ["updateProjectV2Field(", echoUpdate("keep")],
      ITEM_VALUE_OK,
    ]);
    const result = await call(
      "update_project_field",
      { projectId: PROJECT_ID, fieldName: "Status", addOptions: [{ name: "Blocked" }] },
      gh.ctx,
    );
    expect(gh.callsTo("updateProjectV2ItemFieldValue").map((c) => c.variables.input.itemId)).toEqual(["i1", "i4", "i4", "i4"]);
    expect(result.values).toMatchObject({ wiped: 2, restored: 1, verified: 1, retried: 1, restoredByOption: { Todo: 1 } });
    expect(result.values.failed).toEqual([
      {
        itemId: "i4",
        label: "Issue #4",
        optionNames: ["Done"],
        reason:
          "The value is not on the item after 2 retries (every write was accepted by the API). " +
          `Run restore_field_snapshot with ${result.snapshotPath}`,
      },
    ]);
  });

  it("reports an archived item it could not put back in the archive", async () => {
    let reads = 0;
    let attempts = 0;
    const gh = fakeGithub([
      ["fields(first: 100)", () => fieldsResponse()],
      [
        "fieldValueByName",
        () => (++reads === 1 ? itemsResponse(VALUES) : itemsResponse({ ...VALUES, i1: null })),
      ],
      ["updateProjectV2Field(", echoUpdate("keep")],
      [
        "updateProjectV2ItemFieldValue",
        () => {
          if (++attempts === 1) throw new Error("The item is archived and cannot be updated");
          return { updateProjectV2ItemFieldValue: { projectV2Item: { id: "x" } } };
        },
      ],
      ["unarchiveProjectV2Item", () => ({ unarchiveProjectV2Item: { item: { id: "i1" } } })],
      ["archiveProjectV2Item", () => { throw new Error("nope"); }],
    ]);
    const result = await call(
      "update_project_field",
      { projectId: PROJECT_ID, fieldName: "Status", addOptions: [{ name: "Blocked" }] },
      gh.ctx,
    );
    expect(result.values.restored).toBe(0);
    expect(result.values.failed).toHaveLength(1);
    expect(result.values.failed[0].reason).toContain("The value was set");
    expect(result.values.failed[0].reason).toContain("could not be archived again: nope");
  });

  it("refuses to remove an option items hold unless confirmRemoval is given", async () => {
    const routes: Route[] = [
      ["fields(first: 100)", () => fieldsResponse()],
      ["fieldValueByName", () => itemsResponse(VALUES)],
      ["updateProjectV2Field(", echoUpdate("keep")],
      ITEM_VALUE_OK,
    ];
    const gh = fakeGithub(routes);
    await expect(
      call("update_project_field", { projectId: PROJECT_ID, fieldName: "Status", removeOptions: ["In Progress"] }, gh.ctx),
    ).rejects.toThrow(
      "Removing 'In Progress' (2 items) would clear that value from 2 items. Move those items to another option first, or pass confirmRemoval: true",
    );
    expect(gh.mutations()).toHaveLength(0);
    expect(mockFs.writeFileSync).not.toHaveBeenCalled();

    let reads = 0;
    const gh2 = fakeGithub([
      routes[0],
      ["fieldValueByName", () => (++reads === 1 ? itemsResponse(VALUES) : itemsResponse({ ...VALUES, i2: null, i3: null }))],
      routes[2],
      ITEM_VALUE_OK,
    ]);
    const result = await call(
      "update_project_field",
      { projectId: PROJECT_ID, fieldName: "Status", removeOptions: ["In Progress"], confirmRemoval: true },
      gh2.ctx,
    );
    expect(gh2.mutations()).toHaveLength(1);
    expect(gh2.mutations()[0].variables.input.singleSelectOptions.map((o: any) => o.id)).toEqual(["o-todo", "o-done"]);
    expect(result.values).toMatchObject({ snapshotted: 4, intact: 2, wiped: 0, restored: 0, clearedByRemoval: 2 });
    // The cleared values stay on record in the snapshot, outside the replayable list.
    const snapshot = JSON.parse(String(mockFs.writeFileSync.mock.calls[0][1]));
    expect(snapshot.clearedByRemoval.map((e: any) => e.itemId)).toEqual(["i2", "i3"]);
    expect(snapshot.clearedByRemoval[0].originalOptionNames).toEqual(["In Progress"]);
    expect(snapshot.assignments.map((e: any) => e.itemId)).toEqual(["i1", "i4"]);
  });

  it("removes an option nobody holds without asking", async () => {
    const values = { i1: TODO };
    const gh = fakeGithub([
      ["fields(first: 100)", () => fieldsResponse()],
      ["fieldValueByName", () => itemsResponse(values)],
      ["updateProjectV2Field(", echoUpdate("keep")],
    ]);
    const result = await call(
      "update_project_field",
      { projectId: PROJECT_ID, fieldName: "Status", removeOptions: ["Done"] },
      gh.ctx,
    );
    expect(result.options.removed).toEqual([{ id: "o-done", name: "Done", items: 0 }]);
    expect(result.values.clearedByRemoval).toBe(0);
  });

  it("renames a field with one mutation and no snapshot", async () => {
    const gh = fakeGithub([
      ["fields(first: 100)", () => fieldsResponse()],
      ["updateProjectV2Field(", echoUpdate("keep")],
    ]);
    const result = await call(
      "update_project_field",
      { projectId: PROJECT_ID, fieldName: "Notes", name: "Remarks" },
      gh.ctx,
    );
    expect(gh.calls).toHaveLength(2);
    expect(gh.mutations()[0].variables).toEqual({ input: { fieldId: "PVTF_notes", name: "Remarks" } });
    expect(result.rename).toEqual({ from: "Notes", to: "Remarks" });
    expect(mockFs.writeFileSync).not.toHaveBeenCalled();

    const dry = fakeGithub([["fields(first: 100)", () => fieldsResponse()]]);
    const report = await call(
      "update_project_field",
      { projectId: PROJECT_ID, fieldName: "Notes", name: "Remarks", dryRun: true },
      dry.ctx,
    );
    expect(report).toEqual({
      dryRun: true,
      field: { id: "PVTF_notes", name: "Notes", dataType: "TEXT" },
      rename: { from: "Notes", to: "Remarks" },
      options: null,
    });
    expect(dry.mutations()).toHaveLength(0);
  });

  it("re-reads values under the new name when the field is renamed with its options", async () => {
    const gh = fakeGithub([
      ["fields(first: 100)", () => fieldsResponse()],
      ["fieldValueByName", () => itemsResponse({ i1: TODO })],
      ["updateProjectV2Field(", echoUpdate("keep")],
    ]);
    await call(
      "update_project_field",
      { projectId: PROJECT_ID, fieldName: "Status", name: "Stage", addOptions: [{ name: "Blocked" }] },
      gh.ctx,
    );
    expect(gh.mutations()[0].variables.input).toMatchObject({ fieldId: STATUS_ID, name: "Stage" });
    expect(gh.callsTo("fieldValueByName").map((c) => c.variables.fieldName)).toEqual(["Status", "Stage"]);
    expect(JSON.parse(String(mockFs.writeFileSync.mock.calls[0][1]))).toMatchObject({
      fieldName: "Stage",
      fieldNameBefore: "Status",
    });
  });

  it("handles a multi-select field: multiSelectOptions and multiSelectOptionIds", async () => {
    const A = { id: "a", name: "API" };
    const B = { id: "b", name: "Web" };
    const multi = {
      __typename: "ProjectV2MultiSelectField",
      id: "PVTMSF_areas",
      name: "Areas",
      dataType: "MULTI_SELECT",
      multiSelectOptions: [
        { ...A, color: "BLUE", description: "" },
        { ...B, color: "GREEN", description: "" },
      ],
    };
    let reads = 0;
    const gh = fakeGithub([
      ["fields(first: 100)", () => fieldsResponse([multi])],
      verifyRoute({ a: "Backend", b: "Web" }),
      ["fieldValueByName", () => (++reads === 1 ? itemsResponse({ i1: [A, B], i2: [B] }) : itemsResponse({ i1: [B], i2: [B] }))],
      [
        "updateProjectV2Field(",
        (v) => ({
          updateProjectV2Field: {
            projectV2Field: { ...multi, multiSelectOptions: v.input.multiSelectOptions.map((o: any, i: number) => ({ ...o, id: o.id ?? `n${i}` })) },
          },
        }),
      ],
      ITEM_VALUE_OK,
    ]);
    const result = await call(
      "update_project_field",
      { projectId: PROJECT_ID, fieldName: "Areas", updateOptions: [{ option: "API", name: "Backend" }] },
      gh.ctx,
    );
    const input = gh.callsTo("updateProjectV2Field(")[0].variables.input;
    expect(input.multiSelectOptions.map((o: any) => [o.id, o.name])).toEqual([["a", "Backend"], ["b", "Web"]]);
    expect(input).not.toHaveProperty("singleSelectOptions");
    expect(gh.callsTo("updateProjectV2ItemFieldValue").map((c) => c.variables.input)).toEqual([
      { projectId: PROJECT_ID, itemId: "i1", fieldId: "PVTMSF_areas", value: { multiSelectOptionIds: ["a", "b"] } },
    ]);
    expect(result.values).toMatchObject({ intact: 1, wiped: 1, restored: 1, verified: 1, retried: 0, failed: [] });
    expect(gh.callsTo(VERIFY).map((c) => c.variables)).toEqual([{ ids: ["i1"], fieldName: "Areas" }]);
  });

  it("does not mutate when the snapshot cannot be written", async () => {
    mockFs.writeFileSync.mockImplementation(() => {
      throw new Error("EACCES");
    });
    const gh = fakeGithub([
      ["fields(first: 100)", () => fieldsResponse()],
      ["fieldValueByName", () => itemsResponse(VALUES)],
    ]);
    await expect(
      call("update_project_field", { projectId: PROJECT_ID, fieldName: "Status", addOptions: [{ name: "Blocked" }] }, gh.ctx),
    ).rejects.toThrow("could not write the recovery snapshot");
    expect(gh.mutations()).toHaveLength(0);
  });

  it("names the snapshot when the update fails", async () => {
    const gh = fakeGithub([
      ["fields(first: 100)", () => fieldsResponse()],
      ["fieldValueByName", () => itemsResponse(VALUES)],
      [
        "updateProjectV2Field(",
        () => {
          throw new Error("Something went wrong");
        },
      ],
    ]);
    await expect(
      call("update_project_field", { projectId: PROJECT_ID, fieldName: "Status", addOptions: [{ name: "Blocked" }] }, gh.ctx),
    ).rejects.toThrow(/Something went wrong \| Item values were snapshotted to .*field-snapshots.*restore_field_snapshot/);
  });

  it("rejects calls that cannot work, before any mutation", async () => {
    const gh = fakeGithub([["fields(first: 100)", () => fieldsResponse()]]);
    const base = { projectId: PROJECT_ID };
    await expect(
      call("update_project_field", { ...base, fieldName: "Notes", addOptions: [{ name: "x" }] }, gh.ctx),
    ).rejects.toThrow("Field 'Notes' is TEXT; options can only be changed on SINGLE_SELECT and MULTI_SELECT");
    await expect(call("update_project_field", { ...base, fieldName: "Status" }, gh.ctx)).rejects.toThrow(
      "Nothing to change",
    );
    await expect(
      call("update_project_field", { ...base, fieldName: "Status", name: "Status" }, gh.ctx),
    ).rejects.toThrow("Nothing to change");
    await expect(
      call("update_project_field", { ...base, fieldName: "Status", name: "Notes" }, gh.ctx),
    ).rejects.toThrow("already has a field named 'Notes'");
    await expect(call("update_project_field", { ...base, fieldName: "Nope", name: "x" }, gh.ctx)).rejects.toThrow(
      "No field named 'Nope' in the project. Fields: 'Title', 'Status', 'Notes'",
    );
    await expect(call("update_project_field", { ...base, name: "x" }, gh.ctx)).rejects.toThrow(
      "pass fieldId or fieldName",
    );
    expect(gh.mutations()).toHaveLength(0);
  });
});

describe("delete_project_field", () => {
  const routes: Route[] = [
    ["fields(first: 100)", () => fieldsResponse()],
    ["fieldValueByName", () => itemsResponse({ i1: TODO, i2: null, i3: DONE })],
    [
      "deleteProjectV2Field",
      () => ({ deleteProjectV2Field: { projectV2Field: { id: STATUS_ID, name: "Status" } } }),
    ],
  ];

  it("without confirm, reports the field and how many items have a value", async () => {
    const gh = fakeGithub(routes);
    const result = await call("delete_project_field", { projectId: PROJECT_ID, fieldName: "Status" }, gh.ctx);
    expect(gh.mutations()).toHaveLength(0);
    expect(result.deleted).toBe(false);
    expect(result.wouldDelete).toMatchObject({
      field: { id: STATUS_ID, name: "Status", dataType: "SINGLE_SELECT" },
      project: { id: PROJECT_ID, number: 7, title: "Roadmap" },
      itemsWithValue: 2,
      itemsTotal: 3,
    });
    expect(result.hint).toContain("removes its value from 2 items");
  });

  it.each([false, "true", 1])("treats confirm: %j as not confirmed", async (confirm) => {
    const gh = fakeGithub(routes);
    const result = await call("delete_project_field", { projectId: PROJECT_ID, fieldId: STATUS_ID, confirm }, gh.ctx);
    expect(result.deleted).toBe(false);
    expect(gh.mutations()).toHaveLength(0);
  });

  it("with confirm: true, deletes the field", async () => {
    const gh = fakeGithub(routes);
    const result = await call(
      "delete_project_field",
      { projectId: PROJECT_ID, fieldName: "Status", confirm: true },
      gh.ctx,
    );
    expect(gh.mutations()).toHaveLength(1);
    expect(gh.mutations()[0].query).toContain("mutation($input: DeleteProjectV2FieldInput!)");
    expect(gh.mutations()[0].variables).toEqual({ input: { fieldId: STATUS_ID } });
    expect(result).toMatchObject({ deleted: true, deletedFieldId: STATUS_ID, itemsWithValue: 2 });
  });
});

// Found in the live run: the preview for a built-in field gave no warning,
// although GitHub refuses the delete ("Only custom fields can be deleted").
describe("delete_project_field on a built-in field", () => {
  const NOTES = { id: "PVTF_notes", name: "Notes", dataType: "TEXT" };
  const base: Route[] = [
    ["fields(first: 100)", () => fieldsResponse()],
    ["fieldValueByName", () => itemsResponse({ i1: TODO, i2: null })],
  ];
  const deleteOk: Route = [
    "deleteProjectV2Field",
    () => ({ deleteProjectV2Field: { projectV2Field: NOTES } }),
  ];
  const deleteRefused: Route = [
    "deleteProjectV2Field",
    () => { throw new Error("Only custom fields can be deleted"); },
  ];

  it("says in the preview that a field with a built-in data type cannot be deleted", async () => {
    const gh = fakeGithub([...base, deleteOk]);
    const result = await call("delete_project_field", { projectId: PROJECT_ID, fieldName: "Title" }, gh.ctx);
    expect(result).toMatchObject({
      deleted: false,
      canDelete: false,
      field: { id: "PVTF_title", name: "Title", dataType: "TITLE" },
    });
    expect(result.warning).toBe(
      "Field 'Title' is a built-in field (TITLE), and GitHub only lets custom fields be deleted. A call with confirm: true would be refused.",
    );
    // Not offered as something that would be deleted.
    expect(result).not.toHaveProperty("wouldDelete");
    expect(result).not.toHaveProperty("hint");
  });

  it("refuses the confirmed call on such a field without asking GitHub", async () => {
    const gh = fakeGithub([...base, deleteOk]);
    await expect(
      call("delete_project_field", { projectId: PROJECT_ID, fieldName: "Title", confirm: true }, gh.ctx),
    ).rejects.toThrow(
      "Field 'Title' is a built-in field (TITLE), and GitHub only lets custom fields be deleted. Nothing was deleted.",
    );
    expect(gh.mutations()).toHaveLength(0);
  });

  it("warns in the preview for Status, which the API cannot tell from a custom single-select", async () => {
    const gh = fakeGithub([...base, deleteOk]);
    const result = await call("delete_project_field", { projectId: PROJECT_ID, fieldName: "Status" }, gh.ctx);
    expect(result.deleted).toBe(false);
    expect(result.warning).toContain("looks like the project's built-in Status field");
    expect(result.warning).toContain("expected to be refused");
    // Still a preview of a delete: the name is only a hint.
    expect(result.wouldDelete.field.id).toBe(STATUS_ID);
  });

  it("turns GitHub's refusal of a confirmed Status delete into a clear message", async () => {
    const gh = fakeGithub([...base, deleteRefused]);
    await expect(
      call("delete_project_field", { projectId: PROJECT_ID, fieldName: "Status", confirm: true }, gh.ctx),
    ).rejects.toThrow(
      "Field 'Status' is a built-in field, and GitHub only lets custom fields be deleted. Nothing was deleted.",
    );
    // GitHub was asked: the name alone is not proof.
    expect(gh.mutations()).toHaveLength(1);
  });

  it("gives no warning for a custom field, and deletes it", async () => {
    const gh = fakeGithub([...base, deleteOk]);
    const preview = await call("delete_project_field", { projectId: PROJECT_ID, fieldName: "Notes" }, gh.ctx);
    expect(preview).not.toHaveProperty("warning");
    expect(preview.wouldDelete.field).toEqual(NOTES);
    const result = await call(
      "delete_project_field",
      { projectId: PROJECT_ID, fieldName: "Notes", confirm: true },
      gh.ctx,
    );
    expect(result).toMatchObject({ deleted: true, deletedFieldId: "PVTF_notes" });
  });

  it("does not rewrite other failures of the delete", async () => {
    const gh = fakeGithub([...base, ["deleteProjectV2Field", () => { throw new Error("Resource not accessible"); }]]);
    await expect(
      call("delete_project_field", { projectId: PROJECT_ID, fieldName: "Notes", confirm: true }, gh.ctx),
    ).rejects.toThrow("Resource not accessible");
  });
});

describe("restore_field_snapshot", () => {
  const SNAPSHOT = {
    version: 1,
    kind: "select_field_options",
    createdAt: "2026-12-17T10:00:00.000Z",
    operation: "update_project_field",
    projectId: PROJECT_ID,
    fieldId: STATUS_ID,
    fieldName: "Status",
    fieldNameBefore: "Status",
    dataType: "SINGLE_SELECT",
    optionsBefore: STATUS_OPTIONS,
    optionsPlanned: [],
    assignments: [
      { itemId: "i1", label: "Issue #1", optionNames: ["Todo"] },
      { itemId: "i2", label: "Issue #2", optionNames: ["Gone"] },
    ],
    clearedByRemoval: [{ itemId: "i9", label: "Issue #9", optionNames: [] }],
  };

  it("replays the assignments against the field's current option IDs", async () => {
    mockFs.readFileSync.mockReturnValue(JSON.stringify(SNAPSHOT));
    const gh = fakeGithub([
      ["fields(first: 100)", () => fieldsResponse()],
      verifyRoute(STATUS_NAMES),
      ITEM_VALUE_OK,
    ]);
    const result = await call("restore_field_snapshot", { snapshotPath: "/tmp/s.json" }, gh.ctx);
    expect(gh.mutations().map((c) => c.variables.input)).toEqual([
      { projectId: PROJECT_ID, itemId: "i1", fieldId: STATUS_ID, value: { singleSelectOptionId: "o-todo" } },
    ]);
    // fields read, one write, one verifying read.
    expect(gh.calls).toHaveLength(3);
    expect(gh.callsTo(VERIFY).map((c) => c.variables)).toEqual([{ ids: ["i1"], fieldName: "Status" }]);
    expect(result).toMatchObject({
      snapshotPath: "/tmp/s.json",
      fieldName: "Status",
      assignmentsInSnapshot: 2,
      assignmentsRestored: {
        restored: 1,
        verified: 1,
        retried: 0,
        byOption: { Todo: 1 },
        failed: [
          {
            itemId: "i2",
            label: "Issue #2",
            optionNames: ["Gone"],
            reason: "The field no longer has the option 'Gone'",
          },
        ],
      },
    });
  });

  const TWO = {
    ...SNAPSHOT,
    assignments: [
      { itemId: "i1", label: "Issue #1", optionNames: ["Todo"] },
      { itemId: "i2", label: "Issue #2", optionNames: ["Done"] },
    ],
  };
  const sequence = (gh: ReturnType<typeof fakeGithub>) =>
    gh.calls.slice(1).map((c) =>
      c.query.includes(VERIFY) ? `verify ${c.variables.ids.join(",")}` : `write ${c.variables.input.itemId}`,
    );

  it("writes again a value that is missing after the restore, and reports it as retried", async () => {
    mockFs.readFileSync.mockReturnValue(JSON.stringify(TWO));
    const gh = fakeGithub([
      ["fields(first: 100)", () => fieldsResponse()],
      // i2's first write is accepted but does not stick.
      verifyRoute(STATUS_NAMES, (itemId, read) => itemId === "i2" && read === 1),
      ITEM_VALUE_OK,
    ]);
    const result = await call("restore_field_snapshot", { snapshotPath: "/tmp/s.json" }, gh.ctx);

    expect(sequence(gh)).toEqual(["write i1", "write i2", "verify i1,i2", "write i2", "verify i2"]);
    expect(result.assignmentsRestored).toEqual({
      restored: 2,
      verified: 2,
      retried: 1,
      rearchived: 0,
      failed: [],
      byOption: { Todo: 1, Done: 1 },
    });
  });

  it("reports a value still missing after the retries under failed, naming the snapshot", async () => {
    mockFs.readFileSync.mockReturnValue(JSON.stringify(TWO));
    const gh = fakeGithub([
      ["fields(first: 100)", () => fieldsResponse()],
      verifyRoute(STATUS_NAMES, (itemId) => itemId === "i2"),
      ITEM_VALUE_OK,
    ]);
    const result = await call("restore_field_snapshot", { snapshotPath: "/tmp/s.json" }, gh.ctx);

    // Bounded: two retries, then it stops.
    expect(sequence(gh)).toEqual([
      "write i1",
      "write i2",
      "verify i1,i2",
      "write i2",
      "verify i2",
      "write i2",
      "verify i2",
    ]);
    expect(result.assignmentsRestored).toEqual({
      restored: 1,
      verified: 1,
      retried: 1,
      rearchived: 0,
      failed: [
        {
          itemId: "i2",
          label: "Issue #2",
          optionNames: ["Done"],
          reason:
            "The value is not on the item after 2 retries (every write was accepted by the API). " +
            "Run restore_field_snapshot with /tmp/s.json",
        },
      ],
      byOption: { Todo: 1 },
    });
  });

  it("says so when the verifying read fails", async () => {
    mockFs.readFileSync.mockReturnValue(JSON.stringify(TWO));
    const gh = fakeGithub([
      ["fields(first: 100)", () => fieldsResponse()],
      [VERIFY, () => { throw new Error("502 Bad Gateway"); }],
      ITEM_VALUE_OK,
    ]);
    const result = await call("restore_field_snapshot", { snapshotPath: "/tmp/s.json" }, gh.ctx);
    expect(result.assignmentsRestored).toMatchObject({
      restored: 2,
      verified: 0,
      unverified: 2,
      verificationError: "502 Bad Gateway",
      failed: [],
    });
  });

  it("rejects files it did not write", async () => {
    const gh = fakeGithub([]);
    mockFs.readFileSync.mockReturnValue(
      JSON.stringify({ version: 1, operation: "add_iteration", iterationsBefore: [], assignments: [] }),
    );
    await expect(call("restore_field_snapshot", { snapshotPath: "/tmp/i.json" }, gh.ctx)).rejects.toThrow(
      "use restore_iteration_snapshot",
    );
    mockFs.readFileSync.mockReturnValue("{nope");
    await expect(call("restore_field_snapshot", { snapshotPath: "/tmp/i.json" }, gh.ctx)).rejects.toThrow(
      "not valid JSON",
    );
    mockFs.readFileSync.mockReturnValue(JSON.stringify({ ...SNAPSHOT, version: 2 }));
    await expect(call("restore_field_snapshot", { snapshotPath: "/tmp/i.json" }, gh.ctx)).rejects.toThrow(
      "has version 2, expected 1",
    );
    await expect(call("restore_field_snapshot", {}, gh.ctx)).rejects.toThrow("'snapshotPath'");
    expect(gh.calls).toHaveLength(0);
  });
});

describe("fieldTools", () => {
  it("exposes the four tools, each addressable by project ID or owner + number", () => {
    expect(fieldTools.map((t) => t.definition.name)).toEqual([
      "create_project_field",
      "update_project_field",
      "delete_project_field",
      "restore_field_snapshot",
    ]);
    for (const tool of fieldTools.slice(0, 3)) {
      const properties = tool.definition.inputSchema.properties as Record<string, unknown>;
      expect(properties).toHaveProperty("projectId");
      expect(properties).toHaveProperty("owner");
      expect(properties).toHaveProperty("projectNumber");
    }
  });

  it("keeps field snapshots next to the iteration snapshots", () => {
    expect(fieldSnapshotDir()).toBe("/home/test/.config/github-projects-mcp/field-snapshots");
  });
});
