import { jsonResult } from "../lib/result.js";
import {
  parseIssueRef,
  resolveOwner,
  resolveProjectId,
  resolveProjectItem,
  type IssueRef,
  type ProjectRef,
} from "../lib/resolve.js";
import type { GraphQLFn, ToolModule } from "./registry.js";

// Read-only tools: projects, items with flattened field values, fields,
// views, sub-issues and issue types. Every field and argument used here was
// checked against the live GitHub schema by introspection (2026-12). Notes:
//   - ProjectV2.items takes `query: String` (the same filter syntax as the
//     project UI), `archivedStates: [ProjectV2ItemArchivedState!]` (default
//     [NOT_ARCHIVED]) and `orderBy` whose only field is POSITION.
//   - Parent issue, sub-issues progress and issue type are project fields
//     (data types PARENT_ISSUE, SUB_ISSUES_PROGRESS, ISSUE_TYPE) but are NOT
//     members of the ProjectV2ItemFieldValue union; they are read from the
//     issue itself and keyed by the project's field name.
//   - ProjectV2View.configuration.visibleFields answers "Something went
//     wrong" on the live API; `ProjectV2View.fields` gives the visible fields.
//   - User.issueTypes is FORBIDDEN; Repository.issueTypes works for
//     user-owned and organization-owned repositories alike.

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

const MAX_PAGE_SIZE = 100;
/** Labels, assignees, linked pull requests and reviewers fetched per item. */
const NESTED_LIMIT = 20;

function optionalString(args: Record<string, unknown>, name: string): string | undefined {
  const value = args[name];
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") {
    throw new Error(`'${name}' must be a string`);
  }
  return value;
}

function optionalInt(
  args: Record<string, unknown>,
  name: string,
  min: number,
  max: number
): number | undefined {
  const value = args[name];
  if (value === undefined || value === null) return undefined;
  const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof number !== "number" || !Number.isInteger(number) || number < min || number > max) {
    throw new Error(`'${name}' must be an integer between ${min} and ${max}`);
  }
  return number;
}

interface Paging {
  /** Page size. */
  limit: number;
  after: string | null;
  /** Follow the cursor until the end or `maxItems`. */
  all: boolean;
  maxItems: number;
}

function parsePaging(
  args: Record<string, unknown>,
  defaults: { limit: number; maxItems: number; all?: boolean }
): Paging {
  return {
    limit: optionalInt(args, "limit", 1, MAX_PAGE_SIZE) ?? defaults.limit,
    after: optionalString(args, "after") ?? null,
    all: args.all === undefined ? defaults.all === true : args.all === true,
    maxItems: optionalInt(args, "maxItems", 1, 10000) ?? defaults.maxItems,
  };
}

const PAGING_PROPERTIES = (unit: string, defaults: { limit: number; maxItems: number }) => ({
  limit: {
    type: "number",
    description: `Page size, 1-100 (default ${defaults.limit})`,
  },
  after: {
    type: "string",
    description: "Cursor to continue from: the `endCursor` of a previous call",
  },
  all: {
    type: "boolean",
    description: `Follow the cursor and return every ${unit}, up to maxItems`,
  },
  maxItems: {
    type: "number",
    description: `Cap for all=true (default ${defaults.maxItems}). When it is reached the result has truncated: true and an endCursor to continue from`,
  },
});

const PROJECT_PROPERTIES = {
  owner: {
    type: "string",
    description: "Project owner login (user or organization). Use with projectNumber",
  },
  projectNumber: {
    type: "number",
    description: "Project number (the N in .../projects/N). Use with owner",
  },
  projectId: {
    type: "string",
    description: "Project node ID (PVT_...), instead of owner + projectNumber",
  },
};

// ---------------------------------------------------------------------------
// Pagination that reports the cursor (lib/paginate always starts at the
// beginning and does not return the end cursor, which these tools hand back)
// ---------------------------------------------------------------------------

interface ConnectionPage<T> {
  totalCount?: number;
  nodes?: Array<T | null> | null;
  pageInfo?: { hasNextPage: boolean; endCursor?: string | null } | null;
}

interface Collected<T> {
  nodes: T[];
  totalCount: number | null;
  hasNextPage: boolean;
  endCursor: string | null;
  /** all=true stopped at maxItems with more left. */
  truncated: boolean;
}

async function collect<T>(
  fetchPage: (after: string | null, first: number) => Promise<ConnectionPage<T> | null | undefined>,
  paging: Paging
): Promise<Collected<T>> {
  const target = paging.all ? paging.maxItems : paging.limit;
  const nodes: T[] = [];
  let after = paging.after;
  let totalCount: number | null = null;
  let hasNextPage = false;

  for (;;) {
    const first = Math.min(paging.limit, target - nodes.length);
    const connection = await fetchPage(after, first);
    for (const node of connection?.nodes ?? []) {
      if (node != null) nodes.push(node);
    }
    if (typeof connection?.totalCount === "number") totalCount = connection.totalCount;
    hasNextPage = connection?.pageInfo?.hasNextPage === true;
    const endCursor = connection?.pageInfo?.endCursor ?? null;

    if (!hasNextPage || !paging.all || nodes.length >= target) {
      after = endCursor ?? after;
      break;
    }
    if (!endCursor || endCursor === after) {
      throw new Error(
        "Pagination stalled: hasNextPage is true but endCursor is missing or unchanged"
      );
    }
    after = endCursor;
  }

  return {
    nodes,
    totalCount,
    hasNextPage,
    endCursor: after,
    truncated: paging.all && hasNextPage,
  };
}

function pageSummary(collected: Collected<unknown>) {
  return {
    totalCount: collected.totalCount,
    returned: collected.nodes.length,
    hasNextPage: collected.hasNextPage,
    endCursor: collected.endCursor,
    truncated: collected.truncated,
  };
}

