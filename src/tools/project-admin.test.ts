import { describe, it, expect, vi } from "vitest";
import { projectAdminTools } from "./project-admin.js";
import type { GraphQLFn } from "../lib/graphql.js";
import type { ToolContext } from "./registry.js";

type Route = [match: string, respond: (variables: any) => unknown];

/** A fake GitHub: routes each query to a handler by a substring of its text. */
function fakeGithub(routes: Route[]) {
  const calls: Array<{ query: string; variables: any }> = [];
  const graphql = vi.fn(async (query: string, variables: any) => {
    calls.push({ query, variables });
    const route = routes.find(([match]) => query.includes(match));
    if (!route) throw new Error(`Unexpected query: ${query}`);
    return route[1](variables);
  });
  return {
    ctx: { graphql: graphql as unknown as GraphQLFn } as unknown as ToolContext,
    calls,
    mutations: () => calls.filter((c) => /^\s*mutation/.test(c.query)),
  };
}

async function call(name: string, args: Record<string, unknown>, ctx: ToolContext) {
  const tool = projectAdminTools.find((t) => t.definition.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  const result = await tool.handler(args, ctx);
  return JSON.parse(result.content[0].text);
}

const PROJECT_ID = "PVT_project";

function projectNode(overrides: Record<string, unknown> = {}) {
  return {
    id: PROJECT_ID,
    number: 7,
    title: "Roadmap",
    url: "https://github.com/orgs/acme/projects/7",
    closed: false,
    public: false,
    template: false,
    items: { totalCount: 12 },
    owner: { __typename: "Organization", id: "O_acme", login: "acme" },
    ...overrides,
  };
}

const USER_OWNER = { __typename: "User", id: "U_octo", login: "octocat" };

const LOOKUP_BY_NUMBER: Route = [
  "repositoryOwner(login: $owner)",
  () => ({ repositoryOwner: { projectV2: { id: PROJECT_ID } } }),
];
const LOAD_PROJECT = (overrides: Record<string, unknown> = {}): Route => [
  "items { totalCount }",
  () => ({ node: projectNode(overrides) }),
];

describe("close_project / reopen_project", () => {
  it.each([
    ["close_project", true],
    ["reopen_project", false],
  ])("%s sets closed: %s through updateProjectV2", async (tool, closed) => {
    const gh = fakeGithub([
      LOOKUP_BY_NUMBER,
      ["updateProjectV2(", (v) => ({ updateProjectV2: { projectV2: { id: v.input.projectId, closed: v.input.closed } } })],
    ]);
    const result = await call(tool as string, { owner: "acme", projectNumber: 7 }, gh.ctx);
    expect(gh.calls[0].variables).toEqual({ owner: "acme", number: 7 });
    expect(gh.mutations()).toHaveLength(1);
    expect(gh.mutations()[0].query).toContain("mutation($input: UpdateProjectV2Input!)");
    expect(gh.mutations()[0].variables).toEqual({ input: { projectId: PROJECT_ID, closed } });
    expect(result).toEqual({ id: PROJECT_ID, closed });
  });

  it("needs a project", async () => {
    const gh = fakeGithub([]);
    await expect(call("close_project", {}, gh.ctx)).rejects.toThrow("pass projectId, or owner + projectNumber");
    expect(gh.calls).toHaveLength(0);
  });
});

describe("delete_project", () => {
  const routes: Route[] = [
    LOOKUP_BY_NUMBER,
    LOAD_PROJECT(),
    ["deleteProjectV2(", () => ({ deleteProjectV2: { projectV2: { id: PROJECT_ID } } })],
  ];

  it.each([
    [{}, "confirm: true was not given"],
    [{ confirmTitle: "Roadmap" }, "confirm: true was not given"],
    [{ confirm: "true", confirmTitle: "Roadmap" }, "confirm: true was not given"],
    [{ confirm: true }, "confirmTitle was not given"],
    [{ confirm: true, confirmTitle: "roadmap" }, 'confirmTitle "roadmap" does not match the project title exactly'],
    [{ confirm: true, confirmTitle: "Roadmap " }, "does not match the project title exactly"],
  ])("with %j deletes nothing and describes the project", async (extra, reason) => {
    const gh = fakeGithub(routes);
    const result = await call("delete_project", { projectId: PROJECT_ID, ...extra }, gh.ctx);
    expect(gh.mutations()).toHaveLength(0);
    expect(result.deleted).toBe(false);
    expect(result.reason).toContain(reason);
    expect(result.wouldDelete).toEqual({
      id: PROJECT_ID,
      number: 7,
      title: "Roadmap",
      url: "https://github.com/orgs/acme/projects/7",
      closed: false,
      public: false,
      template: false,
      itemCount: 12,
      owner: { id: "O_acme", login: "acme", type: "Organization" },
    });
    expect(result.hint).toContain("12 items");
  });

  it("deletes with confirm: true and the exact title", async () => {
    const gh = fakeGithub(routes);
    const result = await call(
      "delete_project",
      { owner: "acme", projectNumber: 7, confirm: true, confirmTitle: "Roadmap" },
      gh.ctx,
    );
    expect(gh.mutations()).toHaveLength(1);
    expect(gh.mutations()[0].query).toContain("mutation($input: DeleteProjectV2Input!)");
    expect(gh.mutations()[0].variables).toEqual({ input: { projectId: PROJECT_ID } });
    expect(result).toMatchObject({ deleted: true, project: { title: "Roadmap", itemCount: 12 } });
  });

  it("fails clearly for a project that does not exist", async () => {
    const gh = fakeGithub([["items { totalCount }", () => ({ node: null })]]);
    await expect(call("delete_project", { projectId: "PVT_nope", confirm: true }, gh.ctx)).rejects.toThrow(
      'No project with the ID "PVT_nope"',
    );
  });
});

describe("copy_project", () => {
  const copied: Route = [
    "copyProjectV2(",
    (v) => ({ copyProjectV2: { projectV2: projectNode({ id: "PVT_copy", number: 8, title: v.input.title }) } }),
  ];

  it.each(["User", "Organization"])("copies to another %s owner", async (type) => {
    const gh = fakeGithub([
      [
        "repositoryOwner(login: $login)",
        () => ({ repositoryOwner: { __typename: type, id: "OWNER_target", login: "target" } }),
      ],
      copied,
    ]);
    const result = await call(
      "copy_project",
      { projectId: PROJECT_ID, targetOwner: "target", title: "Copy", includeDraftIssues: true },
      gh.ctx,
    );
    expect(gh.calls[0].variables).toEqual({ login: "target" });
    expect(gh.mutations()[0].query).toContain("mutation($input: CopyProjectV2Input!)");
    expect(gh.mutations()[0].variables).toEqual({
      input: { projectId: PROJECT_ID, ownerId: "OWNER_target", title: "Copy", includeDraftIssues: true },
    });
    expect(result).toMatchObject({ copiedFrom: PROJECT_ID, project: { id: "PVT_copy", number: 8, title: "Copy" } });
  });

  it("defaults to the source project's owner and to no draft issues", async () => {
    // The copy mutation selects the same project fields, so its route goes first.
    const gh = fakeGithub([copied, LOAD_PROJECT()]);
    await call("copy_project", { projectId: PROJECT_ID, title: "Copy" }, gh.ctx);
    expect(gh.mutations()[0].variables.input).toEqual({
      projectId: PROJECT_ID,
      ownerId: "O_acme",
      title: "Copy",
      includeDraftIssues: false,
    });
  });

  it("needs a title and an existing target owner", async () => {
    const gh = fakeGithub([["repositoryOwner(login: $login)", () => ({ repositoryOwner: null })]]);
    await expect(call("copy_project", { projectId: PROJECT_ID }, gh.ctx)).rejects.toThrow("'title'");
    await expect(
      call("copy_project", { projectId: PROJECT_ID, title: "Copy", targetOwner: "ghost" }, gh.ctx),
    ).rejects.toThrow('No user or organization with the login "ghost"');
    expect(gh.mutations()).toHaveLength(0);
  });
});

describe("mark / unmark_project_as_template", () => {
  it("marks an organization project", async () => {
    const gh = fakeGithub([
      LOAD_PROJECT(),
      ["markProjectV2AsTemplate(", () => ({ markProjectV2AsTemplate: { projectV2: { id: PROJECT_ID, template: true } } })],
    ]);
    const result = await call("mark_project_as_template", { projectId: PROJECT_ID }, gh.ctx);
    expect(gh.mutations()[0].query).toContain("mutation($input: MarkProjectV2AsTemplateInput!)");
    expect(gh.mutations()[0].variables).toEqual({ input: { projectId: PROJECT_ID } });
    expect(result).toMatchObject({ changed: true, project: { template: true, title: "Roadmap" } });
  });

  it("unmarks an organization template", async () => {
    const gh = fakeGithub([
      LOAD_PROJECT({ template: true }),
      ["unmarkProjectV2AsTemplate(", () => ({ unmarkProjectV2AsTemplate: { projectV2: { id: PROJECT_ID, template: false } } })],
    ]);
    const result = await call("unmark_project_as_template", { projectId: PROJECT_ID }, gh.ctx);
    expect(gh.mutations()[0].query).toContain("mutation($input: UnmarkProjectV2AsTemplateInput!)");
    expect(gh.mutations()[0].query).toContain("unmarkProjectV2AsTemplate(input: $input)");
    expect(result).toMatchObject({ changed: true, project: { template: false } });
  });

  it.each(["mark_project_as_template", "unmark_project_as_template"])(
    "%s refuses a user-owned project without calling the mutation",
    async (tool) => {
      const gh = fakeGithub([LOAD_PROJECT({ owner: USER_OWNER })]);
      await expect(call(tool, { projectId: PROJECT_ID }, gh.ctx)).rejects.toThrow(
        'Project #7 "Roadmap" belongs to the user octocat. Only organization-owned projects can be templates',
      );
      expect(gh.mutations()).toHaveLength(0);
    },
  );

  it("does nothing when the project is already in the wanted state", async () => {
    const gh = fakeGithub([LOAD_PROJECT({ template: true })]);
    const result = await call("mark_project_as_template", { projectId: PROJECT_ID }, gh.ctx);
    expect(result).toMatchObject({ changed: false, project: { template: true } });
    expect(gh.mutations()).toHaveLength(0);
  });
});

describe("repository and team links", () => {
  const REPO: Route = [
    "repository(owner: $owner, name: $name)",
    () => ({ repository: { id: "R_1", nameWithOwner: "acme/web", url: "https://github.com/acme/web" } }),
  ];
  const TEAM: Route = [
    "team(slug: $slug)",
    () => ({ organization: { team: { id: "T_1", slug: "core", name: "Core" } } }),
  ];

  it.each([
    ["link_project_to_repository", "linkProjectV2ToRepository", "LinkProjectV2ToRepositoryInput", true],
    ["unlink_project_from_repository", "unlinkProjectV2FromRepository", "UnlinkProjectV2FromRepositoryInput", false],
  ])("%s calls %s", async (tool, mutation, inputType, linked) => {
    const gh = fakeGithub([REPO, LOOKUP_BY_NUMBER, [`${mutation}(`, () => ({ [mutation as string]: { repository: { id: "R_1" } } })]]);
    const result = await call(tool as string, { owner: "acme", projectNumber: 7, repository: "acme/web" }, gh.ctx);
    expect(gh.calls[0].variables).toEqual({ owner: "acme", name: "web" });
    expect(gh.mutations()).toHaveLength(1);
    expect(gh.mutations()[0].query).toContain(`mutation($input: ${inputType}!)`);
    expect(gh.mutations()[0].variables).toEqual({ input: { projectId: PROJECT_ID, repositoryId: "R_1" } });
    expect(result).toEqual({
      linked,
      projectId: PROJECT_ID,
      repository: { id: "R_1", nameWithOwner: "acme/web", url: "https://github.com/acme/web" },
    });
  });

  it.each([
    ["link_project_to_team", "linkProjectV2ToTeam", "LinkProjectV2ToTeamInput", true],
    ["unlink_project_from_team", "unlinkProjectV2FromTeam", "UnlinkProjectV2FromTeamInput", false],
  ])("%s calls %s", async (tool, mutation, inputType, linked) => {
    const gh = fakeGithub([TEAM, [`${mutation}(`, () => ({ [mutation as string]: { team: { id: "T_1" } } })]]);
    const result = await call(tool as string, { projectId: PROJECT_ID, team: "acme/core" }, gh.ctx);
    expect(gh.calls[0].variables).toEqual({ org: "acme", slug: "core" });
    expect(gh.mutations()[0].query).toContain(`mutation($input: ${inputType}!)`);
    expect(gh.mutations()[0].variables).toEqual({ input: { projectId: PROJECT_ID, teamId: "T_1" } });
    expect(result).toEqual({
      linked,
      projectId: PROJECT_ID,
      team: { id: "T_1", slug: "core", name: "Core", organization: "acme" },
    });
  });

  it("rejects malformed and unknown repositories and teams before mutating", async () => {
    const notFound = Object.assign(new Error("nf"), { errors: [{ type: "NOT_FOUND" }] });
    const gh = fakeGithub([
      [
        "repository(owner: $owner, name: $name)",
        () => {
          throw notFound;
        },
      ],
      ["team(slug: $slug)", (v) => (v.org === "ghost" ? { organization: null } : { organization: { team: null } })],
    ]);
    const base = { projectId: PROJECT_ID };
    await expect(call("link_project_to_repository", { ...base, repository: "web" }, gh.ctx)).rejects.toThrow(
      "Pass the repository as owner/repo",
    );
    await expect(call("link_project_to_repository", { ...base, repository: "acme/gone" }, gh.ctx)).rejects.toThrow(
      "Repository acme/gone not found",
    );
    await expect(call("link_project_to_team", { ...base, team: "core" }, gh.ctx)).rejects.toThrow(
      "Pass the team as org/team-slug",
    );
    await expect(call("link_project_to_team", { ...base, team: "ghost/core" }, gh.ctx)).rejects.toThrow(
      'Organization "ghost" not found',
    );
    await expect(call("unlink_project_from_team", { ...base, team: "acme/nope" }, gh.ctx)).rejects.toThrow(
      'No team "nope" in acme',
    );
    expect(gh.mutations()).toHaveLength(0);
  });
});

describe("views", () => {
  function viewNode(overrides: Record<string, unknown> = {}) {
    return {
      id: "PVTV_1",
      number: 2,
      name: "Board",
      layout: "BOARD_LAYOUT",
      filter: "status:Todo",
      project: { id: PROJECT_ID, number: 7, title: "Roadmap" },
      fields: { nodes: [{ id: "PVTF_title", name: "Title" }, { id: "PVTSSF_status", name: "Status" }] },
      sortByFields: { nodes: [{ direction: "ASC", field: { id: "PVTF_title", name: "Title" } }] },
      groupByFields: { nodes: [{ id: "PVTSSF_status", name: "Status" }] },
      verticalGroupByFields: { nodes: [] },
      ...overrides,
    };
  }
  const FIELDS: Route = [
    "fields(first: 100) {\n            nodes {",
    () => ({
      node: {
        id: PROJECT_ID,
        title: "Roadmap",
        number: 7,
        url: "u",
        fields: {
          nodes: [
            { __typename: "ProjectV2Field", id: "PVTF_title", name: "Title", dataType: "TITLE" },
            { __typename: "ProjectV2SingleSelectField", id: "PVTSSF_status", name: "Status", dataType: "SINGLE_SELECT", options: [] },
            { __typename: "ProjectV2Field", id: "PVTF_est", name: "Estimate", dataType: "NUMBER" },
          ],
        },
      },
    }),
  ];
  const CREATE: Route = [
    "createProjectV2View(",
    (v) => ({ createProjectV2View: { projectV2View: viewNode({ id: "PVTV_new", number: 3, name: v.input.name, layout: v.input.layout, filter: "" }) } }),
  ];
  const UPDATE: Route = [
    "updateProjectV2View(",
    (v) => ({ updateProjectV2View: { projectV2View: viewNode({ id: v.input.viewId, ...("filter" in v.input ? { filter: v.input.filter } : {}), ...(v.input.name ? { name: v.input.name } : {}) }) } }),
  ];
  const VIEW_BY_ID: Route = ["... on ProjectV2View {", () => ({ node: viewNode() })];
  const VIEW_BY_NUMBER: Route = ["view(number: $number)", () => ({ node: { view: viewNode() } })];

  it("creates a view with a layout and visible fields resolved from names and IDs", async () => {
    const gh = fakeGithub([CREATE, FIELDS]);
    const result = await call(
      "create_project_view",
      { projectId: PROJECT_ID, name: "Triage", layout: "board", visibleFields: ["title", "PVTF_est", "Status"] },
      gh.ctx,
    );
    expect(gh.mutations()).toHaveLength(1);
    expect(gh.mutations()[0].query).toContain("mutation($input: CreateProjectV2ViewInput!)");
    expect(gh.mutations()[0].variables).toEqual({
      input: {
        projectId: PROJECT_ID,
        name: "Triage",
        layout: "BOARD_LAYOUT",
        configuration: { visibleFieldIds: ["PVTF_title", "PVTF_est", "PVTSSF_status"] },
      },
    });
    expect(result).toEqual({
      id: "PVTV_new",
      number: 3,
      name: "Triage",
      layout: "BOARD_LAYOUT",
      filter: "",
      project: { id: PROJECT_ID, number: 7, title: "Roadmap" },
      visibleFields: ["Title", "Status"],
      sortBy: [{ field: "Title", direction: "ASC" }],
      groupBy: ["Status"],
      verticalGroupBy: [],
    });
  });

  it("defaults to a table and sends no configuration when none is asked for", async () => {
    const gh = fakeGithub([CREATE]);
    await call("create_project_view", { projectId: PROJECT_ID, name: "All" }, gh.ctx);
    expect(gh.calls).toHaveLength(1);
    expect(gh.calls[0].variables).toEqual({ input: { projectId: PROJECT_ID, name: "All", layout: "TABLE_LAYOUT" } });
  });

  it("sets a filter with a follow-up update, since the create input has none", async () => {
    const gh = fakeGithub([CREATE, UPDATE]);
    const result = await call(
      "create_project_view",
      { projectId: PROJECT_ID, name: "Mine", layout: "TABLE_LAYOUT", filter: "assignee:@me" },
      gh.ctx,
    );
    expect(gh.mutations().map((c) => c.variables.input)).toEqual([
      { projectId: PROJECT_ID, name: "Mine", layout: "TABLE_LAYOUT" },
      { viewId: "PVTV_new", filter: "assignee:@me" },
    ]);
    expect(result.filter).toBe("assignee:@me");
  });

  it("reports the created view when the follow-up filter update fails", async () => {
    const gh = fakeGithub([
      CREATE,
      [
        "updateProjectV2View(",
        () => {
          throw new Error("bad filter");
        },
      ],
    ]);
    const result = await call("create_project_view", { projectId: PROJECT_ID, name: "Mine", filter: "x:" }, gh.ctx);
    expect(result.id).toBe("PVTV_new");
    expect(result.filterError).toContain("The view was created, but setting its filter failed: bad filter");
  });

  it("rejects a bad layout or unknown field before mutating", async () => {
    const gh = fakeGithub([FIELDS]);
    await expect(
      call("create_project_view", { projectId: PROJECT_ID, name: "X", layout: "CALENDAR" }, gh.ctx),
    ).rejects.toThrow("Invalid layout 'CALENDAR'. Use TABLE, BOARD or ROADMAP.");
    await expect(
      call("create_project_view", { projectId: PROJECT_ID, name: "X", visibleFields: ["Nope"] }, gh.ctx),
    ).rejects.toThrow("No field named 'Nope'");
    await expect(call("create_project_view", { projectId: PROJECT_ID }, gh.ctx)).rejects.toThrow("'name'");
    expect(gh.mutations()).toHaveLength(0);
  });

  it("updates a view found by ID, sending only what was given", async () => {
    const gh = fakeGithub([UPDATE, VIEW_BY_ID, FIELDS]);
    await call("update_project_view", { viewId: "PVTV_1", name: "Kanban", filter: "" }, gh.ctx);
    expect(gh.calls[0].variables).toEqual({ viewId: "PVTV_1" });
    expect(gh.mutations()[0].query).toContain("mutation($input: UpdateProjectV2ViewInput!)");
    expect(gh.mutations()[0].variables).toEqual({ input: { viewId: "PVTV_1", name: "Kanban", filter: "" } });
  });

  it("updates a view found by project and number, with layout and visible fields", async () => {
    const gh = fakeGithub([UPDATE, LOOKUP_BY_NUMBER, VIEW_BY_NUMBER, FIELDS]);
    await call(
      "update_project_view",
      { owner: "acme", projectNumber: 7, viewNumber: 2, layout: "ROADMAP", visibleFields: ["Estimate"] },
      gh.ctx,
    );
    expect(gh.calls[1].variables).toEqual({ projectId: PROJECT_ID, number: 2 });
    expect(gh.mutations()[0].variables).toEqual({
      input: { viewId: "PVTV_1", layout: "ROADMAP_LAYOUT", configuration: { visibleFieldIds: ["PVTF_est"] } },
    });
  });

  it("refuses an update with nothing to change, or no view", async () => {
    const gh = fakeGithub([VIEW_BY_ID, ["view(number: $number)", () => ({ node: { view: null } })]]);
    await expect(call("update_project_view", { viewId: "PVTV_1" }, gh.ctx)).rejects.toThrow("Nothing to change");
    await expect(call("update_project_view", { projectId: PROJECT_ID, name: "x" }, gh.ctx)).rejects.toThrow(
      "Cannot identify the view",
    );
    await expect(
      call("update_project_view", { projectId: PROJECT_ID, viewNumber: 9, name: "x" }, gh.ctx),
    ).rejects.toThrow("No view #9 in the project");
    expect(gh.mutations()).toHaveLength(0);
  });

  it("deletes a view only with confirm: true", async () => {
    const routes: Route[] = [
      ["deleteProjectV2View(", () => ({ deleteProjectV2View: { projectV2View: { id: "PVTV_1" } } })],
      VIEW_BY_ID,
    ];
    const dry = fakeGithub(routes);
    const described = await call("delete_project_view", { viewId: "PVTV_1" }, dry.ctx);
    expect(dry.mutations()).toHaveLength(0);
    expect(described).toMatchObject({
      deleted: false,
      wouldDelete: { id: "PVTV_1", name: "Board", layout: "BOARD_LAYOUT", filter: "status:Todo" },
    });

    const gh = fakeGithub(routes);
    const result = await call("delete_project_view", { viewId: "PVTV_1", confirm: true }, gh.ctx);
    expect(gh.mutations()[0].query).toContain("mutation($input: DeleteProjectV2ViewInput!)");
    expect(gh.mutations()[0].variables).toEqual({ input: { viewId: "PVTV_1" } });
    expect(result).toMatchObject({ deleted: true, view: { id: "PVTV_1" } });
  });
});

describe("status updates", () => {
  const NODE = { id: "PVTSU_1", status: "ON_TRACK", body: "Fine", project: { id: PROJECT_ID, number: 7, title: "Roadmap" } };

  it("updates only the given properties", async () => {
    const gh = fakeGithub([
      ["updateProjectV2StatusUpdate(", (v) => ({ updateProjectV2StatusUpdate: { statusUpdate: { ...NODE, ...v.input } } })],
    ]);
    const result = await call(
      "update_project_status_update",
      { statusUpdateId: "PVTSU_1", status: "at_risk", body: "", targetDate: "2027-01-31" },
      gh.ctx,
    );
    expect(gh.calls[0].query).toContain("mutation($input: UpdateProjectV2StatusUpdateInput!)");
    expect(gh.calls[0].variables).toEqual({
      input: { statusUpdateId: "PVTSU_1", status: "AT_RISK", body: "", targetDate: "2027-01-31" },
    });
    expect(result.status).toBe("AT_RISK");
  });

  it("validates before calling GitHub", async () => {
    const gh = fakeGithub([]);
    await expect(call("update_project_status_update", { status: "ON_TRACK" }, gh.ctx)).rejects.toThrow("'statusUpdateId'");
    await expect(call("update_project_status_update", { statusUpdateId: "x" }, gh.ctx)).rejects.toThrow("Nothing to change");
    await expect(
      call("update_project_status_update", { statusUpdateId: "x", status: "GREAT" }, gh.ctx),
    ).rejects.toThrow("Invalid status 'GREAT'");
    expect(gh.calls).toHaveLength(0);
  });

  it("deletes only with confirm: true", async () => {
    const routes: Route[] = [
      [
        "deleteProjectV2StatusUpdate(",
        () => ({ deleteProjectV2StatusUpdate: { deletedStatusUpdateId: "PVTSU_1", projectV2: { id: PROJECT_ID } } }),
      ],
      ["... on ProjectV2StatusUpdate {", (v) => ({ node: v.id === "PVTSU_1" ? NODE : null })],
    ];
    const dry = fakeGithub(routes);
    expect(await call("delete_project_status_update", { statusUpdateId: "PVTSU_1" }, dry.ctx)).toMatchObject({
      deleted: false,
      wouldDelete: { id: "PVTSU_1", status: "ON_TRACK", body: "Fine" },
    });
    await expect(call("delete_project_status_update", { statusUpdateId: "nope" }, dry.ctx)).rejects.toThrow(
      'No project status update with the ID "nope"',
    );
    expect(dry.mutations()).toHaveLength(0);

    const gh = fakeGithub(routes);
    const result = await call("delete_project_status_update", { statusUpdateId: "PVTSU_1", confirm: true }, gh.ctx);
    expect(gh.calls).toHaveLength(1);
    expect(gh.calls[0].query).toContain("mutation($input: DeleteProjectV2StatusUpdateInput!)");
    expect(gh.calls[0].variables).toEqual({ input: { statusUpdateId: "PVTSU_1" } });
    expect(result).toEqual({ deleted: true, deletedStatusUpdateId: "PVTSU_1", project: { id: PROJECT_ID } });
  });
});

describe("update_project_collaborators", () => {
  it("resolves users and teams to IDs and sends their roles", async () => {
    const gh = fakeGithub([
      [
        "updateProjectV2Collaborators(",
        () => ({
          updateProjectV2Collaborators: {
            collaborators: {
              totalCount: 2,
              nodes: [
                { __typename: "User", login: "hubot" },
                { __typename: "Team", slug: "core", organization: { login: "acme" } },
              ],
            },
          },
        }),
      ],
      ["user(login: $login)", (v) => ({ user: { id: `U_${v.login}`, login: v.login } })],
      ["team(slug: $slug)", () => ({ organization: { team: { id: "T_1", slug: "core", name: "Core" } } })],
    ]);
    const result = await call(
      "update_project_collaborators",
      {
        projectId: PROJECT_ID,
        collaborators: [
          { user: "hubot", role: "writer" },
          { team: "acme/core", role: "ADMIN" },
          { user: "old", role: "NONE" },
        ],
      },
      gh.ctx,
    );
    expect(gh.mutations()[0].query).toContain("mutation($input: UpdateProjectV2CollaboratorsInput!)");
    expect(gh.mutations()[0].variables).toEqual({
      input: {
        projectId: PROJECT_ID,
        collaborators: [
          { userId: "U_hubot", role: "WRITER" },
          { teamId: "T_1", role: "ADMIN" },
          { userId: "U_old", role: "NONE" },
        ],
      },
    });
    expect(result).toEqual({
      projectId: PROJECT_ID,
      applied: [
        { user: "hubot", role: "WRITER" },
        { team: "acme/core", role: "ADMIN" },
        { user: "old", role: "NONE" },
      ],
      collaborators: [{ user: "hubot" }, { team: "acme/core" }],
      collaboratorCount: 2,
    });
  });

  // Seen live on an organization project: its creator is listed whatever role is sent.
  it("says so when a collaborator set to NONE is still listed", async () => {
    const gh = fakeGithub([
      [
        "updateProjectV2Collaborators(",
        () => ({
          updateProjectV2Collaborators: {
            collaborators: { totalCount: 1, nodes: [{ __typename: "User", login: "Creator" }] },
          },
        }),
      ],
      ["user(login: $login)", (v) => ({ user: { id: `U_${v.login}`, login: v.login } })],
    ]);
    const result = await call(
      "update_project_collaborators",
      { projectId: PROJECT_ID, collaborators: [{ user: "creator", role: "NONE" }, { user: "gone", role: "NONE" }] },
      gh.ctx,
    );
    expect(result.collaborators).toEqual([{ user: "Creator" }]);
    expect(result.stillListed).toEqual([{ user: "creator" }]);
    expect(result.note).toContain("still lists");
    expect(result.note).toContain("created the project");
  });

  it("validates every entry before the first lookup", async () => {
    const gh = fakeGithub([["user(login: $login)", () => ({ user: null })]]);
    const base = { projectId: PROJECT_ID };
    await expect(call("update_project_collaborators", base, gh.ctx)).rejects.toThrow("'collaborators'");
    await expect(
      call("update_project_collaborators", { ...base, collaborators: [{ user: "a", role: "OWNER" }] }, gh.ctx),
    ).rejects.toThrow("Invalid role 'OWNER'");
    await expect(
      call("update_project_collaborators", { ...base, collaborators: [{ user: "a", role: "READER" }, { role: "READER" }] }, gh.ctx),
    ).rejects.toThrow("exactly one of 'user'");
    await expect(
      call("update_project_collaborators", { ...base, collaborators: [{ user: "a", team: "o/t", role: "READER" }] }, gh.ctx),
    ).rejects.toThrow("exactly one of 'user'");
    expect(gh.calls).toHaveLength(0);

    await expect(
      call("update_project_collaborators", { ...base, collaborators: [{ user: "ghost", role: "READER" }] }, gh.ctx),
    ).rejects.toThrow('No user with the login "ghost"');
    expect(gh.mutations()).toHaveLength(0);
  });
});

describe("workflows", () => {
  it("lists workflows in number order", async () => {
    const gh = fakeGithub([
      LOOKUP_BY_NUMBER,
      [
        "workflows(first: 100)",
        () => ({
          node: {
            id: PROJECT_ID,
            number: 7,
            title: "Roadmap",
            workflows: {
              totalCount: 2,
              nodes: [
                { id: "PWF_2", number: 2, name: "Pull request merged", enabled: false },
                { id: "PWF_1", number: 1, name: "Item closed", enabled: true },
              ],
            },
          },
        }),
      ],
    ]);
    const result = await call("list_project_workflows", { owner: "acme", projectNumber: 7 }, gh.ctx);
    expect(gh.mutations()).toHaveLength(0);
    expect(result).toEqual({
      project: { id: PROJECT_ID, number: 7, title: "Roadmap" },
      workflows: [
        { id: "PWF_1", number: 1, name: "Item closed", enabled: true },
        { id: "PWF_2", number: 2, name: "Pull request merged", enabled: false },
      ],
    });
  });

  it("deletes a workflow only with confirm: true", async () => {
    const routes: Route[] = [
      [
        "deleteProjectV2Workflow(",
        () => ({ deleteProjectV2Workflow: { deletedWorkflowId: "PWF_1", projectV2: { id: PROJECT_ID } } }),
      ],
      ["... on ProjectV2Workflow {", () => ({ node: { id: "PWF_1", number: 1, name: "Item closed", enabled: true } })],
    ];
    const dry = fakeGithub(routes);
    expect(await call("delete_project_workflow", { workflowId: "PWF_1" }, dry.ctx)).toMatchObject({
      deleted: false,
      wouldDelete: { id: "PWF_1", name: "Item closed" },
    });
    expect(dry.mutations()).toHaveLength(0);

    const gh = fakeGithub(routes);
    const result = await call("delete_project_workflow", { workflowId: "PWF_1", confirm: true }, gh.ctx);
    expect(gh.calls).toHaveLength(1);
    expect(gh.calls[0].query).toContain("mutation($input: DeleteProjectV2WorkflowInput!)");
    expect(gh.calls[0].variables).toEqual({ input: { workflowId: "PWF_1" } });
    expect(result).toEqual({ deleted: true, deletedWorkflowId: "PWF_1", project: { id: PROJECT_ID } });
  });
});

describe("projectAdminTools", () => {
  it("exposes every tool once", () => {
    const names = projectAdminTools.map((t) => t.definition.name);
    expect(names).toEqual([
      "close_project",
      "reopen_project",
      "delete_project",
      "copy_project",
      "mark_project_as_template",
      "unmark_project_as_template",
      "link_project_to_repository",
      "unlink_project_from_repository",
      "link_project_to_team",
      "unlink_project_from_team",
      "create_project_view",
      "update_project_view",
      "delete_project_view",
      "update_project_status_update",
      "delete_project_status_update",
      "update_project_collaborators",
      "list_project_workflows",
      "delete_project_workflow",
    ]);
    for (const tool of projectAdminTools) {
      expect(tool.definition.inputSchema.type).toBe("object");
      expect(tool.definition.description!.length).toBeGreaterThan(20);
    }
  });
});
