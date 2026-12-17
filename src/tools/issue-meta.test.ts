import { describe, it, expect, vi } from "vitest";
import type { GraphQLFn } from "../lib/graphql.js";
import { closestNames, issueMetaTools, issueRefFromArgs } from "./issue-meta.js";
import { issueTools } from "./issues.js";
import { repositoryTools } from "./repositories.js";
import { createToolRegistry } from "./index.js";
import type { ToolContext, ToolModule } from "./registry.js";

// ---------------------------------------------------------------------------
// A fake GitHub: routes each request on the text of its query.
// ---------------------------------------------------------------------------

type Responder = (variables: any, query: string) => unknown;
type Route = [pattern: RegExp, respond: Responder];

function apiError(type: string, message: string, extra: Record<string, unknown> = {}) {
  return Object.assign(new Error(message), { errors: [{ type, message, ...extra }] });
}

function fakeGithub(routes: Route[]) {
  const calls: Array<{ query: string; variables: any }> = [];
  const graphql = vi.fn(async (query: string, variables: any) => {
    calls.push({ query, variables });
    for (const [pattern, respond] of routes) {
      if (pattern.test(query)) return respond(variables, query);
    }
    throw new Error(`fakeGithub: no route for query: ${query.replace(/\s+/g, " ").slice(0, 120)}`);
  });
  const ctx = {
    graphql: graphql as unknown as GraphQLFn,
    rest: vi.fn(),
    auth: { status: vi.fn() },
  } as unknown as ToolContext;
  return {
    ctx,
    calls,
    /** Calls whose query matches, in order. */
    sent: (pattern: RegExp) => calls.filter((call) => pattern.test(call.query)),
    mutations: () => calls.filter((call) => /^\s*mutation/.test(call.query)),
  };
}

async function run(module: ToolModule, name: string, args: Record<string, unknown>, ctx: ToolContext) {
  const entry = module.find((tool) => tool.definition.name === name);
  if (!entry) throw new Error(`no tool ${name}`);
  const result = await entry.handler(args, ctx);
  return JSON.parse(result.content[0].text);
}

const meta = (name: string, args: Record<string, unknown>, ctx: ToolContext) =>
  run(issueMetaTools, name, args, ctx);

// Routes shared by most tests -------------------------------------------------

const ISSUE = { __typename: "Issue", id: "I_31", number: 31, title: "An issue", url: "https://gh/o/r/issues/31" };
const PULL = { __typename: "PullRequest", id: "PR_34", number: 34, title: "A PR", url: "https://gh/o/r/pull/34" };

/** issueOrPullRequest lookups: #31 and #23 are issues, #34 is a pull request, anything else is missing. */
const lookupRoute: Route = [
  /issueOrPullRequest\(number: \$number\)/,
  ({ number }) => {
    if (number === 31) return { repository: { issueOrPullRequest: ISSUE } };
    if (number === 23) {
      return {
        repository: {
          issueOrPullRequest: { ...ISSUE, id: "I_23", number: 23, url: "https://gh/o/r/issues/23" },
        },
      };
    }
    if (number === 34) return { repository: { issueOrPullRequest: PULL } };
    throw apiError("NOT_FOUND", `Could not resolve to an issue or pull request with the number of ${number}.`);
  },
];

const SMALL_LABELS = [
  { id: "L_bug", name: "bug" },
  { id: "L_enh", name: "enhancement" },
  { id: "L_gfi", name: "good first issue" },
];