/** True for the API's NOT_FOUND answer (octokit's GraphqlResponseError carries `errors`). */
function isNotFound(error: any): boolean {
  return error?.errors?.some?.((e: any) => e?.type === "NOT_FOUND") === true;
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

const FIELD_COMMON = `fragment FieldCommon on ProjectV2FieldCommon { id name dataType }`;

interface FieldSummary {
  id: string;
  name: string;
  dataType: string;
  configuration?: {
    iterations: Array<{ id: string; title: string }>;
    completedIterations: Array<{ id: string; title: string }>;
  };
}

interface ProjectHeader {
  id: string;
  number: number;
  title: string;
  url: string;
  fieldCount: number;
  /** First 100 fields: enough for every project (GitHub caps a project at 50 fields). */
  fields: FieldSummary[];
}

const PROJECT_HEADER_SELECTION = `
  id number title url
  fields(first: 100) {
    totalCount
    nodes {
      ...FieldCommon
      ... on ProjectV2IterationField {
        configuration {
          iterations { id title }
          completedIterations { id title }
        }
      }
    }
  }
`;

function toProjectHeader(project: any): ProjectHeader {
  return {
    id: project.id,
    number: project.number,
    title: project.title,
    url: project.url,
    fieldCount: project.fields?.totalCount ?? 0,
    fields: (project.fields?.nodes ?? []).filter((f: any) => f && f.name),
  };
}

function projectSummary(project: ProjectHeader) {
  return { id: project.id, number: project.number, title: project.title, url: project.url };
}

/** The project node ID from `projectId`, or from `owner` + `projectNumber`. */
async function projectIdFromArgs(gql: GraphQLFn, args: Record<string, unknown>): Promise<string> {
  const projectId = optionalString(args, "projectId");
  if (projectId) return projectId;
  const owner = optionalString(args, "owner");
  const projectNumber = optionalInt(args, "projectNumber", 1, Number.MAX_SAFE_INTEGER);
  if (!owner || projectNumber === undefined) {
    throw new Error("Give either 'projectId', or 'owner' and 'projectNumber'");
  }
  return resolveProjectId(gql, owner, projectNumber);
}

/** Run a `node(id: $id) { ... on ProjectV2 { ... } }` query; a missing or foreign node is a clear error. */
async function projectNode(
  gql: GraphQLFn,
  projectId: string,
  query: string,
  variables: Record<string, unknown> = {}
): Promise<any> {
  let data: any;
  try {
    data = await gql<any>(query, { ...variables, id: projectId });
  } catch (error) {
    if (isNotFound(error)) {
      throw new Error(`Project ${projectId} not found (or the credential cannot see it)`);
    }
    throw error;
  }
  const node = data?.node;
  if (!node) {
    throw new Error(`Project ${projectId} not found (or the credential cannot see it)`);
  }
  if (node.__typename !== "ProjectV2") {
    throw new Error(`${projectId} is a ${node.__typename}, not a ProjectV2 project`);
  }
  return node;
}

async function loadProjectHeader(
  gql: GraphQLFn,
  args: Record<string, unknown>
): Promise<ProjectHeader> {
  const projectId = await projectIdFromArgs(gql, args);
  const node = await projectNode(
    gql,
    projectId,
    `
    query($id: ID!) {
      node(id: $id) {
        __typename
        ... on ProjectV2 { ${PROJECT_HEADER_SELECTION} }
      }
    }
    ${FIELD_COMMON}
  `
  );
  return toProjectHeader(node);
}

// ---------------------------------------------------------------------------
// Items: query and flattening
// ---------------------------------------------------------------------------

const FIELD_VALUE_NODES = `
  __typename
  ... on ProjectV2ItemFieldTextValue { text field { ...FieldCommon } }
  ... on ProjectV2ItemFieldNumberValue { number field { ...FieldCommon } }
  ... on ProjectV2ItemFieldDateValue { date field { ...FieldCommon } }
  ... on ProjectV2ItemFieldSingleSelectValue { name field { ...FieldCommon } }
  ... on ProjectV2ItemFieldMultiSelectValue { options { name } field { ...FieldCommon } }
  ... on ProjectV2ItemFieldIterationValue { title startDate duration iterationId field { ...FieldCommon } }
  ... on ProjectV2ItemFieldLabelValue { labels(first: ${NESTED_LIMIT}) { totalCount nodes { name } } field { ...FieldCommon } }
  ... on ProjectV2ItemFieldUserValue { users(first: ${NESTED_LIMIT}) { totalCount nodes { login } } field { ...FieldCommon } }
  ... on ProjectV2ItemFieldMilestoneValue { milestone { title } field { ...FieldCommon } }
  ... on ProjectV2ItemFieldRepositoryValue { repository { nameWithOwner } field { ...FieldCommon } }
  ... on ProjectV2ItemFieldPullRequestValue {
    pullRequests(first: ${NESTED_LIMIT}) {
      totalCount
      nodes { number title url state isDraft repository { nameWithOwner } }
    }
    field { ...FieldCommon }
  }
  ... on ProjectV2ItemFieldReviewerValue {
    reviewers(first: ${NESTED_LIMIT}) {
      totalCount
      nodes {
        __typename
        ... on User { login }
        ... on Bot { login }
        ... on Mannequin { login }
        ... on Team { slug }
        ... on EnterpriseTeam { slug }
      }
    }
    field { ...FieldCommon }
  }
  ... on ProjectV2ItemIssueFieldValue {
    issueFieldValue {
      __typename
      ... on IssueFieldTextValue { textValue: value }
      ... on IssueFieldNumberValue { numberValue: value }
      ... on IssueFieldDateValue { dateValue: value }
      ... on IssueFieldSingleSelectValue { name }
      ... on IssueFieldMultiSelectValue { options { name } }
    }
    field { ...FieldCommon }
  }
`;

/** Selection for one ProjectV2Item. Expects `$fv: Int!` and the FieldCommon fragment. */
function itemSelection(includeBody: boolean): string {
  const body = includeBody ? "body" : "";
  return `
    id type isArchived createdAt updatedAt
    content {
      __typename
      ... on DraftIssue { id title ${body} }
      ... on Issue {
        id number title url state stateReason ${body}
        repository { nameWithOwner }
        issueType { name }
        parent { number title url state repository { nameWithOwner } }
        subIssuesSummary { total completed percentCompleted }
      }
      ... on PullRequest {
        id number title url state isDraft reviewDecision ${body}
        repository { nameWithOwner }
      }
    }
    fieldValues(first: $fv) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes { ${FIELD_VALUE_NODES} }
    }
  `;
}

/** Names of the connections that hold more than was fetched. */
function namesOf(
  connection: any,
  pick: (node: any) => unknown,
  fieldName: string,
  truncated: string[]
): unknown[] {
  const nodes = (connection?.nodes ?? []).filter((node: any) => node != null);
  if (typeof connection?.totalCount === "number" && connection.totalCount > nodes.length) {
    truncated.push(fieldName);
  }
  return nodes.map(pick);
}

/** One field value as plain data, or `undefined` when there is nothing to show. */
function flattenFieldValue(value: any, fieldName: string, truncated: string[]): unknown {
  switch (value.__typename) {
    case "ProjectV2ItemFieldTextValue":
      return value.text ?? null;
    case "ProjectV2ItemFieldNumberValue":
      return value.number ?? null;
    case "ProjectV2ItemFieldDateValue":
      return value.date ?? null;
    case "ProjectV2ItemFieldSingleSelectValue":
      return value.name ?? null;
    case "ProjectV2ItemFieldMultiSelectValue":
      return (value.options ?? []).map((option: any) => option.name);
    case "ProjectV2ItemFieldIterationValue":
      return {
        title: value.title,
        startDate: value.startDate,
        duration: value.duration,
        iterationId: value.iterationId,
      };
    case "ProjectV2ItemFieldLabelValue":
      return namesOf(value.labels, (label) => label.name, fieldName, truncated);
    case "ProjectV2ItemFieldUserValue":
      return namesOf(value.users, (user) => user.login, fieldName, truncated);
    case "ProjectV2ItemFieldMilestoneValue":
      return value.milestone?.title ?? null;
    case "ProjectV2ItemFieldRepositoryValue":
      return value.repository?.nameWithOwner ?? null;
    case "ProjectV2ItemFieldPullRequestValue":
      return namesOf(
        value.pullRequests,
        (pr) => ({
          number: pr.number,
          title: pr.title,
          url: pr.url,
          state: pr.state,
          isDraft: pr.isDraft,
          repository: pr.repository?.nameWithOwner ?? null,
        }),
        fieldName,
        truncated
      );
    case "ProjectV2ItemFieldReviewerValue":
      return namesOf(
        value.reviewers,
        (reviewer) => reviewer.login ?? (reviewer.slug ? `team:${reviewer.slug}` : null),
        fieldName,
        truncated
      );
    case "ProjectV2ItemIssueFieldValue": {
      const inner = value.issueFieldValue;
      if (!inner) return null;
      switch (inner.__typename) {
        case "IssueFieldTextValue":
          return inner.textValue ?? null;
        case "IssueFieldNumberValue":
          return inner.numberValue ?? null;
        case "IssueFieldDateValue":
          return inner.dateValue ?? null;
        case "IssueFieldSingleSelectValue":
          return inner.name ?? null;
        case "IssueFieldMultiSelectValue":
          return (inner.options ?? []).map((option: any) => option.name);
        default:
          return undefined;
      }
    }
    default:
      return undefined;
  }
}

const CONTENT_TYPES: Record<string, string> = {
  Issue: "ISSUE",
  PullRequest: "PULL_REQUEST",
  DraftIssue: "DRAFT_ISSUE",
};

/** Field name the project gives a built-in data type, or the GitHub default. */
function builtInFieldName(fields: FieldSummary[], dataType: string, fallback: string): string {
  return fields.find((field) => field.dataType === dataType)?.name ?? fallback;
}

/**
 * A ProjectV2Item as plain data. `fields` is keyed by project field name; the
 * Title field is left out of it because it is the top-level `title`.
 */
export function flattenItem(item: any, projectFields: FieldSummary[] = []): Record<string, unknown> {
  const content = item.content ?? null;
  const fields: Record<string, unknown> = {};
  const truncatedFields: string[] = [];
  let titleFromField: string | null = null;

  for (const value of item.fieldValues?.nodes ?? []) {
    const field = value?.field;
    if (!field?.name) continue;
    const flat = flattenFieldValue(value, field.name, truncatedFields);
    if (flat === undefined) continue;
    if (field.dataType === "TITLE") {
      titleFromField = typeof flat === "string" ? flat : null;
      continue;
    }
    fields[field.name] = flat;
  }

  if (content?.__typename === "Issue") {
    if (content.issueType?.name) {
      fields[builtInFieldName(projectFields, "ISSUE_TYPE", "Type")] = content.issueType.name;
    }
    if (content.parent) {
      fields[builtInFieldName(projectFields, "PARENT_ISSUE", "Parent issue")] = {
        number: content.parent.number,
        title: content.parent.title,
        url: content.parent.url,
        state: content.parent.state,
        repository: content.parent.repository?.nameWithOwner ?? null,
      };
    }
    if (content.subIssuesSummary && content.subIssuesSummary.total > 0) {
      fields[builtInFieldName(projectFields, "SUB_ISSUES_PROGRESS", "Sub-issues progress")] = {
        total: content.subIssuesSummary.total,
        completed: content.subIssuesSummary.completed,
        percentCompleted: content.subIssuesSummary.percentCompleted,
      };
    }
  }

  const flat: Record<string, unknown> = {
    id: item.id,
    // The item's own type is authoritative: a REDACTED item has no content.
    type: item.type ?? (content ? CONTENT_TYPES[content.__typename] : "REDACTED"),
    isArchived: item.isArchived === true,
    contentId: content?.id ?? null,
    number: content?.number ?? null,
    title: content?.title ?? titleFromField,
    url: content?.url ?? null,
    state: content?.state ?? null,
    repository: content?.repository?.nameWithOwner ?? null,
  };
  if (content?.stateReason) flat.stateReason = content.stateReason;
  if (content?.__typename === "PullRequest") {
    flat.isDraft = content.isDraft === true;
    flat.reviewDecision = content.reviewDecision ?? null;
  }
  if (typeof content?.body === "string") flat.body = content.body;
  flat.createdAt = item.createdAt;
  flat.updatedAt = item.updatedAt;
  flat.fields = fields;
  if (truncatedFields.length > 0) {
    // More than NESTED_LIMIT labels, assignees, linked PRs or reviewers.
    flat.truncatedFields = truncatedFields;
  }
  return flat;
}

/**
 * Fetch the field values an item still has beyond the page that came with it.
 * Only happens when an item holds more values than `$fv` asked for.
 */
async function completeFieldValues(gql: GraphQLFn, item: any): Promise<void> {
  let pageInfo = item.fieldValues?.pageInfo;
  while (pageInfo?.hasNextPage) {
    const after: string | null | undefined = pageInfo.endCursor;
    if (!after) break;
    const data: any = await gql<any>(
      `
      query($id: ID!, $after: String) {
        node(id: $id) {
          ... on ProjectV2Item {
            fieldValues(first: 100, after: $after) {
              pageInfo { hasNextPage endCursor }
              nodes { ${FIELD_VALUE_NODES} }
            }
          }
        }
      }
      ${FIELD_COMMON}
    `,
      { id: item.id, after }
    );
    const more = data?.node?.fieldValues;
    if (!more) break;
    item.fieldValues.nodes.push(...(more.nodes ?? []));
    if (more.pageInfo?.endCursor === after) break;
    pageInfo = more.pageInfo;
  }
}

/** `Sprint name` -> `sprint-name`, the qualifier the project filter syntax uses. */
function filterQualifier(fieldName: string): string {
  return fieldName.trim().toLowerCase().replace(/\s+/g, "-");
}

function quoteFilterValue(value: string): string {
  return `"${value.replace(/"/g, "")}"`;
}

/** Build the server-side filter from `query` plus the `status` / `iteration` / `iterationId` shortcuts. */
function buildItemFilter(args: Record<string, unknown>, project: ProjectHeader): string {
  const parts: string[] = [];
  const query = optionalString(args, "query");
  if (query) parts.push(query.trim());

  const status = optionalString(args, "status");
  if (status) parts.push(`status:${quoteFilterValue(status)}`);

  const iteration = optionalString(args, "iteration");
  const iterationId = optionalString(args, "iterationId");
  if (iteration || iterationId) {
    const iterationFields = project.fields.filter((field) => field.dataType === "ITERATION");
    if (iterationFields.length === 0) {
      throw new Error(`Project #${project.number} "${project.title}" has no iteration field`);
    }
    const all = (field: FieldSummary) => [
      ...(field.configuration?.iterations ?? []),
      ...(field.configuration?.completedIterations ?? []),
    ];

    if (iterationId) {
      const field = iterationFields.find((f) => all(f).some((i) => i.id === iterationId));
      if (!field) {
        throw new Error(
          `No iteration with the ID "${iterationId}" in project #${project.number} "${project.title}"`
        );
      }
      const title = all(field).find((i) => i.id === iterationId)!.title;
      parts.push(`${filterQualifier(field.name)}:${quoteFilterValue(title)}`);
    } else if (iteration) {
      // `@current`, `@next`, `@previous` are understood by the server as they are.
      const relative = iteration.startsWith("@");
      const field =
        iterationFields.find(
          (f) =>
            !relative && all(f).some((i) => i.title.toLowerCase() === iteration.toLowerCase())
        ) ?? iterationFields[0];
      parts.push(
        `${filterQualifier(field.name)}:${relative ? iteration : quoteFilterValue(iteration)}`
      );
    }
  }

  return parts.join(" ");
}

function archivedStates(args: Record<string, unknown>): string[] {
  const archived = optionalString(args, "archived") ?? "exclude";
  switch (archived) {
    case "exclude":
      return ["NOT_ARCHIVED"];
    case "include":
      return ["NOT_ARCHIVED", "ARCHIVED"];
    case "only":
      return ["ARCHIVED"];
    default:
      throw new Error(`'archived' must be "exclude", "include" or "only", got "${archived}"`);
  }
}

// ---------------------------------------------------------------------------
// Issue types (self-contained: one query per scope)
// ---------------------------------------------------------------------------

export interface IssueTypeInfo {
  id: string;
  name: string;
  description: string | null;
  color: string;
  isEnabled: boolean;
}

const ISSUE_TYPE_SELECTION = `
  issueTypes(first: 100) {
    totalCount
    nodes { id name description color isEnabled }
  }
`;

/**
 * Issue types available to a repository (`repo` given) or an organization.
 * A repository inherits its owner's types; this is the only route for a
 * user-owned repository, because `User.issueTypes` is FORBIDDEN.
 */
export async function fetchIssueTypes(
  gql: GraphQLFn,
  owner: string,
  repo?: string
): Promise<{ scope: string; issueTypes: IssueTypeInfo[] }> {
  if (repo) {
    let data: any;
    try {
      data = await gql<any>(
        `
        query($owner: String!, $repo: String!) {
          repository(owner: $owner, name: $repo) { ${ISSUE_TYPE_SELECTION} }
        }
      `,
        { owner, repo }
      );
    } catch (error) {
      if (isNotFound(error)) throw new Error(`Repository ${owner}/${repo} not found`);
      throw error;
    }
    if (!data?.repository) throw new Error(`Repository ${owner}/${repo} not found`);
    return {
      scope: `${owner}/${repo}`,
      issueTypes: (data.repository.issueTypes?.nodes ?? []).filter(Boolean),
    };
  }

  const resolved = await resolveOwner(gql, owner);
  if (resolved.type !== "Organization") {
    throw new Error(
      `"${resolved.login}" is a user account: GitHub only lists issue types for an organization or a repository. Pass 'repo' to list the types of one of ${resolved.login}'s repositories`
    );
  }
  const data = await gql<any>(
    `
    query($login: String!) {
      organization(login: $login) { ${ISSUE_TYPE_SELECTION} }
    }
  `,
    { login: resolved.login }
  );
  return {
    scope: resolved.login,
    issueTypes: (data?.organization?.issueTypes?.nodes ?? []).filter(Boolean),
  };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

function issueRefFromArgs(args: Record<string, unknown>): IssueRef {
  const ref = optionalString(args, "issue");
  if (ref) return parseIssueRef(ref);
  const owner = optionalString(args, "owner");
  const repo = optionalString(args, "repo");
  const number = optionalInt(args, "issueNumber", 1, Number.MAX_SAFE_INTEGER);
  if (!owner || !repo || number === undefined) {
    throw new Error("Give either 'issue' (owner/repo#123 or a URL), or 'owner', 'repo' and 'issueNumber'");
  }
  return { owner, repo, number };
}

const PROJECTS_DEFAULTS = { limit: 30, maxItems: 500 };
const ITEMS_DEFAULTS = { limit: 50, maxItems: 500 };
const SUB_ISSUES_DEFAULTS = { limit: 50, maxItems: 500 };

export const readTools: ToolModule = [
  {
    definition: {
      name: "list_projects",
      description:
        "List the GitHub Projects (ProjectsV2) of a user or organization, or of the authenticated user when no owner is given. Returns number, title, id, url, closed, public, shortDescription, itemCount and updatedAt, newest project number first. Closed projects are left out unless includeClosed is true.",
      inputSchema: {
        type: "object",
        properties: {
          owner: {
            type: "string",
            description: "User or organization login. Omit for the authenticated user",
          },
          query: {
            type: "string",
            description:
              'Search string matched against project titles; also takes "is:open" / "is:closed"',
          },
          includeClosed: {
            type: "boolean",
            description:
              "Include closed projects (default false). With a text query this runs one search per state and merges them, so `after` is not available",
          },
          ...PAGING_PROPERTIES("project", PROJECTS_DEFAULTS),
        },
      },
    },
    handler: async (args, ctx) => {
      const paging = parsePaging(args, PROJECTS_DEFAULTS);
      const ownerLogin = optionalString(args, "owner");

      const searchParts: string[] = [];
      const query = optionalString(args, "query");
      if (query) searchParts.push(query.trim());
      const picksState = /\bis:(open|closed)\b/i.test(query ?? "");
      if (args.includeClosed !== true && !picksState) {
        searchParts.push("is:open");
      }
      const search = searchParts.join(" ") || null;

      const selection = `
        login
        projectsV2(first: $first, after: $after, query: $search) {
          totalCount
          pageInfo { hasNextPage endCursor }
          nodes {
            number title id url closed public shortDescription updatedAt
            items { totalCount }
          }
        }
      `;

      let owner: { login: string; type: string } | undefined;
      let root: string;
      const variables: Record<string, unknown> = { search };
      if (ownerLogin) {
        const resolved = await resolveOwner(ctx.graphql, ownerLogin);
        owner = { login: resolved.login, type: resolved.type };
        root = resolved.type === "Organization" ? "organization" : "user";
        variables.login = resolved.login;
      } else {
        root = "viewer";
      }
      const queryText = ownerLogin
        ? `query($login: String!, $first: Int!, $after: String, $search: String) {
             owner: ${root}(login: $login) { ${selection} }
           }`
        : `query($first: Int!, $after: String, $search: String) {
             owner: viewer { ${selection} }
           }`;

      const fetchWith = (searchText: string | null, pagingFor: Paging) =>
        collect<any>(async (after, first) => {
          const data = await ctx.graphql<any>(queryText, {
            ...variables,
            search: searchText,
            first,
            after,
          });
          if (!data?.owner) {
            throw new Error(`No user or organization with the login "${ownerLogin}"`);
          }
          owner ??= { login: data.owner.login, type: "User" };
          return data.owner.projectsV2;
        }, pagingFor);

      let collected: Collected<any>;
      if (query && args.includeClosed === true && !picksState) {
        // Seen live: a non-empty search with no is:open / is:closed returns
        // open projects only, and the search syntax has no "either state".
        // So search each state and merge. Cursors of two searches cannot be
        // combined, hence no `after` here.
        if (paging.after) {
          throw new Error(
            "'after' cannot be combined with a text query and includeClosed: true, because GitHub needs one search per state. Add is:open or is:closed to the query to page through one state, or use all: true."
          );
        }
        const target = paging.all ? paging.maxItems : paging.limit;
        const each: Paging = { limit: MAX_PAGE_SIZE, after: null, all: true, maxItems: target };
        const open = await fetchWith(`${query.trim()} is:open`, each);
        const closed = await fetchWith(`${query.trim()} is:closed`, each);
        const merged = [...open.nodes, ...closed.nodes].sort((a, b) => b.number - a.number);
        const more = merged.length > target || open.truncated || closed.truncated;
        collected = {
          nodes: merged.slice(0, target),
          totalCount:
            open.totalCount === null || closed.totalCount === null
              ? null
              : open.totalCount + closed.totalCount,
          hasNextPage: more,
          endCursor: null,
          truncated: more,
        };
      } else {
        collected = await fetchWith(search, paging);
      }

      return jsonResult({
        owner,
        ...pageSummary(collected),
        projects: collected.nodes.map((project) => ({
          number: project.number,
          title: project.title,
          id: project.id,
          url: project.url,
          closed: project.closed,
          public: project.public,
          shortDescription: project.shortDescription ?? null,
          itemCount: project.items?.totalCount ?? null,
          updatedAt: project.updatedAt,
        })),
      });
    },
  },
  {
    definition: {
      name: "list_project_items",
      description:
        'List the items on a ProjectsV2 board with their current field values: what is on the board, its status, iteration and custom fields. Each item has id, type (ISSUE / PULL_REQUEST / DRAFT_ISSUE / REDACTED), contentId, number, title, url, state, repository, isArchived and `fields`, a plain object keyed by field name (text, number and date values; single-select name; iteration as { title, startDate, duration, iterationId }; Labels and Assignees as arrays of names; Milestone title; Repository; Linked pull requests; Reviewers; Parent issue; Sub-issues progress; Type). Filter on the server with `query` (the project filter syntax, e.g. `status:"In progress" assignee:@me -label:bug is:open`) or the status / iteration shortcuts. Returns one page by default (endCursor + hasNextPage to continue); all=true follows the cursor up to maxItems.',
      inputSchema: {
        type: "object",
        properties: {
          ...PROJECT_PROPERTIES,
          query: {
            type: "string",
            description:
              'Server-side filter in the project filter syntax, e.g. `status:Todo`, `iteration:@current`, `assignee:octocat`, `label:bug`, `is:pr`, `no:status`, or free text matched against titles',
          },
          status: {
            type: "string",
            description: 'Shortcut for query `status:"<value>"`, e.g. "In Progress"',
          },
          iteration: {
            type: "string",
            description:
              "Shortcut to filter by iteration title, or @current / @next / @previous",
          },
          iterationId: {
            type: "string",
            description:
              "Shortcut to filter by iteration ID (from list_project_fields or get_project_info)",
          },
          archived: {
            type: "string",
            enum: ["exclude", "include", "only"],
            description: "Archived items: exclude (default), include, or only",
          },
          orderDirection: {
            type: "string",
            enum: ["ASC", "DESC"],
            description: "Board position order (the only ordering the API has). Default ASC",
          },
          includeBody: {
            type: "boolean",
            description: "Include the body of each issue, pull request and draft (default false)",
          },
          ...PAGING_PROPERTIES("item", ITEMS_DEFAULTS),
        },
      },
    },
    handler: async (args, ctx) => {
      const paging = parsePaging(args, ITEMS_DEFAULTS);
      const states = archivedStates(args);
      const direction = optionalString(args, "orderDirection") ?? "ASC";
      if (direction !== "ASC" && direction !== "DESC") {
        throw new Error(`'orderDirection' must be "ASC" or "DESC", got "${direction}"`);
      }

      const project = await loadProjectHeader(ctx.graphql, args);
      const filter = buildItemFilter(args, project);
      // An item never has more field values than the project has fields, so
      // asking for exactly that many keeps the query cost (about
      // pageSize x fieldValues / 100 rate-limit points) as low as it can be
      // without truncating; completeFieldValues covers the unexpected case.
      const fieldValuesPerItem = Math.min(100, Math.max(1, project.fieldCount));

      const queryText = `
        query($id: ID!, $first: Int!, $after: String, $filter: String, $states: [ProjectV2ItemArchivedState!], $direction: OrderDirection!, $fv: Int!) {
          node(id: $id) {
            __typename
            ... on ProjectV2 {
              items(first: $first, after: $after, query: $filter, archivedStates: $states, orderBy: { field: POSITION, direction: $direction }) {
                totalCount
                pageInfo { hasNextPage endCursor }
                nodes { ${itemSelection(args.includeBody === true)} }
              }
            }
          }
        }
        ${FIELD_COMMON}
      `;

      const collected = await collect<any>(async (after, first) => {
        const node = await projectNode(ctx.graphql, project.id, queryText, {
          first,
          after,
          filter,
          states,
          direction,
          fv: fieldValuesPerItem,
        });
        return node.items;
      }, paging);

      for (const item of collected.nodes) {
        await completeFieldValues(ctx.graphql, item);
      }

      return jsonResult({
        project: projectSummary(project),
        query: filter || null,
        ...pageSummary(collected),
        items: collected.nodes.map((item) => flattenItem(item, project.fields)),
      });
    },
  },
  {
    definition: {
      name: "get_project_item",
      description:
        "Get one project item with all its field values, in the same shape as list_project_items (plus the body). Identify it by itemId (PVTI_...), or by an issue / pull request reference together with the project (projectId, or owner + projectNumber).",
      inputSchema: {
        type: "object",
        properties: {
          itemId: {
            type: "string",
            description: "Project item node ID (PVTI_...)",
          },
          issue: {
            type: "string",
            description:
              "Issue or pull request, as owner/repo#123 or a URL. Needs the project as well",
          },
          ...PROJECT_PROPERTIES,
          includeBody: {
            type: "boolean",
            description: "Include the issue / pull request / draft body (default true)",
          },
        },
      },
    },
    handler: async (args, ctx) => {
      let itemId = optionalString(args, "itemId");
      if (!itemId) {
        const issue = optionalString(args, "issue");
        if (!issue) {
          throw new Error("Give either 'itemId', or 'issue' together with the project");
        }
        const ref = parseIssueRef(issue);
        const projectId = optionalString(args, "projectId");
        const owner = optionalString(args, "owner");
        const projectNumber = optionalInt(args, "projectNumber", 1, Number.MAX_SAFE_INTEGER);
        let project: ProjectRef;
        if (projectId) {
          project = { projectId };
        } else if (owner && projectNumber !== undefined) {
          project = { projectNumber, owner };
        } else {
          throw new Error(
            "With 'issue', also give the project: 'projectId', or 'owner' and 'projectNumber'"
          );
        }
        try {
          itemId = (await resolveProjectItem(ctx.graphql, project, ref)).itemId;
        } catch (error) {
          // The API answers NOT_FOUND (an exception) for a missing repository
          // or number, so the "No issue or pull request" check inside
          // resolveProjectItem is never reached.
          if (isNotFound(error)) {
            throw new Error(
              `No issue or pull request #${ref.number} in ${ref.owner}/${ref.repo} (or the credential cannot see it)`
            );
          }
          throw error;
        }
      }

      let data: any;
      try {
        data = await ctx.graphql<any>(
          `
          query($id: ID!, $fv: Int!) {
            node(id: $id) {
              __typename
              ... on ProjectV2Item {
                ${itemSelection(args.includeBody !== false)}
                project { ${PROJECT_HEADER_SELECTION} }
              }
            }
          }
          ${FIELD_COMMON}
        `,
          { id: itemId, fv: 100 }
        );
      } catch (error) {
        if (isNotFound(error)) {
          throw new Error(`Project item ${itemId} not found (or the credential cannot see it)`);
        }
        throw error;
      }
      const item = data?.node;
      if (!item) {
        throw new Error(`Project item ${itemId} not found (or the credential cannot see it)`);
      }
      if (item.__typename !== "ProjectV2Item") {
        throw new Error(`${itemId} is a ${item.__typename}, not a project item (PVTI_...)`);
      }

      await completeFieldValues(ctx.graphql, item);
      const project = toProjectHeader(item.project);
      return jsonResult({
        project: projectSummary(project),
        item: flattenItem(item, project.fields),
      });
    },
  },
  {
    definition: {
      name: "list_project_fields",
      description:
        "List every field of a ProjectsV2 project (all pages, not capped at 100) with id, name and dataType; single-select and multi-select fields carry their options (id, name, color, description); iteration fields carry duration, startDay and their active and completed iterations (id, title, startDate, duration).",
      inputSchema: {
        type: "object",
        properties: { ...PROJECT_PROPERTIES },
      },
    },
    handler: async (args, ctx) => {
      const projectId = await projectIdFromArgs(ctx.graphql, args);
      let project: any;
      const collected = await collect<any>(
        async (after, first) => {
          const node = await projectNode(
            ctx.graphql,
            projectId,
            `
            query($id: ID!, $first: Int!, $after: String) {
              node(id: $id) {
                __typename
                ... on ProjectV2 {
                  id number title url
                  fields(first: $first, after: $after) {
                    totalCount
                    pageInfo { hasNextPage endCursor }
                    nodes {
                      __typename
                      ... on ProjectV2FieldCommon { id name dataType isIssueField }
                      ... on ProjectV2SingleSelectField { options { id name color description } }
                      ... on ProjectV2MultiSelectField { multiSelectOptions { id name color description } }
                      ... on ProjectV2IterationField {
                        configuration {
                          duration startDay
                          iterations { id title startDate duration }
                          completedIterations { id title startDate duration }
                        }
                      }
                    }
                  }
                }
              }
            }
          `,
            { first, after }
          );
          project = node;
          return node.fields;
        },
        { limit: MAX_PAGE_SIZE, after: null, all: true, maxItems: 1000 }
      );

      return jsonResult({
        project: {
          id: project.id,
          number: project.number,
          title: project.title,
          url: project.url,
        },
        totalCount: collected.totalCount,
        returned: collected.nodes.length,
        truncated: collected.truncated,
        fields: collected.nodes
          .filter((field) => field.name)
          .map((field) => {
            const flat: Record<string, unknown> = {
              id: field.id,
              name: field.name,
              dataType: field.dataType,
            };
            if (field.isIssueField) flat.isIssueField = true;
            const options = field.options ?? field.multiSelectOptions;
            if (options) flat.options = options;
            if (field.configuration) {
              flat.duration = field.configuration.duration;
              flat.startDay = field.configuration.startDay;
              flat.iterations = field.configuration.iterations ?? [];
              flat.completedIterations = field.configuration.completedIterations ?? [];
            }
            return flat;
          }),
      });
    },
  },
  {
    definition: {
      name: "list_project_views",
      description:
        "List the views of a ProjectsV2 project: id, name, number, layout (TABLE_LAYOUT / BOARD_LAYOUT / ROADMAP_LAYOUT), filter, visibleFields, groupBy, verticalGroupBy (board columns) and sortBy (field + direction). A view's filter can be passed as `query` to list_project_items to read what that view shows.",
      inputSchema: {
        type: "object",
        properties: { ...PROJECT_PROPERTIES },
      },
    },
    handler: async (args, ctx) => {
      const projectId = await projectIdFromArgs(ctx.graphql, args);
      let project: any;
      const names = (connection: any): string[] =>
        (connection?.nodes ?? []).filter((f: any) => f?.name).map((f: any) => f.name);

      const collected = await collect<any>(
        async (after, first) => {
          const node = await projectNode(
            ctx.graphql,
            projectId,
            `
            query($id: ID!, $first: Int!, $after: String) {
              node(id: $id) {
                __typename
                ... on ProjectV2 {
                  id number title url
                  views(first: $first, after: $after) {
                    totalCount
                    pageInfo { hasNextPage endCursor }
                    nodes {
                      id name number layout filter createdAt updatedAt
                      fields(first: 50) { nodes { ...FieldCommon } }
                      groupByFields(first: 10) { nodes { ...FieldCommon } }
                      verticalGroupByFields(first: 10) { nodes { ...FieldCommon } }
                      sortByFields(first: 10) { nodes { direction field { ...FieldCommon } } }
                    }
                  }
                }
              }
            }
            ${FIELD_COMMON}
          `,
            { first, after }
          );
          project = node;
          return node.views;
        },
        { limit: 50, after: null, all: true, maxItems: 500 }
      );

      return jsonResult({
        project: {
          id: project.id,
          number: project.number,
          title: project.title,
          url: project.url,
        },
        totalCount: collected.totalCount,
        returned: collected.nodes.length,
        truncated: collected.truncated,
        views: collected.nodes.map((view) => ({
          id: view.id,
          name: view.name,
          number: view.number,
          layout: view.layout,
          filter: view.filter ?? null,
          visibleFields: names(view.fields),
          groupBy: names(view.groupByFields),
          verticalGroupBy: names(view.verticalGroupByFields),
          sortBy: (view.sortByFields?.nodes ?? [])
            .filter((sort: any) => sort?.field?.name)
            .map((sort: any) => ({ field: sort.field.name, direction: sort.direction })),
          createdAt: view.createdAt,
          updatedAt: view.updatedAt,
        })),
      });
    },
  },
  {
    definition: {
      name: "list_sub_issues",
      description:
        "List the sub-issues (children) of an issue with their state, assignees, issue type and own sub-issue progress, plus the issue's parent and overall sub-issue summary. Paginated: endCursor + hasNextPage, or all=true.",
      inputSchema: {
        type: "object",
        properties: {
          issue: {
            type: "string",
            description: "The parent issue, as owner/repo#123 or a URL",
          },
          owner: { type: "string", description: "Repository owner (instead of 'issue')" },
          repo: { type: "string", description: "Repository name (instead of 'issue')" },
          issueNumber: { type: "number", description: "Issue number (instead of 'issue')" },
          ...PAGING_PROPERTIES("sub-issue", SUB_ISSUES_DEFAULTS),
        },
      },
    },
    handler: async (args, ctx) => {
      const ref = issueRefFromArgs(args);
      const paging = parsePaging(args, SUB_ISSUES_DEFAULTS);
      const where = `${ref.owner}/${ref.repo}#${ref.number}`;
      let issue: any;

      const collected = await collect<any>(async (after, first) => {
        let data: any;
        try {
          data = await ctx.graphql<any>(
            `
            query($owner: String!, $repo: String!, $number: Int!, $first: Int!, $after: String) {
              repository(owner: $owner, name: $repo) {
                issueOrPullRequest(number: $number) {
                  __typename
                  ... on Issue {
                    id number title url state
                    repository { nameWithOwner }
                    subIssuesSummary { total completed percentCompleted }
                    parent { id number title url state repository { nameWithOwner } }
                    subIssues(first: $first, after: $after) {
                      totalCount
                      pageInfo { hasNextPage endCursor }
                      nodes {
                        id number title url state stateReason
                        repository { nameWithOwner }
                        issueType { name }
                        assignees(first: 10) { nodes { login } }
                        subIssuesSummary { total completed percentCompleted }
                      }
                    }
                  }
                }
              }
            }
          `,
            { owner: ref.owner, repo: ref.repo, number: ref.number, first, after }
          );
        } catch (error) {
          if (isNotFound(error)) throw new Error(`No issue ${where} (or the credential cannot see it)`);
          throw error;
        }
        const found = data?.repository?.issueOrPullRequest;
        if (!found) throw new Error(`No issue ${where} (or the credential cannot see it)`);
        if (found.__typename !== "Issue") {
          throw new Error(`${where} is a pull request; only issues have sub-issues`);
        }
        issue = found;
        return found.subIssues;
      }, paging);

      const brief = (node: any) => ({
        id: node.id,
        number: node.number,
        title: node.title,
        url: node.url,
        state: node.state,
        repository: node.repository?.nameWithOwner ?? null,
      });

      return jsonResult({
        issue: brief(issue),
        parent: issue.parent ? brief(issue.parent) : null,
        summary: issue.subIssuesSummary ?? null,
        ...pageSummary(collected),
        subIssues: collected.nodes.map((node) => ({
          ...brief(node),
          stateReason: node.stateReason ?? null,
          issueType: node.issueType?.name ?? null,
          assignees: (node.assignees?.nodes ?? []).filter(Boolean).map((u: any) => u.login),
          subIssues: node.subIssuesSummary ?? null,
        })),
      });
    },
  },
  {
    definition: {
      name: "list_issue_types",
      description:
        "List the issue types (e.g. Task, Bug, Feature) available to a repository, or to an organization when no repo is given: id, name, description, color, isEnabled. For a user-owned repository pass repo: GitHub does not list issue types for a user account on its own.",
      inputSchema: {
        type: "object",
        properties: {
          owner: { type: "string", description: "Repository owner, or organization login" },
          repo: {
            type: "string",
            description: "Repository name. Omit to list an organization's issue types",
          },
        },
        required: ["owner"],
      },
    },
    handler: async (args, ctx) => {
      const owner = optionalString(args, "owner");
      if (!owner) throw new Error("Missing required parameter: 'owner'");
      const { scope, issueTypes } = await fetchIssueTypes(
        ctx.graphql,
        owner,
        optionalString(args, "repo")
      );
      return jsonResult({
        scope,
        totalCount: issueTypes.length,
        issueTypes: issueTypes.map((type) => ({
          id: type.id,
          name: type.name,
          description: type.description ?? null,
          color: type.color,
          isEnabled: type.isEnabled,
        })),
      });
    },
  },
];