function labelsRoute(labels: Array<{ id: string; name: string }>): Route {
  return [
    /labels\(first: \$first, after: \$after/,
    ({ first, after }) => {
      const start = after ? Number(after) : 0;
      const end = Math.min(start + first, labels.length);
      return {
        repository: {
          id: "R_1",
          labels: {
            nodes: labels.slice(start, end),
            pageInfo: { hasNextPage: end < labels.length, endCursor: String(end) },
          },
        },
      };
    },
  ];
}

const TYPES = [
  { id: "IT_task", name: "Task", description: null, isEnabled: true },
  { id: "IT_bug", name: "Bug", description: null, isEnabled: true },
  { id: "IT_feature", name: "Feature", description: null, isEnabled: true },
];

function issueTypesRoute(
  types: typeof TYPES | null,
  owner: { __typename: string; login: string } = { __typename: "Organization", login: "o" }
): Route {
  return [
    /issueTypes\(first: 100\)/,
    () => ({ repository: { owner, issueTypes: types === null ? null : { nodes: types } } }),
  ];
}

const usersRoute: Route = [
  /user\(login: \$login\)/,
  ({ login }) => {
    if (login === "ghost-zzz") {
      throw apiError("NOT_FOUND", "Could not resolve to a User with the login of 'ghost-zzz'.");
    }
    if (login === "an-org") return { user: null };
    return { user: { id: `U_${login.toLowerCase()}`, login } };
  },
];

// ---------------------------------------------------------------------------

describe("issue references", () => {
  it("accepts owner/repo#n, a URL, and owner + repo + issueNumber", () => {
    const want = { owner: "o", repo: "r", number: 31 };
    expect(issueRefFromArgs({ issue: "o/r#31" })).toEqual(want);
    expect(issueRefFromArgs({ issue: "https://github.com/o/r/pull/31/files" })).toEqual(want);
    expect(issueRefFromArgs({ owner: "o", repo: "r", issueNumber: 31 })).toEqual(want);
    expect(issueRefFromArgs({ owner: "o", repo: "r", issueNumber: "31" })).toEqual(want);
    expect(issueRefFromArgs({ owner: "o", repo: "r", issue: "#31" })).toEqual(want);
    expect(issueRefFromArgs({ owner: "o", repo: "r", issue: 31 })).toEqual(want);
    // A full reference wins over owner/repo given next to it.
    expect(issueRefFromArgs({ owner: "x", repo: "y", issue: "o/r#31" })).toEqual(want);
  });

  it("explains what is missing", () => {
    expect(() => issueRefFromArgs({ owner: "o", repo: "r" })).toThrow(/pass 'issue' as owner\/repo#123/);
    expect(() => issueRefFromArgs({ issue: 31 })).toThrow(/bare number needs 'owner' and 'repo'/);
    expect(() => issueRefFromArgs({ issue: "nonsense" })).toThrow(/Cannot parse/);
  });

  it("turns the API's NOT_FOUND into one clear message", async () => {
    const gh = fakeGithub([lookupRoute]);
    await expect(meta("add_assignees", { issue: "o/r#999", assignees: ["a"] }, gh.ctx)).rejects.toThrow(
      "No issue or pull request #999 in o/r"
    );
  });
});

describe("set_issue_type", () => {
  const typeMutation: Route = [
    /updateIssueIssueType/,
    ({ issueTypeId }) => ({
      updateIssueIssueType: {
        issue: {
          number: 31,
          url: ISSUE.url,
          issueType: issueTypeId ? { id: issueTypeId, name: TYPES.find((t) => t.id === issueTypeId)!.name } : null,
        },
      },
    }),
  ];

  it("sets the type by name, case-insensitively", async () => {
    const gh = fakeGithub([typeMutation, lookupRoute, issueTypesRoute(TYPES)]);
    const result = await meta("set_issue_type", { issue: "o/r#31", type: "bUg" }, gh.ctx);

    expect(result).toEqual({ type: "Issue", number: 31, url: ISSUE.url, issueType: "Bug" });
    expect(gh.mutations()).toHaveLength(1);
    expect(gh.mutations()[0].variables).toEqual({ issueId: "I_31", issueTypeId: "IT_bug" });
    expect(gh.sent(/issueTypes\(first/)[0].variables).toEqual({ owner: "o", repo: "r" });
  });

  it.each([[null], [""], ["  "]])("clears the type with %j, without looking types up", async (type) => {
    const gh = fakeGithub([typeMutation, lookupRoute]);
    const result = await meta("set_issue_type", { owner: "o", repo: "r", issueNumber: 31, type }, gh.ctx);

    expect(result.issueType).toBeNull();
    expect(gh.mutations()[0].variables).toEqual({ issueId: "I_31", issueTypeId: null });
    expect(gh.calls).toHaveLength(2);
  });

  it("lists the available types for an unknown name and does not write", async () => {
    const gh = fakeGithub([typeMutation, lookupRoute, issueTypesRoute(TYPES)]);
    await expect(meta("set_issue_type", { issue: "o/r#31", type: "Epic" }, gh.ctx)).rejects.toThrow(
      'Issue type "Epic" not found in o/r. Available types: Task, Bug, Feature'
    );
    expect(gh.mutations()).toHaveLength(0);
  });

  it("does not offer or accept a disabled type", async () => {
    const types = [TYPES[0], { ...TYPES[1], isEnabled: false }];
    const gh = fakeGithub([typeMutation, lookupRoute, issueTypesRoute(types)]);
    await expect(meta("set_issue_type", { issue: "o/r#31", type: "bug" }, gh.ctx)).rejects.toThrow(
      'Issue type "Bug" is disabled in o/r. Available types: Task'
    );
    expect(gh.mutations()).toHaveLength(0);
  });

  it("explains a user-owned repository where GitHub returns no issue types", async () => {
    const gh = fakeGithub([
      typeMutation,
      lookupRoute,
      issueTypesRoute(null, { __typename: "User", login: "octocat" }),
    ]);
    await expect(meta("set_issue_type", { issue: "o/r#31", type: "Bug" }, gh.ctx)).rejects.toThrow(
      /Issue types are not available on o\/r: .*user account "octocat"/
    );
    expect(gh.mutations()).toHaveLength(0);
  });

  it("explains an organization with no issue types enabled", async () => {
    const gh = fakeGithub([typeMutation, lookupRoute, issueTypesRoute([])]);
    await expect(meta("set_issue_type", { issue: "o/r#31", type: "Bug" }, gh.ctx)).rejects.toThrow(
      /No issue types are enabled on o\/r\. An owner of the organization "o" can add them/
    );
  });

  it("explains an organization repository where GitHub returns null", async () => {
    const gh = fakeGithub([typeMutation, lookupRoute, issueTypesRoute(null)]);
    await expect(meta("set_issue_type", { issue: "o/r#31", type: "Bug" }, gh.ctx)).rejects.toThrow(
      /Issue types are not available on o\/r: .*enabled for the organization "o"/
    );
  });

  it("reports a credential that may not read issue types", async () => {
    const gh = fakeGithub([
      typeMutation,
      lookupRoute,
      [
        /issueTypes\(first: 100\)/,
        () => {
          throw apiError("FORBIDDEN", "octocat does not have permission to retrieve issueType information.");
        },
      ],
    ]);
    await expect(meta("set_issue_type", { issue: "o/r#31", type: "Bug" }, gh.ctx)).rejects.toThrow(
      /Cannot read the issue types of o\/r: octocat does not have permission/
    );
  });

  it("refuses a pull request, which has no issue type", async () => {
    const gh = fakeGithub([typeMutation, lookupRoute, issueTypesRoute(TYPES)]);
    await expect(meta("set_issue_type", { issue: "o/r#34", type: "Bug" }, gh.ctx)).rejects.toThrow(
      "o/r#34 is a pull request; issue types (Task / Bug / Feature) apply to issues only."
    );
    expect(gh.calls).toHaveLength(1);
  });

  it("requires 'type' to be present", async () => {
    const gh = fakeGithub([lookupRoute]);
    await expect(meta("set_issue_type", { issue: "o/r#31" }, gh.ctx)).rejects.toThrow(
      /Missing required parameter: 'type'/
    );
    expect(gh.calls).toHaveLength(0);
  });
});

describe("labels", () => {
  const labelable = (names: string[]) => ({
    labels: { totalCount: names.length, nodes: names.map((name) => ({ name })) },
  });
  const mutationRoutes: Route[] = [
    [/addLabelsToLabelable/, () => ({ addLabelsToLabelable: { labelable: labelable(["bug", "enhancement"]) } })],
    [/removeLabelsFromLabelable/, () => ({ removeLabelsFromLabelable: { labelable: labelable(["bug"]) } })],
    [/clearLabelsFromLabelable/, () => ({ clearLabelsFromLabelable: { labelable: labelable([]) } })],
    [/updatePullRequest/, () => ({ updatePullRequest: { pullRequest: labelable(["bug"]) } })],
    [/updateIssue\(/, () => ({ updateIssue: { issue: labelable(["good first issue"]) } })],
    [
      /createLabel/,
      ({ name }) => ({ createLabel: { label: { id: `L_new_${name}`, name } } }),
    ],
  ];
  /** The read of the labels the issue holds before an add or remove. */
  const labelsBefore = (names: string[]): Route => [
    /node\(id: \$id\)[\s\S]*on Labelable/,
    () => ({ node: labelable(names) }),
  ];

  it("add_labels resolves names case-insensitively and keeps the repository's spelling", async () => {
    const gh = fakeGithub([...mutationRoutes, lookupRoute, labelsRoute(SMALL_LABELS), labelsBefore([])]);
    const result = await meta(
      "add_labels",
      { issue: "o/r#31", labels: ["BUG", "Enhancement", "bug"] },
      gh.ctx
    );

    expect(gh.mutations()).toHaveLength(1);
    expect(gh.mutations()[0].query).toContain("addLabelsToLabelable");
    expect(gh.mutations()[0].variables).toEqual({ id: "I_31", labelIds: ["L_bug", "L_enh"] });
    expect(result).toEqual({
      type: "Issue",
      number: 31,
      url: ISSUE.url,
      added: ["bug", "enhancement"],
      alreadyPresent: [],
      labels: ["bug", "enhancement"],
    });
  });

  // Found in the live run: `added` and `removed` echoed the request, so adding a
  // label the issue already had, or removing one it did not have, read as a change.
  it("add_labels tells newly added labels from the ones already there", async () => {
    const gh = fakeGithub([...mutationRoutes, lookupRoute, labelsRoute(SMALL_LABELS), labelsBefore(["bug"])]);
    const result = await meta("add_labels", { issue: "o/r#31", labels: ["Bug", "enhancement"] }, gh.ctx);
    expect(gh.sent(/on Labelable/)[0].variables).toEqual({ id: "I_31" });
    // The read comes before the write.
    expect(gh.calls.findIndex((c) => /on Labelable/.test(c.query))).toBeLessThan(
      gh.calls.findIndex((c) => /addLabelsToLabelable/.test(c.query))
    );
    expect(result).toMatchObject({
      added: ["enhancement"],
      alreadyPresent: ["bug"],
      labels: ["bug", "enhancement"],
    });
  });

  it("remove_labels tells removed labels from the ones that were not there", async () => {
    const gh = fakeGithub([
      ...mutationRoutes,
      lookupRoute,
      labelsRoute(SMALL_LABELS),
      labelsBefore(["bug", "enhancement"]),
    ]);
    const result = await meta(
      "remove_labels",
      { issue: "o/r#31", labels: ["enhancement", "Good First Issue"] },
      gh.ctx
    );
    expect(gh.mutations()[0].variables).toEqual({ id: "I_31", labelIds: ["L_enh", "L_gfi"] });
    expect(result).toEqual({
      type: "Issue",
      number: 31,
      url: ISSUE.url,
      removed: ["enhancement"],
      notPresent: ["good first issue"],
      labels: ["bug"],
    });
  });

  it("set_labels does not read the labels first", async () => {
    const gh = fakeGithub([...mutationRoutes, lookupRoute, labelsRoute(SMALL_LABELS)]);
    await meta("set_labels", { issue: "o/r#31", labels: ["bug"] }, gh.ctx);
    expect(gh.sent(/on Labelable/)).toHaveLength(0);
  });

  it("finds a label beyond the first 100 by paging", async () => {
    const many = Array.from({ length: 250 }, (_, i) => ({ id: `L_${i}`, name: `label-${i}` }));
    const gh = fakeGithub([...mutationRoutes, lookupRoute, labelsRoute(many), labelsBefore([])]);
    await meta("add_labels", { issue: "o/r#34", labels: ["LABEL-249", "label-100"] }, gh.ctx);

    const pages = gh.sent(/labels\(first: \$first/);
    expect(pages.map((page) => page.variables.after)).toEqual([null, "100", "200"]);
    expect(gh.mutations()[0].variables).toEqual({ id: "PR_34", labelIds: ["L_249", "L_100"] });
  });

  it("fails on an unknown name with the closest and the available labels, without writing", async () => {
    const gh = fakeGithub([...mutationRoutes, lookupRoute, labelsRoute(SMALL_LABELS)]);
    await expect(
      meta("add_labels", { issue: "o/r#31", labels: ["bug", "enhancment", "zzz"] }, gh.ctx)
    ).rejects.toThrow(
      'Unknown labels in o/r: "enhancment" (closest: enhancement); "zzz" (nothing similar). Available labels: bug, enhancement, good first issue. Pass createMissing: true to create missing labels.'
    );
    expect(gh.mutations()).toHaveLength(0);
  });

  it("does not dump every label of a large repository into the error", async () => {
    const many = Array.from({ length: 120 }, (_, i) => ({ id: `L_${i}`, name: `area-${i}` }));
    const gh = fakeGithub([...mutationRoutes, lookupRoute, labelsRoute([...many, ...SMALL_LABELS])]);
    await expect(meta("add_labels", { issue: "o/r#31", labels: ["bugg"] }, gh.ctx)).rejects.toThrow(
      /"bugg" \(closest: bug\)\. The repository has 123 labels; get_repository_info lists them\./
    );
  });

  it("creates missing labels only when createMissing is true", async () => {
    const gh = fakeGithub([...mutationRoutes, lookupRoute, labelsRoute(SMALL_LABELS), labelsBefore([])]);

    await expect(
      meta("add_labels", { issue: "o/r#31", labels: ["triage"], createMissing: "true" }, gh.ctx)
    ).rejects.toThrow(/Unknown label in o\/r: "triage"/);
    expect(gh.mutations()).toHaveLength(0);

    const result = await meta(
      "add_labels",
      { issue: "o/r#31", labels: ["bug", "triage"], createMissing: true },
      gh.ctx
    );
    const [create, add] = gh.mutations();
    expect(create.query).toContain("createLabel");
    expect(create.variables).toEqual({ repositoryId: "R_1", name: "triage", color: "ededed" });
    expect(add.variables).toEqual({ id: "I_31", labelIds: ["L_bug", "L_new_triage"] });
    expect(result.createdLabels).toEqual(["triage"]);
  });

  it("remove_labels removes by name and never creates", async () => {
    const gh = fakeGithub([
      ...mutationRoutes,
      lookupRoute,
      labelsRoute(SMALL_LABELS),
      labelsBefore(["bug", "enhancement"]),
    ]);
    const result = await meta(
      "remove_labels",
      { owner: "o", repo: "r", issueNumber: 31, labels: ["Enhancement"] },
      gh.ctx
    );
    expect(gh.mutations()[0].query).toContain("removeLabelsFromLabelable");
    expect(gh.mutations()[0].variables).toEqual({ id: "I_31", labelIds: ["L_enh"] });
    expect(result).toMatchObject({ removed: ["enhancement"], notPresent: [], labels: ["bug"] });

    const refusal = meta(
      "remove_labels",
      { issue: "o/r#31", labels: ["nope"], createMissing: true },
      gh.ctx
    );
    await expect(refusal).rejects.toThrow(/Unknown label/);
    // It cannot create labels, so it must not suggest the option.
    await expect(refusal).rejects.not.toThrow(/createMissing/);
    expect(gh.sent(/createLabel/)).toHaveLength(0);
  });

  it("set_labels replaces the labels of an issue through updateIssue", async () => {
    const gh = fakeGithub([...mutationRoutes, lookupRoute, labelsRoute(SMALL_LABELS)]);
    const result = await meta("set_labels", { issue: "o/r#31", labels: ["Good First Issue"] }, gh.ctx);
    expect(gh.mutations()[0].query).toContain("updateIssue(input: { id: $id, labelIds: $labelIds })");
    expect(gh.mutations()[0].variables).toEqual({ id: "I_31", labelIds: ["L_gfi"] });
    expect(result).toEqual({ type: "Issue", number: 31, url: ISSUE.url, labels: ["good first issue"] });
  });

  it("set_labels replaces the labels of a pull request through updatePullRequest", async () => {
    const gh = fakeGithub([...mutationRoutes, lookupRoute, labelsRoute(SMALL_LABELS)]);
    await meta("set_labels", { issue: "o/r#34", labels: ["bug"] }, gh.ctx);
    expect(gh.mutations()[0].query).toContain("updatePullRequest(input: { pullRequestId: $id, labelIds: $labelIds })");
    expect(gh.mutations()[0].variables).toEqual({ id: "PR_34", labelIds: ["L_bug"] });
  });

  it("set_labels with an empty array clears every label", async () => {
    const gh = fakeGithub([...mutationRoutes, lookupRoute]);
    const result = await meta("set_labels", { issue: "o/r#31", labels: [] }, gh.ctx);
    expect(gh.mutations()[0].query).toContain("clearLabelsFromLabelable");
    expect(gh.mutations()[0].variables).toEqual({ id: "I_31" });
    expect(result.labels).toEqual([]);
  });

  it("rejects missing or malformed label lists before any request", async () => {
    const gh = fakeGithub([]);
    await expect(meta("add_labels", { issue: "o/r#31" }, gh.ctx)).rejects.toThrow(/'labels' must be an array/);
    await expect(meta("add_labels", { issue: "o/r#31", labels: [] }, gh.ctx)).rejects.toThrow(/at least one label/);
    await expect(meta("set_labels", { issue: "o/r#31" }, gh.ctx)).rejects.toThrow(/'labels' must be an array/);
    await expect(meta("add_labels", { issue: "o/r#31", labels: ["ok", 3] }, gh.ctx)).rejects.toThrow(/non-empty strings/);
    expect(gh.calls).toHaveLength(0);
  });

  it("ranks close label names", () => {
    expect(closestNames("bugg", ["enhancement", "bug", "debugging"])).toEqual(["bug", "debugging"]);
    expect(closestNames("zzz", ["bug", "enhancement"])).toEqual([]);
  });
});

describe("assignees", () => {
  const assignable = (logins: string[]) => ({ assignees: { nodes: logins.map((login) => ({ login })) } });
  const routes: Route[] = [
    [/addAssigneesToAssignable/, () => ({ addAssigneesToAssignable: { assignable: assignable(["octocat", "hubot"]) } })],
    [/removeAssigneesFromAssignable/, () => ({ removeAssigneesFromAssignable: { assignable: assignable([]) } })],
    lookupRoute,
    usersRoute,
  ];
  /** The read of the assignees before an add or remove. */
  const assigneesBefore = (logins: string[]): Route => [
    /node\(id: \$id\)[\s\S]*on Assignable/,
    () => ({ node: assignable(logins) }),
  ];

  it("add_assignees resolves logins to IDs", async () => {
    const gh = fakeGithub([...routes, assigneesBefore([])]);
    const result = await meta("add_assignees", { issue: "o/r#31", assignees: ["@octocat", "hubot"] }, gh.ctx);
    expect(gh.sent(/user\(login/).map((call) => call.variables.login)).toEqual(["octocat", "hubot"]);
    expect(gh.mutations()[0].variables).toEqual({ id: "I_31", assigneeIds: ["U_octocat", "U_hubot"] });
    expect(result).toEqual({
      type: "Issue",
      number: 31,
      url: ISSUE.url,
      added: ["octocat", "hubot"],
      alreadyPresent: [],
      assignees: ["octocat", "hubot"],
    });
  });

  it("add_assignees tells new assignees from the ones already assigned", async () => {
    const gh = fakeGithub([...routes, assigneesBefore(["Octocat"])]);
    const result = await meta("add_assignees", { issue: "o/r#31", assignees: ["octocat", "hubot"] }, gh.ctx);
    expect(gh.sent(/on Assignable/)[0].variables).toEqual({ id: "I_31" });
    expect(result).toMatchObject({ added: ["hubot"], alreadyPresent: ["octocat"] });
  });

  it("remove_assignees works on a pull request", async () => {
    const gh = fakeGithub([...routes, assigneesBefore(["octocat"])]);
    const result = await meta("remove_assignees", { issue: "o/r#34", assignees: "octocat" }, gh.ctx);
    expect(gh.mutations()[0].query).toContain("removeAssigneesFromAssignable");
    expect(gh.mutations()[0].variables).toEqual({ id: "PR_34", assigneeIds: ["U_octocat"] });
    expect(result).toMatchObject({ type: "PullRequest", removed: ["octocat"], notPresent: [], assignees: [] });
  });

  it("remove_assignees reports a login that was not assigned as notPresent, not removed", async () => {
    const gh = fakeGithub([...routes, assigneesBefore([])]);
    const result = await meta("remove_assignees", { issue: "o/r#31", assignees: ["octocat"] }, gh.ctx);
    expect(result).toEqual({
      type: "Issue",
      number: 31,
      url: ISSUE.url,
      removed: [],
      notPresent: ["octocat"],
      assignees: [],
    });
  });

  it("names every unknown login and does not write", async () => {
    const gh = fakeGithub(routes);
    await expect(
      meta("add_assignees", { issue: "o/r#31", assignees: ["octocat", "ghost-zzz", "an-org"] }, gh.ctx)
    ).rejects.toThrow(/No GitHub user with the logins: ghost-zzz, an-org\./);
    expect(gh.mutations()).toHaveLength(0);
  });
});

describe("update_issue", () => {
  const issue = (over: Record<string, unknown> = {}) => ({
    number: 31,
    url: ISSUE.url,
    title: "An issue",
    state: "OPEN",
    stateReason: null,
    ...over,
  });
  const routes = (over: Route[] = []): Route[] => [
    ...over,
    [/updateIssue\(/, ({ title }) => ({ updateIssue: { issue: issue({ title: title ?? "An issue" }) } })],
    [
      /closeIssue/,
      ({ stateReason }) => ({
        closeIssue: { issue: issue({ state: "CLOSED", stateReason: stateReason ?? "COMPLETED" }) },
      }),
    ],
    [/reopenIssue/, () => ({ reopenIssue: { issue: issue({ stateReason: "REOPENED" }) } })],
    [
      /updatePullRequest/,
      ({ state }) => ({
        updatePullRequest: { pullRequest: { number: 34, url: PULL.url, title: "A PR", state: state ?? "OPEN" } },
      }),
    ],
    lookupRoute,
  ];

  it("sends only the fields that were passed", async () => {
    const gh = fakeGithub(routes());
    const result = await meta("update_issue", { issue: "o/r#31", title: " New title " }, gh.ctx);

    const [mutation] = gh.mutations();
    expect(gh.mutations()).toHaveLength(1);
    expect(mutation.variables).toEqual({ id: "I_31", title: "New title" });
    expect(mutation.query).not.toContain("$body");
    expect(mutation.query).not.toContain("body:");
    expect(result).toMatchObject({ type: "Issue", number: 31, title: "New title", changed: ["title"] });
  });

  it("can clear the body with an empty string", async () => {
    const gh = fakeGithub(routes());
    await meta("update_issue", { issue: "o/r#31", body: "" }, gh.ctx);
    expect(gh.mutations()[0].variables).toEqual({ id: "I_31", body: "" });
    expect(gh.mutations()[0].query).not.toContain("$title");
  });

  it.each([
    ["not_planned", "NOT_PLANNED"],
    ["Not Planned", "NOT_PLANNED"],
    ["completed", "COMPLETED"],
    ["duplicate", "DUPLICATE"],
  ])("closes an issue with the reason %s", async (given, sent) => {
    const gh = fakeGithub(routes());
    const result = await meta("update_issue", { issue: "o/r#31", state: "closed", stateReason: given }, gh.ctx);
    expect(gh.mutations()).toHaveLength(1);
    expect(gh.mutations()[0].query).toContain("closeIssue");
    expect(gh.mutations()[0].variables).toEqual({ issueId: "I_31", stateReason: sent });
    expect(result).toMatchObject({ state: "CLOSED", stateReason: sent, changed: ["state"] });
  });

  it("closes without a reason and leaves the default to GitHub", async () => {
    const gh = fakeGithub(routes());
    await meta("update_issue", { issue: "o/r#31", state: "closed" }, gh.ctx);
    expect(gh.mutations()[0].variables).toEqual({ issueId: "I_31" });
    expect(gh.mutations()[0].query).not.toContain("stateReason:");
  });

  it("closes as a duplicate of another issue, resolving it first", async () => {
    const gh = fakeGithub(routes());
    await meta("update_issue", { issue: "o/r#31", duplicateOf: "#23" }, gh.ctx);
    expect(gh.mutations()[0].variables).toEqual({
      issueId: "I_31",
      stateReason: "DUPLICATE",
      duplicateIssueId: "I_23",
    });
  });

  it("reopens an issue", async () => {
    const gh = fakeGithub(routes());
    const result = await meta("update_issue", { issue: "o/r#31", state: "open" }, gh.ctx);
    expect(gh.mutations()[0].query).toContain("reopenIssue");
    expect(result).toMatchObject({ state: "OPEN", changed: ["state"] });
  });

  it("updates the text, then the state, and returns the final issue", async () => {
    const gh = fakeGithub(routes());
    const result = await meta(
      "update_issue",
      { issue: "o/r#31", title: "T", body: "B", state: "closed", stateReason: "completed" },
      gh.ctx
    );
    expect(gh.mutations().map((m) => /(\w+)\(input/.exec(m.query)![1])).toEqual(["updateIssue", "closeIssue"]);
    expect(result).toMatchObject({ state: "CLOSED", changed: ["title", "body", "state"] });
  });

  it("says what was already changed when the state step fails", async () => {
    const gh = fakeGithub(
      routes([
        [
          /closeIssue/,
          () => {
            throw new Error("boom");
          },
        ],
      ])
    );
    await expect(
      meta("update_issue", { issue: "o/r#31", title: "T", state: "closed" }, gh.ctx)
    ).rejects.toThrow("Issue o/r#31: title updated, but closing it failed: boom");
  });

  it("closes and retitles a pull request in one updatePullRequest", async () => {
    const gh = fakeGithub(routes());
    const result = await meta("update_issue", { issue: "o/r#34", title: "T", state: "closed" }, gh.ctx);
    expect(gh.mutations()).toHaveLength(1);
    expect(gh.mutations()[0].query).toContain("updatePullRequest");
    expect(gh.mutations()[0].variables).toEqual({ id: "PR_34", title: "T", state: "CLOSED" });
    expect(result).toMatchObject({ type: "PullRequest", state: "CLOSED", changed: ["title", "state"] });
  });

  it("rejects close reasons on a pull request and contradictory input, without writing", async () => {
    const gh = fakeGithub(routes());
    await expect(
      meta("update_issue", { issue: "o/r#34", stateReason: "not_planned" }, gh.ctx)
    ).rejects.toThrow(/is a pull request: it can be closed or reopened/);
    await expect(
      meta("update_issue", { issue: "o/r#31", state: "open", stateReason: "completed" }, gh.ctx)
    ).rejects.toThrow(/only apply when closing/);
    await expect(
      meta("update_issue", { issue: "o/r#31", stateReason: "completed", duplicateOf: 23 }, gh.ctx)
    ).rejects.toThrow(/'duplicateOf' needs stateReason "duplicate"/);
    await expect(meta("update_issue", { issue: "o/r#31", state: "merged" }, gh.ctx)).rejects.toThrow(
      /'state' must be "open" or "closed"/
    );
    await expect(meta("update_issue", { issue: "o/r#31", stateReason: "wontfix" }, gh.ctx)).rejects.toThrow(
      /'stateReason' must be/
    );
    await expect(meta("update_issue", { issue: "o/r#31" }, gh.ctx)).rejects.toThrow(/Nothing to update/);
    await expect(meta("update_issue", { issue: "o/r#31", title: "" }, gh.ctx)).rejects.toThrow(/'title' must be/);
    expect(gh.mutations()).toHaveLength(0);
  });
});

describe("blocked-by dependencies", () => {
  const payload = {
    issue: {
      number: 31,
      url: ISSUE.url,
      blockedBy: {
        nodes: [{ number: 23, title: "Blocker", url: "https://gh/o/r/issues/23", repository: { nameWithOwner: "o/r" } }],
      },
    },
  };
  const BLOCKER = { id: "I_23", ...payload.issue.blockedBy.nodes[0] };
  /** The read of what the issue is blocked by, before the write. */
  const blockedByNow = (nodes: unknown[], hasNextPage = false): Route => [
    /query BlockedByNow/,
    () => ({ node: { blockedBy: { nodes, pageInfo: { hasNextPage } } } }),
  ];
  const routes: Route[] = [
    [/addBlockedBy/, () => ({ addBlockedBy: payload })],
    [/removeBlockedBy/, () => ({ removeBlockedBy: { issue: { ...payload.issue, blockedBy: { nodes: [] } } } })],
    lookupRoute,
  ];

  it("add_blocked_by resolves both issues", async () => {
    const gh = fakeGithub([...routes, blockedByNow([])]);
    const result = await meta("add_blocked_by", { issue: "o/r#31", blockedBy: 23 }, gh.ctx);
    expect(gh.sent(/BlockedByNow/)[0].variables).toEqual({ id: "I_31" });
    expect(gh.mutations()[0].variables).toEqual({ issueId: "I_31", blockingIssueId: "I_23" });
    expect(result).toEqual({
      number: 31,
      url: ISSUE.url,
      changed: true,
      added: "o/r#23",
      blockedBy: [{ issue: "o/r#23", title: "Blocker", url: "https://gh/o/r/issues/23" }],
    });
  });

  it("remove_blocked_by accepts a full reference", async () => {
    const gh = fakeGithub([...routes, blockedByNow([BLOCKER])]);
    const result = await meta("remove_blocked_by", { issue: "o/r#31", blockedBy: "o/r#23" }, gh.ctx);
    expect(gh.mutations()[0].query).toContain("removeBlockedBy");
    expect(result).toMatchObject({ changed: true, removed: "o/r#23", blockedBy: [] });
  });

  // Found in the live run: a repeated add failed with GitHub's bare
  // "Target issue has already been taken".
  it("add_blocked_by is idempotent: an existing blocker is a success with changed: false", async () => {
    const gh = fakeGithub([...routes, blockedByNow([BLOCKER])]);
    const result = await meta("add_blocked_by", { issue: "o/r#31", blockedBy: 23 }, gh.ctx);
    expect(gh.mutations()).toHaveLength(0);
    expect(result).toEqual({
      number: 31,
      url: ISSUE.url,
      changed: false,
      alreadyPresent: "o/r#23",
      blockedBy: [{ issue: "o/r#23", title: "Blocker", url: "https://gh/o/r/issues/23" }],
    });
  });

  it("remove_blocked_by is idempotent: a blocker that is not there is a success with changed: false", async () => {
    const gh = fakeGithub([...routes, blockedByNow([])]);
    const result = await meta("remove_blocked_by", { issue: "o/r#31", blockedBy: 23 }, gh.ctx);
    expect(gh.mutations()).toHaveLength(0);
    expect(result).toEqual({
      number: 31,
      url: ISSUE.url,
      changed: false,
      notPresent: "o/r#23",
      blockedBy: [],
    });
  });

  it("add_blocked_by turns GitHub's 'already been taken' into changed: false when the read missed it", async () => {
    let reads = 0;
    const gh = fakeGithub([
      [/addBlockedBy/, () => { throw new Error("Target issue has already been taken"); }],
      lookupRoute,
      [
        /query BlockedByNow/,
        () => ({ node: { blockedBy: { nodes: ++reads === 1 ? [] : [BLOCKER], pageInfo: { hasNextPage: false } } } }),
      ],
    ]);
    const result = await meta("add_blocked_by", { issue: "o/r#31", blockedBy: 23 }, gh.ctx);
    expect(gh.mutations()).toHaveLength(1);
    expect(result).toMatchObject({
      changed: false,
      alreadyPresent: "o/r#23",
      blockedBy: [{ issue: "o/r#23", title: "Blocker", url: "https://gh/o/r/issues/23" }],
    });
  });

  it("does not swallow other blocked-by failures", async () => {
    const gh = fakeGithub([
      [/addBlockedBy/, () => { throw new Error("Resource not accessible by integration"); }],
      lookupRoute,
      blockedByNow([]),
    ]);
    await expect(meta("add_blocked_by", { issue: "o/r#31", blockedBy: 23 }, gh.ctx)).rejects.toThrow(
      /Resource not accessible/
    );
  });

  // GitHub accepts the removal of a blocker that is not there without an error
  // (seen live), so beyond the first 100 blockers only the count can tell.
  it("remove_blocked_by goes by the blocker count when the issue has more than 100 blockers", async () => {
    const removal = (totalCount: number): Route => [
      /removeBlockedBy/,
      () => ({ removeBlockedBy: { issue: { ...payload.issue, blockedBy: { totalCount, nodes: [] } } } }),
    ];
    const before: Route = [
      /query BlockedByNow/,
      () => ({ node: { blockedBy: { totalCount: 101, nodes: [], pageInfo: { hasNextPage: true } } } }),
    ];

    const removed = fakeGithub([removal(100), lookupRoute, before]);
    const first = await meta("remove_blocked_by", { issue: "o/r#31", blockedBy: 23 }, removed.ctx);
    expect(removed.mutations()).toHaveLength(1);
    expect(first).toMatchObject({ changed: true, removed: "o/r#23" });

    const absent = fakeGithub([removal(101), lookupRoute, before]);
    const second = await meta("remove_blocked_by", { issue: "o/r#31", blockedBy: 23 }, absent.ctx);
    expect(absent.mutations()).toHaveLength(1);
    expect(second).toMatchObject({ changed: false, notPresent: "o/r#23" });
    expect(second).not.toHaveProperty("removed");
  });

  it("does not turn a failed removal into a success", async () => {
    const gh = fakeGithub([
      [/removeBlockedBy/, () => { throw new Error("Target issue has already been taken"); }],
      lookupRoute,
      blockedByNow([BLOCKER]),
    ]);
    await expect(meta("remove_blocked_by", { issue: "o/r#31", blockedBy: 23 }, gh.ctx)).rejects.toThrow(
      /already been taken/
    );
  });

  it("refuses pull requests, self-blocking and a missing blocker", async () => {
    const gh = fakeGithub(routes);
    await expect(meta("add_blocked_by", { issue: "o/r#31", blockedBy: 34 }, gh.ctx)).rejects.toThrow(
      /o\/r#34 is a pull request; issue dependencies apply to issues only/
    );
    await expect(meta("add_blocked_by", { issue: "o/r#31", blockedBy: "#31" }, gh.ctx)).rejects.toThrow(
      /cannot be blocked by itself/
    );
    await expect(meta("add_blocked_by", { issue: "o/r#31" }, gh.ctx)).rejects.toThrow(
      /Missing required parameter: 'blockedBy'/
    );
    expect(gh.mutations()).toHaveLength(0);
  });
});

describe("create_issue (extended)", () => {
  const BASE = { owner: "o", repo: "r", title: "T", body: "B" };
  const PROJECT_3 = {
    id: "PVT_3",
    title: "Board",
    field: { id: "F_status", options: [{ id: "opt_todo", name: "Todo" }, { id: "opt_done", name: "Done" }] },
  };
  const PROJECT_9 = { id: "PVT_9", title: "Org board", field: null };

  const projectRoute: Route = [
    /projectV2\(number: \$number\)/,
    ({ owner, number }) => {
      if (owner === "o" && number === 3) return { repositoryOwner: { projectV2: PROJECT_3 } };
      if (owner === "acme" && number === 9) return { repositoryOwner: { projectV2: PROJECT_9 } };
      throw apiError("NOT_FOUND", "Could not resolve to a ProjectV2 with the number " + number);
    },
  ];

  /** `created` is merged into the issue createIssue returns. */
  const routes = (created: Record<string, unknown> = {}, over: Route[] = []): Route[] => [
    ...over,
    [
      /createIssue\(input:/,
      () => ({
        createIssue: { issue: { id: "I_7", number: 7, title: "T", url: "https://gh/o/r/issues/7", ...created } },
      }),
    ],
    [/addProjectV2ItemById/, ({ projectId }) => ({ addProjectV2ItemById: { item: { id: `ITEM_${projectId}` } } })],
    [/updateProjectV2ItemFieldValue/, ({ itemId }) => ({ updateProjectV2ItemFieldValue: { projectV2Item: { id: itemId } } })],
    [/milestone\(number: \$number\)/, () => ({ repository: { milestone: { id: "MI_3", title: "v1" } } })],
    lookupRoute,
    labelsRoute(SMALL_LABELS),
    issueTypesRoute(TYPES),
    usersRoute,
    projectRoute,
    [/repository\(owner: \$owner, name: \$repo\) \{\s+id\s+\}/, () => ({ repository: { id: "R_1" } })],
  ];

  const create = (args: Record<string, unknown>, gh: ReturnType<typeof fakeGithub>) =>
    run(issueTools, "create_issue", args, gh.ctx);

  it("keeps the original inputs, mutation and result unchanged", async () => {
    const gh = fakeGithub(routes());
    const result = await create(
      { ...BASE, milestoneNumber: 3, labelIds: ["L_x", "L_y"], assignees: ["octocat"] },
      gh
    );

    expect(result).toEqual({ id: "I_7", number: 7, title: "T", url: "https://gh/o/r/issues/7" });
    expect(gh.calls).toHaveLength(4);
    const [mutation] = gh.mutations();
    expect(mutation.variables).toEqual({
      repoId: "R_1",
      title: "T",
      body: "B",
      milestoneId: "MI_3",
      labelIds: ["L_x", "L_y"],
      assigneeIds: ["U_octocat"],
    });
    expect(mutation.query).toContain(
      "mutation($repoId: ID!, $title: String!, $body: String!, $milestoneId: ID, $labelIds: [ID!], $assigneeIds: [ID!]) {"
    );
    for (const extra of ["issueTypeId", "parentIssueId", "projectV2Ids", "projectItems", "issueType", "parent"]) {
      expect(mutation.query).not.toContain(extra);
    }
  });

  it("sends no optional IDs when only the required inputs are given", async () => {
    const gh = fakeGithub(routes());
    await create(BASE, gh);
    expect(gh.calls).toHaveLength(2);
    expect(gh.mutations()[0].variables).toEqual({
      repoId: "R_1",
      title: "T",
      body: "B",
      milestoneId: null,
      labelIds: [],
      assigneeIds: [],
    });
  });

  it("resolves label names and merges them with labelIds", async () => {
    const gh = fakeGithub(routes({ labels: { nodes: [{ name: "bug" }, { name: "enhancement" }] } }));
    const result = await create({ ...BASE, labelIds: ["L_x", "L_bug"], labels: ["BUG", "Enhancement"] }, gh);

    expect(gh.mutations()).toHaveLength(1);
    expect(gh.mutations()[0].variables.labelIds).toEqual(["L_x", "L_bug", "L_enh"]);
    expect(result.labels).toEqual(["bug", "enhancement"]);
  });

  it("creates nothing when a label name is unknown", async () => {
    const gh = fakeGithub(routes());
    await expect(create({ ...BASE, labels: ["nope"] }, gh)).rejects.toThrow(
      /Unknown label in o\/r: "nope".*Available labels: bug, enhancement, good first issue/
    );
    expect(gh.mutations()).toHaveLength(0);
  });

  it("sets the issue type natively through issueTypeId", async () => {
    const gh = fakeGithub(routes({ issueType: { name: "Feature" } }));
    const result = await create({ ...BASE, issueType: "feature" }, gh);

    const [mutation] = gh.mutations();
    expect(gh.mutations()).toHaveLength(1);
    expect(mutation.query).toContain("$issueTypeId: ID");
    expect(mutation.query).toContain("issueTypeId: $issueTypeId");
    expect(mutation.variables.issueTypeId).toBe("IT_feature");
    expect(result.issueType).toBe("Feature");
  });

  it("creates nothing when the issue type is unknown or unavailable", async () => {
    const gh = fakeGithub(routes());
    await expect(create({ ...BASE, issueType: "Epic" }, gh)).rejects.toThrow(/Available types: Task, Bug, Feature/);

    const none = fakeGithub(routes({}, [issueTypesRoute(null, { __typename: "User", login: "o" })]));
    await expect(create({ ...BASE, issueType: "Bug" }, none)).rejects.toThrow(/Issue types are not available on o\/r/);
    expect(gh.mutations()).toHaveLength(0);
    expect(none.mutations()).toHaveLength(0);
  });

  it("creates a sub-issue natively through parentIssueId", async () => {
    const gh = fakeGithub(routes({ parent: { number: 31, url: ISSUE.url } }));
    const result = await create({ ...BASE, parentIssue: "#31" }, gh);

    const [mutation] = gh.mutations();
    expect(gh.mutations()).toHaveLength(1);
    expect(mutation.query).toContain("parentIssueId: $parentIssueId");
    expect(mutation.variables.parentIssueId).toBe("I_31");
    expect(result.parentIssue).toEqual({ number: 31, url: ISSUE.url });
  });

  it("accepts a parent in another repository and refuses a pull request or a missing parent", async () => {
    const gh = fakeGithub(routes());
    await create({ ...BASE, parentIssue: "https://github.com/acme/other/issues/23" }, gh);
    expect(gh.sent(/issueOrPullRequest/)[0].variables).toEqual({ owner: "acme", repo: "other", number: 23 });

    await expect(create({ ...BASE, parentIssue: 34 }, gh)).rejects.toThrow(/is a pull request; a parent must be an issue/);
    await expect(create({ ...BASE, parentIssue: 999 }, gh)).rejects.toThrow(/No issue or pull request #999 in o\/r/);
    expect(gh.mutations()).toHaveLength(1);
  });

  it("adds to projects natively and sets a status on the item createIssue reports", async () => {
    const gh = fakeGithub(
      routes({
        projectItems: {
          nodes: [
            { id: "PVTI_a", project: { id: "PVT_3" } },
            { id: "PVTI_b", project: { id: "PVT_9" } },
          ],
        },
      })
    );
    const result = await create(
      { ...BASE, projects: [{ number: 3, status: "todo" }, { owner: "acme", number: 9 }] },
      gh
    );

    const [createCall, statusCall] = gh.mutations();
    expect(gh.mutations()).toHaveLength(2);
    expect(createCall.query).toContain("projectV2Ids: $projectV2Ids");
    expect(createCall.variables.projectV2Ids).toEqual(["PVT_3", "PVT_9"]);
    expect(statusCall.variables).toEqual({
      projectId: "PVT_3",
      itemId: "PVTI_a",
      fieldId: "F_status",
      value: { singleSelectOptionId: "opt_todo" },
    });
    expect(result.projects).toEqual([
      { owner: "o", number: 3, title: "Board", projectId: "PVT_3", itemId: "PVTI_a", status: "Todo" },
      { owner: "acme", number: 9, title: "Org board", projectId: "PVT_9", itemId: "PVTI_b" },
    ]);
    expect(result.partialFailure).toBeUndefined();
  });

  it("adds the item explicitly when createIssue does not report it on the project", async () => {
    const gh = fakeGithub(routes({ projectItems: { nodes: [] } }));
    const result = await create({ ...BASE, projects: [{ number: 3, status: "Done" }] }, gh);

    expect(gh.mutations().map((m) => /(\w+)\(input/.exec(m.query)![1])).toEqual([
      "createIssue",
      "addProjectV2ItemById",
      "updateProjectV2ItemFieldValue",
    ]);
    expect(gh.mutations()[1].variables).toEqual({ projectId: "PVT_3", contentId: "I_7" });
    expect(result.projects[0]).toMatchObject({ itemId: "ITEM_PVT_3", status: "Done" });
  });

  it("creates nothing when a project or status does not exist", async () => {
    const gh = fakeGithub(routes());
    await expect(create({ ...BASE, projects: [{ number: 4 }] }, gh)).rejects.toThrow(
      'Project #4 not found for owner "o"'
    );
    await expect(create({ ...BASE, projects: [{ number: 3, status: "Doing" }] }, gh)).rejects.toThrow(
      'Status "Doing" not found in project #3 of o. Available options: Todo, Done'
    );
    await expect(create({ ...BASE, projects: [{ owner: "acme", number: 9, status: "Todo" }] }, gh)).rejects.toThrow(
      /has no single-select "Status" field/
    );
    await expect(create({ ...BASE, projects: [{ status: "Todo" }] }, gh)).rejects.toThrow(/needs a project 'number'/);
    expect(gh.mutations()).toHaveLength(0);
  });

  it("still returns the created issue when a follow-up step fails, naming the step", async () => {
    const gh = fakeGithub(
      routes({ projectItems: { nodes: [{ id: "PVTI_a", project: { id: "PVT_3" } }] } }, [
        [
          /updateProjectV2ItemFieldValue/,
          () => {
            throw new Error("field is locked");
          },
        ],
      ])
    );
    const result = await create({ ...BASE, projects: [{ number: 3, status: "Todo" }] }, gh);

    expect(result).toMatchObject({
      id: "I_7",
      number: 7,
      url: "https://gh/o/r/issues/7",
      partialFailure: true,
      failedSteps: [{ step: 'set status "Todo" on project #3 of o', error: "field is locked" }],
    });
    expect(result.projects[0]).toMatchObject({ itemId: "PVTI_a", status: null });
    expect(result.message).toMatch(/Issue #7 was created .* but 1 follow-up step failed/);
  });

  it("reports a failed project add and the status it could not set", async () => {
    const gh = fakeGithub(
      routes({ projectItems: { nodes: [] } }, [
        [
          /addProjectV2ItemById/,
          () => {
            throw new Error("no write access to project");
          },
        ],
      ])
    );
    const result = await create({ ...BASE, projects: [{ number: 3, status: "Todo" }] }, gh);

    expect(result.number).toBe(7);
    expect(result.failedSteps).toEqual([
      { step: "add to project #3 of o", error: "no write access to project" },
      { step: 'set status "Todo" on project #3 of o', error: "skipped: the issue is not on the project" },
    ]);
    expect(result.projects[0]).toMatchObject({ itemId: null, status: null });
  });

  it("returns the issue when createIssue answers with errors but did create it", async () => {
    const partial = Object.assign(new Error("Could not add to project"), {
      errors: [{ message: "Could not add to project" }],
      data: { createIssue: { issue: { id: "I_7", number: 7, title: "T", url: "https://gh/o/r/issues/7" } } },
    });
    const gh = fakeGithub(
      routes({}, [
        [
          /createIssue\(input:/,
          () => {
            throw partial;
          },
        ],
      ])
    );
    const result = await create({ ...BASE, issueType: "Bug" }, gh);
    expect(result).toMatchObject({ number: 7, url: "https://gh/o/r/issues/7", partialFailure: true });
    expect(result.failedSteps[0]).toEqual({ step: "create issue (partial)", error: "Could not add to project" });
  });

  it("fails outright when createIssue fails and nothing was created", async () => {
    const gh = fakeGithub(
      routes({}, [
        [
          /createIssue\(input:/,
          () => {
            throw new Error("Resource not accessible");
          },
        ],
      ])
    );
    await expect(create({ ...BASE, issueType: "Bug" }, gh)).rejects.toThrow("Resource not accessible");
  });
});

describe("get_repository_info (extended)", () => {
  const info = (gh: ReturnType<typeof fakeGithub>) =>
    run(repositoryTools, "get_repository_info", { owner: "o", repo: "r" }, gh.ctx);

  const page = <T>(nodes: T[], hasNextPage: boolean, endCursor: string) => ({
    nodes,
    pageInfo: { hasNextPage, endCursor },
  });

  it("pages labels and milestones beyond 100 and includes issue types", async () => {
    const labels = Array.from({ length: 230 }, (_, i) => ({ id: `L_${i}`, name: `l${i}` }));
    const milestones = Array.from({ length: 130 }, (_, i) => ({ id: `M_${i}`, number: i + 1, title: `m${i}` }));
    const slice = (all: any[], after: string | null, first: number) => {
      const start = after ? Number(after) : 0;
      const end = Math.min(start + first, all.length);
      return page(all.slice(start, end), end < all.length, String(end));
    };
    const gh = fakeGithub([
      [
        /issueTypes\(first: 100\)/,
        () => ({
          repository: {
            id: "R_1",
            name: "r",
            labels: slice(labels, null, 100),
            milestones: slice(milestones, null, 100),
            issueTypes: { nodes: TYPES },
          },
        }),
      ],
      [/labels\(first: \$first, after: \$after\)/, ({ after, first }) => ({ repository: { labels: slice(labels, after, first) } })],
      [/milestones\(first: \$first, after: \$after/, ({ after, first }) => ({ repository: { milestones: slice(milestones, after, first) } })],
    ]);

    const result = await info(gh);

    expect(result.labels).toEqual({ nodes: labels });
    expect(result.milestones).toEqual({ nodes: milestones });
    expect(result.issueTypes).toEqual({ nodes: TYPES });
    expect(Object.keys(result)).toEqual(["id", "name", "labels", "milestones", "issueTypes"]);
    expect(gh.sent(/labels\(first: \$first/).map((c) => c.variables.after)).toEqual(["100", "200"]);
    expect(gh.sent(/milestones\(first: \$first/).map((c) => c.variables.after)).toEqual(["100"]);
    expect(gh.calls).toHaveLength(4);
  });

  it("makes one request for a small repository and passes null issue types through", async () => {
    const gh = fakeGithub([
      [
        /repository\(owner: \$owner, name: \$repo\)/,
        () => ({
          repository: {
            id: "R_1",
            name: "r",
            labels: page([{ id: "L_1", name: "bug" }], false, "1"),
            milestones: page([], false, ""),
            issueTypes: null,
          },
        }),
      ],
    ]);
    expect(await info(gh)).toEqual({
      id: "R_1",
      name: "r",
      labels: { nodes: [{ id: "L_1", name: "bug" }] },
      milestones: { nodes: [] },
      issueTypes: null,
    });
    expect(gh.calls).toHaveLength(1);
  });

  it("still answers when only the issue types cannot be read", async () => {
    const forbidden = Object.assign(new Error("no permission to retrieve issueType information"), {
      errors: [{ type: "FORBIDDEN", path: ["repository", "issueTypes"], message: "no permission" }],
      data: {
        repository: { id: "R_1", name: "r", labels: page([], false, ""), milestones: page([], false, ""), issueTypes: null },
      },
    });
    const gh = fakeGithub([
      [
        /repository\(owner: \$owner, name: \$repo\)/,
        () => {
          throw forbidden;
        },
      ],
    ]);
    expect(await info(gh)).toEqual({
      id: "R_1",
      name: "r",
      labels: { nodes: [] },
      milestones: { nodes: [] },
      issueTypes: null,
      issueTypesError: "no permission to retrieve issueType information",
    });
  });

  it("retries without issue types when the failed response carries no data", async () => {
    const forbidden = Object.assign(new Error("no permission"), {
      errors: [{ type: "FORBIDDEN", path: ["repository", "issueTypes"], message: "no permission" }],
    });
    const gh = fakeGithub([
      [
        /issueTypes\(first: 100\)/,
        () => {
          throw forbidden;
        },
      ],
      [
        /repository\(owner: \$owner, name: \$repo\)/,
        () => ({ repository: { id: "R_1", name: "r", labels: { nodes: [] }, milestones: { nodes: [] } } }),
      ],
    ]);
    const result = await info(gh);
    expect(result).toMatchObject({ id: "R_1", issueTypes: null, issueTypesError: "no permission" });
    expect(gh.calls).toHaveLength(2);
  });

  it("does not swallow other errors", async () => {
    const gh = fakeGithub([
      [
        /repository\(owner: \$owner, name: \$repo\)/,
        () => {
          throw apiError("NOT_FOUND", "Could not resolve to a Repository", { path: ["repository"] });
        },
      ],
    ]);
    await expect(info(gh)).rejects.toThrow("Could not resolve to a Repository");
  });
});

describe("registration", () => {
  it("lists the issue metadata tools after the original 20", () => {
    const names = createToolRegistry().definitions.map((d) => d.name);
    const mine = issueMetaTools.map((tool) => tool.definition.name);
    expect(mine).toEqual([
      "set_issue_type",
      "add_labels",
      "remove_labels",
      "set_labels",
      "add_assignees",
      "remove_assignees",
      "update_issue",
      "add_blocked_by",
      "remove_blocked_by",
    ]);
    for (const name of mine) expect(names.indexOf(name)).toBeGreaterThanOrEqual(20);
  });

  it("gives every tool an object schema whose required parameters exist", () => {
    for (const { definition } of issueMetaTools) {
      const schema = definition.inputSchema as { type: string; properties: Record<string, unknown>; required?: string[] };
      expect(schema.type).toBe("object");
      for (const key of ["issue", "owner", "repo", "issueNumber"]) expect(schema.properties).toHaveProperty(key);
      for (const key of schema.required ?? []) expect(schema.properties).toHaveProperty(key);
    }
  });
});
