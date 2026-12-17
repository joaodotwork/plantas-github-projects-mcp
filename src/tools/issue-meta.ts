import type { GraphQLFn } from "../lib/graphql.js";
import { paginateQuery } from "../lib/paginate.js";
import {
  parseIssueRef,
  resolveIssueOrPullRequest,
  type IssueRef,
  type ResolvedIssueOrPullRequest,
} from "../lib/resolve.js";
import { jsonResult } from "../lib/result.js";
import type { ToolModule } from "./registry.js";

/**
 * Issue metadata: issue type, labels, assignees, title / body / state and
 * blocked-by dependencies, all addressed by what a person types (names,
 * logins, `owner/repo#123`) instead of node IDs.
 *
 * The lookups here are also used by `create_issue` (src/tools/issues.ts) and
 * `get_repository_info` (src/tools/repositories.ts).
 */

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/** A required list of non-empty strings; a single string counts as a list of one. */
export function stringList(value: unknown, param: string): string[] {
  const list = typeof value === "string" ? [value] : value;
  if (!Array.isArray(list) || list.some((item) => !isNonEmptyString(item))) {
    throw new Error(`'${param}' must be an array of non-empty strings`);
  }
  // Drop case-insensitive repeats, keep the first spelling.
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list as string[]) {
    const text = item.trim();
    const key = text.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(text);
    }
  }
  return out;
}

function positiveInt(value: unknown): number | undefined {
  const n = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : undefined;
}

/**
 * The issue or pull request a tool call is about: `issue` as `owner/repo#123`
 * or a URL, or `owner` + `repo` + `issueNumber` (the shape the older tools
 * use). `issue` may also be a bare number or `#123` next to `owner` + `repo`.
 */
export function issueRefFromArgs(args: Record<string, unknown>): IssueRef {
  const { issue, owner, repo } = args;
  const hasRepo = isNonEmptyString(owner) && isNonEmptyString(repo);

  if (issue !== undefined && issue !== null && issue !== "") {
    if (hasRepo) {
      return parseRelatedIssueRef(issue, { owner: owner.trim(), repo: repo.trim() }, "issue");
    }
    if (typeof issue !== "string") {
      throw new Error(
        "'issue' must be a string like owner/repo#123 or an issue / pull request URL (a bare number needs 'owner' and 'repo' too)"
      );
    }
    return parseIssueRef(issue);
  }

  const number = positiveInt(args.issueNumber);
  if (hasRepo && number !== undefined) {
    return { owner: owner.trim(), repo: repo.trim(), number };
  }
  throw new Error(
    "Say which issue or pull request: pass 'issue' as owner/repo#123 or a URL, or pass 'owner', 'repo' and 'issueNumber'"
  );
}

/**
 * A reference to another issue, given next to a known repository: a number or
 * `#123` means that repository, otherwise `owner/repo#123` or a URL.
 */
export function parseRelatedIssueRef(
  value: unknown,
  base: { owner: string; repo: string },
  param: string
): IssueRef {
  const bare =
    typeof value === "string" ? /^#?(\d+)$/.exec(value.trim())?.[1] : undefined;
  const number = positiveInt(bare ?? value);
  if (number !== undefined) return { ...base, number };
  if (!isNonEmptyString(value)) {
    throw new Error(
      `'${param}' must be an issue number, owner/repo#123 or an issue URL`
    );
  }
  return parseIssueRef(value);
}

const ISSUE_REF_PROPERTIES = {
  issue: {
    type: "string",
    description:
      "Issue or pull request as owner/repo#123 or its URL. Alternative to owner + repo + issueNumber.",
  },
  owner: {
    type: "string",
    description: "Repository owner (with repo and issueNumber)",
  },
  repo: {
    type: "string",
    description: "Repository name (with owner and issueNumber)",
  },
  issueNumber: {
    type: "number",
    description: "Issue or pull request number (with owner and repo)",
  },
} as const;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hasErrorType(error: any, type: string): boolean {
  return Boolean(error?.errors?.some?.((e: any) => e?.type === type));
}

/** Closest names first: exact-insensitive, then containment, then edit distance. */
export function closestNames(wanted: string, names: readonly string[], limit = 5): string[] {
  const w = wanted.toLowerCase();
  const scored = names
    .map((name) => {
      const n = name.toLowerCase();
      const contains = n.includes(w) || w.includes(n);
      const distance = editDistance(w, n);
      return { name, score: contains ? Math.min(distance, 2) : distance };
    })
    .filter(({ score }) => score <= Math.max(2, Math.ceil(w.length / 2)))
    .sort((a, b) => a.score - b.score || a.name.localeCompare(b.name));
  return scored.slice(0, limit).map(({ name }) => name);
}

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    previous = current;
  }
  return previous[b.length];
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

export interface RepoLabel {
  id: string;
  name: string;
}

export interface RepositoryLabels {
  repositoryId: string;
  labels: RepoLabel[];
  /** True when the repository has more labels than `MAX_LABELS`. */
  truncated: boolean;
}

/** Upper bound on labels read from one repository (100 per request). */
export const MAX_LABELS = 5000;
/** Below this many labels, an unknown-label error lists all of them. */
const LIST_ALL_LABELS_UP_TO = 50;
const DEFAULT_LABEL_COLOR = "ededed";

/** Every label of a repository, paged 100 at a time. */
export async function listRepositoryLabels(
  gql: GraphQLFn,
  owner: string,
  repo: string
): Promise<RepositoryLabels> {
  let repositoryId: string | undefined;
  const { nodes, truncated } = await paginateQuery<RepoLabel>(
    gql,
    `
    query($owner: String!, $repo: String!, $first: Int!, $after: String) {
      repository(owner: $owner, name: $repo) {
        id
        labels(first: $first, after: $after, orderBy: {field: NAME, direction: ASC}) {
          nodes { id name }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  `,
    { owner, repo },
    (data) => {
      if (!data.repository) {
        throw new Error(`Repository ${owner}/${repo} not found (or the credential cannot see it)`);
      }
      repositoryId = data.repository.id;
      return data.repository.labels;
    },
    { maxItems: MAX_LABELS }
  );
  return { repositoryId: repositoryId!, labels: nodes, truncated };
}

export interface ResolvedLabels {
  /** In the order asked for, with the repository's own spelling. */
  labels: RepoLabel[];
  /** Names of labels created because `createMissing` was set. */
  created: string[];
}

/**
 * Turn label names into label IDs, case-insensitively. An unknown name fails
 * with the closest and (for small repositories) all available labels, unless
 * `createMissing` is set, in which case the label is created (grey, no
 * description).
 */
export async function resolveLabels(
  gql: GraphQLFn,
  owner: string,
  repo: string,
  names: readonly string[],
  options: { createMissing?: boolean; offerCreate?: boolean } = {}
): Promise<ResolvedLabels> {
  if (names.length === 0) return { labels: [], created: [] };

  const { repositoryId, labels: available, truncated } = await listRepositoryLabels(
    gql,
    owner,
    repo
  );
  const byName = new Map(available.map((label) => [label.name.toLowerCase(), label]));

  const missing = names.filter((name) => !byName.has(name.toLowerCase()));
  const created: string[] = [];

  if (missing.length > 0 && !options.createMissing) {
    const allNames = available.map((label) => label.name);
    const hints = missing.map((name) => {
      const close = closestNames(name, allNames);
      return close.length > 0
        ? `"${name}" (closest: ${close.join(", ")})`
        : `"${name}" (nothing similar)`;
    });
    const listing =
      allNames.length === 0
        ? "The repository has no labels."
        : allNames.length <= LIST_ALL_LABELS_UP_TO
          ? `Available labels: ${allNames.join(", ")}.`
          : `The repository has ${allNames.length}${truncated ? "+" : ""} labels; get_repository_info lists them.`;
    throw new Error(
      `Unknown label${missing.length > 1 ? "s" : ""} in ${owner}/${repo}: ${hints.join("; ")}. ${listing}${
        options.offerCreate === false ? "" : " Pass createMissing: true to create missing labels."
      }`
    );
  }

  for (const name of missing) {
    let result: any;
    try {
      result = await gql<any>(
        `
        mutation($repositoryId: ID!, $name: String!, $color: String!) {
          createLabel(input: { repositoryId: $repositoryId, name: $name, color: $color }) {
            label { id name }
          }
        }
      `,
        { repositoryId, name, color: DEFAULT_LABEL_COLOR }
      );
    } catch (error) {
      const done = created.length > 0 ? ` (already created: ${created.join(", ")})` : "";
      throw new Error(
        `Could not create label "${name}" in ${owner}/${repo}: ${errorMessage(error)}${done}`
      );
    }
    const label: RepoLabel = result.createLabel.label;
    byName.set(name.toLowerCase(), label);
    created.push(label.name);
  }

  return { labels: names.map((name) => byName.get(name.toLowerCase())!), created };
}

// ---------------------------------------------------------------------------
// Issue types
// ---------------------------------------------------------------------------

export interface IssueTypeInfo {
  id: string;
  name: string;
  description: string | null;
  isEnabled: boolean;
}

export interface RepositoryIssueTypes {
  ownerLogin: string;
  ownerType: string;
  /** `null` when GitHub returns no issue type collection for the repository. */
  types: IssueTypeInfo[] | null;
}

/**
 * The issue types an issue in this repository can take
 * (`Repository.issueTypes`). Observed in December 2026: GitHub answers this
 * for organization-owned and user-owned repositories alike (Task / Bug /
 * Feature by default). In August 2026 it was `null` for user-owned ones, so
 * a `null` or empty answer is still handled and explained.
 */
export async function getRepositoryIssueTypes(
  gql: GraphQLFn,
  owner: string,
  repo: string
): Promise<RepositoryIssueTypes> {
  let result: any;
  try {
    result = await gql<any>(
      `
      query($owner: String!, $repo: String!) {
        repository(owner: $owner, name: $repo) {
          owner { __typename login }
          issueTypes(first: 100) {
            nodes { id name description isEnabled }
          }
        }
      }
    `,
      { owner, repo }
    );
  } catch (error) {
    if (hasErrorType(error, "FORBIDDEN")) {
      throw new Error(
        `Cannot read the issue types of ${owner}/${repo}: ${errorMessage(error)}. The credential needs read access to the repository's (or organization's) issue types.`
      );
    }
    throw error;
  }
  if (!result.repository) {
    throw new Error(`Repository ${owner}/${repo} not found (or the credential cannot see it)`);
  }
  const connection = result.repository.issueTypes;
  return {
    ownerLogin: result.repository.owner?.login ?? owner,
    ownerType: result.repository.owner?.__typename ?? "Unknown",
    types: connection ? (connection.nodes ?? []).filter(Boolean) : null,
  };
}

/** Why a repository has no issue type to offer, in words a caller can act on. */
function issueTypesUnavailable(owner: string, repo: string, info: RepositoryIssueTypes): Error {
  const where = `${owner}/${repo}`;
  if (info.types === null) {
    return new Error(
      info.ownerType === "Organization"
        ? `Issue types are not available on ${where}: GitHub returned no issue types for this repository, so there is nothing to set. Check that issue types are enabled for the organization "${info.ownerLogin}" and that the credential can read them.`
        : `Issue types are not available on ${where}: GitHub returned no issue types for this repository, which belongs to the user account "${info.ownerLogin}". Issue types come from organizations and are offered on user-owned repositories only where GitHub has enabled them; there is nothing to set here.`
    );
  }
  return new Error(
    info.ownerType === "Organization"
      ? `No issue types are enabled on ${where}. An owner of the organization "${info.ownerLogin}" can add them under Settings > Planning > Issue types.`
      : `No issue types are enabled on ${where} (owned by the user account "${info.ownerLogin}"), so there is nothing to set.`
  );
}

/**
 * Find an issue type by name (case-insensitive). Fails with the available
 * names when the name is unknown, and with the reason when the repository has
 * no issue types.
 */
export async function resolveIssueType(
  gql: GraphQLFn,
  owner: string,
  repo: string,
  name: string
): Promise<IssueTypeInfo> {
  const info = await getRepositoryIssueTypes(gql, owner, repo);
  const enabled = (info.types ?? []).filter((type) => type.isEnabled !== false);
  const wanted = name.trim().toLowerCase();
  const match = (info.types ?? []).find((type) => type.name.toLowerCase() === wanted);

  if (match && match.isEnabled !== false) return match;
  if (enabled.length === 0) throw issueTypesUnavailable(owner, repo, info);

  const available = `Available types: ${enabled.map((type) => type.name).join(", ")}`;
  if (match) {
    throw new Error(
      `Issue type "${match.name}" is disabled in ${owner}/${repo}. ${available}`
    );
  }
  throw new Error(`Issue type "${name}" not found in ${owner}/${repo}. ${available}`);
}

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

export interface ResolvedUser {
  id: string;
  login: string;
}

/** Turn logins (with or without a leading @) into user node IDs; unknown logins are all named in one error. */
export async function resolveUsers(
  gql: GraphQLFn,
  logins: readonly string[]
): Promise<ResolvedUser[]> {
  const unknown: string[] = [];
  const users = await Promise.all(
    logins.map(async (raw) => {
      const login = raw.replace(/^@/, "");
      try {
        const result = await gql<any>(
          `
          query($login: String!) {
            user(login: $login) {
              id
              login
            }
          }
        `,
          { login }
        );
        if (result.user) return result.user as ResolvedUser;
      } catch (error) {
        if (!hasErrorType(error, "NOT_FOUND")) throw error;
      }
      unknown.push(login);
      return undefined;
    })
  );
  if (unknown.length > 0) {
    throw new Error(
      `No GitHub user with the login${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}. Assignees must be user logins (not organizations, teams or display names).`
    );
  }
  return users as ResolvedUser[];
}

// ---------------------------------------------------------------------------
// Projects (for create_issue)
// ---------------------------------------------------------------------------

export interface ProjectTarget {
  owner: string;
  number: number;
  projectId: string;
  title: string;
  /** Present when a status was asked for. */
  status?: { fieldId: string; optionId: string; name: string };
}

/**
 * Resolve a project by owner + number and, when `status` is given, the Status
 * field option with that name (case-insensitive). Read-only, so it can run
 * before anything is created.
 */
export async function resolveProjectTarget(
  gql: GraphQLFn,
  owner: string,
  number: number,
  status?: string
): Promise<ProjectTarget> {
  let project: any;
  try {
    const result = await gql<any>(
      `
      query($owner: String!, $number: Int!) {
        repositoryOwner(login: $owner) {
          ... on User { projectV2(number: $number) { ...ProjectTarget } }
          ... on Organization { projectV2(number: $number) { ...ProjectTarget } }
        }
      }
      fragment ProjectTarget on ProjectV2 {
        id
        title
        field(name: "Status") {
          ... on ProjectV2SingleSelectField { id options { id name } }
        }
      }
    `,
      { owner, number }
    );
    project = result.repositoryOwner?.projectV2;
  } catch (error) {
    if (!hasErrorType(error, "NOT_FOUND")) throw error;
  }
  if (!project) {
    throw new Error(
      `Project #${number} not found for owner "${owner}" (or the credential cannot see it)`
    );
  }

  const target: ProjectTarget = { owner, number, projectId: project.id, title: project.title };
  if (status !== undefined) {
    const options: Array<{ id: string; name: string }> = project.field?.options ?? [];
    if (!project.field?.id) {
      throw new Error(`Project #${number} of ${owner} has no single-select "Status" field`);
    }
    const option = options.find((o) => o.name.toLowerCase() === status.trim().toLowerCase());
    if (!option) {
      throw new Error(
        `Status "${status}" not found in project #${number} of ${owner}. Available options: ${options.map((o) => o.name).join(", ")}`
      );
    }
    target.status = { fieldId: project.field.id, optionId: option.id, name: option.name };
  }
  return target;
}

// ---------------------------------------------------------------------------
// Shared pieces of the tools
// ---------------------------------------------------------------------------

function describe(target: ResolvedIssueOrPullRequest): string {
  return `${target.type === "PullRequest" ? "Pull request" : "Issue"} ${target.owner}/${target.repo}#${target.number}`;
}

function summary(target: ResolvedIssueOrPullRequest) {
  return { type: target.type, number: target.number, url: target.url };
}

function names(connection: any, key: "name" | "login"): string[] {
  return (connection?.nodes ?? []).filter(Boolean).map((node: any) => node[key]);
}

/**
 * `resolveIssueOrPullRequest` with one clear "not found" message. Against the
 * real API a missing issue or repository does not come back as null: the
 * request fails with a NOT_FOUND error, which the shared helper lets through.
 */
export async function resolveTarget(
  gql: GraphQLFn,
  ref: IssueRef
): Promise<ResolvedIssueOrPullRequest> {
  try {
    return await resolveIssueOrPullRequest(gql, ref);
  } catch (error) {
    if (!hasErrorType(error, "NOT_FOUND")) throw error;
    throw new Error(
      `No issue or pull request #${ref.number} in ${ref.owner}/${ref.repo} (or the repository does not exist, or the credential cannot see it)`
    );
  }
}

async function resolveIssueOnly(
  gql: GraphQLFn,
  ref: IssueRef,
  what: string
): Promise<ResolvedIssueOrPullRequest> {
  const target = await resolveTarget(gql, ref);
  if (target.type !== "Issue") {
    throw new Error(
      `${target.owner}/${target.repo}#${target.number} is a pull request; ${what} apply to issues only.`
    );
  }
  return target;
}

type StateReason = "COMPLETED" | "NOT_PLANNED" | "DUPLICATE";

function parseState(value: unknown): "OPEN" | "CLOSED" | undefined {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim().toLowerCase();
  if (text === "open" || text === "reopen" || text === "reopened") return "OPEN";
  if (text === "closed" || text === "close") return "CLOSED";
  throw new Error(`'state' must be "open" or "closed", got "${value}"`);
}

function parseStateReason(value: unknown): StateReason | undefined {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim().toUpperCase().replace(/[\s-]+/g, "_");
  if (text === "COMPLETED" || text === "NOT_PLANNED" || text === "DUPLICATE") return text;
  throw new Error(
    `'stateReason' must be "completed", "not_planned" or "duplicate", got "${value}"`
  );
}

const LABELS_SELECTION = `labels(first: 100) { totalCount nodes { name } }`;
const ASSIGNEES_SELECTION = `assignees(first: 100) { nodes { login } }`;

/**
 * What an add or remove actually changed, from the names held before and
 * after it. The mutations accept a label or assignee that is already there
 * (or already gone) without saying so, and echoing the request back would
 * report a change that did not happen.
 */
function reportChange(
  mode: "add" | "remove",
  requested: string[],
  before: string[],
  after: string[]
) {
  const had = new Set(before.map((name) => name.toLowerCase()));
  const has = new Set(after.map((name) => name.toLowerCase()));
  const wasThere = (name: string) => had.has(name.toLowerCase());
  const isThere = (name: string) => has.has(name.toLowerCase());
  return mode === "add"
    ? {
        added: requested.filter((name) => !wasThere(name) && isThere(name)),
        alreadyPresent: requested.filter(wasThere),
      }
    : {
        removed: requested.filter((name) => wasThere(name) && !isThere(name)),
        notPresent: requested.filter((name) => !wasThere(name)),
      };
}

/** Label names or assignee logins currently on an issue or pull request. */
async function currentNames(
  gql: GraphQLFn,
  id: string,
  what: "labels" | "assignees"
): Promise<string[]> {
  const result = await gql<any>(
    what === "labels"
      ? `
      query($id: ID!) {
        node(id: $id) {
          ... on Labelable { ${LABELS_SELECTION} }
        }
      }
    `
      : `
      query($id: ID!) {
        node(id: $id) {
          ... on Assignable { ${ASSIGNEES_SELECTION} }
        }
      }
    `,
    { id }
  );
  return names(result?.node?.[what], what === "labels" ? "name" : "login");
}

async function changeLabels(
  gql: GraphQLFn,
  args: Record<string, unknown>,
  mode: "add" | "remove" | "set"
) {
  const ref = issueRefFromArgs(args);
  const wanted =
    mode === "set" && Array.isArray(args.labels) && args.labels.length === 0
      ? []
      : stringList(args.labels, "labels");
  if (wanted.length === 0 && mode !== "set") {
    throw new Error("'labels' must name at least one label");
  }

  const target = await resolveTarget(gql, ref);
  const { labels, created } = await resolveLabels(gql, target.owner, target.repo, wanted, {
    createMissing: mode !== "remove" && args.createMissing === true,
    // remove_labels has no createMissing: do not suggest it (seen in the live run).
    offerCreate: mode !== "remove",
  });
  const labelIds = labels.map((label) => label.id);
  const variables = { id: target.id, labelIds };
  // An issue holds at most 100 labels, so one page is all of them.
  const before = mode === "set" ? [] : await currentNames(gql, target.id, "labels");

  let labelable: any;
  if (mode === "add") {
    const result = await gql<any>(
      `
      mutation($id: ID!, $labelIds: [ID!]!) {
        addLabelsToLabelable(input: { labelableId: $id, labelIds: $labelIds }) {
          labelable { ${LABELS_SELECTION} }
        }
      }
    `,
      variables
    );
    labelable = result.addLabelsToLabelable.labelable;
  } else if (mode === "remove") {
    const result = await gql<any>(
      `
      mutation($id: ID!, $labelIds: [ID!]!) {
        removeLabelsFromLabelable(input: { labelableId: $id, labelIds: $labelIds }) {
          labelable { ${LABELS_SELECTION} }
        }
      }
    `,
      variables
    );
    labelable = result.removeLabelsFromLabelable.labelable;
  } else if (labelIds.length === 0) {
    const result = await gql<any>(
      `
      mutation($id: ID!) {
        clearLabelsFromLabelable(input: { labelableId: $id }) {
          labelable { ${LABELS_SELECTION} }
        }
      }
    `,
      { id: target.id }
    );
    labelable = result.clearLabelsFromLabelable.labelable;
  } else if (target.type === "PullRequest") {
    const result = await gql<any>(
      `
      mutation($id: ID!, $labelIds: [ID!]) {
        updatePullRequest(input: { pullRequestId: $id, labelIds: $labelIds }) {
          pullRequest { ${LABELS_SELECTION} }
        }
      }
    `,
      variables
    );
    labelable = result.updatePullRequest.pullRequest;
  } else {
    const result = await gql<any>(
      `
      mutation($id: ID!, $labelIds: [ID!]) {
        updateIssue(input: { id: $id, labelIds: $labelIds }) {
          issue { ${LABELS_SELECTION} }
        }
      }
    `,
      variables
    );
    labelable = result.updateIssue.issue;
  }

  const requested = labels.map((label) => label.name);
  const after = names(labelable?.labels, "name");
  return {
    ...summary(target),
    ...(mode === "set" ? {} : reportChange(mode, requested, before, after)),
    ...(created.length > 0 ? { createdLabels: created } : {}),
    labels: after,
  };
}

async function changeAssignees(
  gql: GraphQLFn,
  args: Record<string, unknown>,
  mode: "add" | "remove"
) {
  const ref = issueRefFromArgs(args);
  const logins = stringList(args.assignees, "assignees");
  if (logins.length === 0) throw new Error("'assignees' must name at least one login");

  const target = await resolveTarget(gql, ref);
  const users = await resolveUsers(gql, logins);
  const variables = { id: target.id, assigneeIds: users.map((user) => user.id) };
  const before = await currentNames(gql, target.id, "assignees");

  const mutation = mode === "add" ? "addAssigneesToAssignable" : "removeAssigneesFromAssignable";
  const result = await gql<any>(
    `
    mutation($id: ID!, $assigneeIds: [ID!]!) {
      ${mutation}(input: { assignableId: $id, assigneeIds: $assigneeIds }) {
        assignable { ${ASSIGNEES_SELECTION} }
      }
    }
  `,
    variables
  );

  const after = names(result[mutation].assignable?.assignees, "login");
  return {
    ...summary(target),
    ...reportChange(mode, users.map((user) => user.login), before, after),
    assignees: after,
  };
}

async function changeBlockedBy(
  gql: GraphQLFn,
  args: Record<string, unknown>,
  mode: "add" | "remove"
) {
  const ref = issueRefFromArgs(args);
  if (args.blockedBy === undefined || args.blockedBy === null || args.blockedBy === "") {
    throw new Error(
      "Missing required parameter: 'blockedBy' (the blocking issue: a number in the same repository, owner/repo#123 or a URL)"
    );
  }
  const blockingRef = parseRelatedIssueRef(args.blockedBy, ref, "blockedBy");

  const target = await resolveIssueOnly(gql, ref, "issue dependencies");
  const blocking = await resolveIssueOnly(gql, blockingRef, "issue dependencies");
  if (blocking.id === target.id) {
    throw new Error("An issue cannot be blocked by itself");
  }

  const blockingName = `${blocking.owner}/${blocking.repo}#${blocking.number}`;
  const listed = (nodes: any[] | undefined) =>
    (nodes ?? []).filter(Boolean).map((node: any) => ({
      issue: `${node.repository?.nameWithOwner}#${node.number}`,
      title: node.title,
      url: node.url,
    }));
  const readBlockedBy = async () => {
    const result = await gql<any>(
      `
      query BlockedByNow($id: ID!) {
        node(id: $id) {
          ... on Issue { blockedBy(first: 100) { totalCount ${BLOCKED_BY_NODES} pageInfo { hasNextPage } } }
        }
      }
    `,
      { id: target.id }
    );
    return result?.node?.blockedBy;
  };
  /** Nothing to do: the dependency is already as asked. Success, with `changed: false`. */
  const unchanged = (nodes: any[] | undefined, issue?: any) => ({
    number: issue?.number ?? target.number,
    url: issue?.url ?? target.url,
    changed: false,
    [mode === "add" ? "alreadyPresent" : "notPresent"]: blockingName,
    blockedBy: listed(nodes),
  });

  // Asking twice must not fail, or claim a change. GitHub answers a repeated
  // add with a bare "Target issue has already been taken", and accepts the
  // removal of a blocker that is not there without a word (both seen live).
  const before = await readBlockedBy();
  const isBlocking = (before?.nodes ?? []).some((node: any) => node?.id === blocking.id);
  // Beyond 100 blockers the read cannot rule the blocker out, so the mutation decides.
  const complete = before?.pageInfo?.hasNextPage !== true;
  if (mode === "add" ? isBlocking : !isBlocking && complete) return unchanged(before?.nodes);

  const mutation = mode === "add" ? "addBlockedBy" : "removeBlockedBy";
  let result: any;
  try {
    result = await gql<any>(
      `
      mutation($issueId: ID!, $blockingIssueId: ID!) {
        ${mutation}(input: { issueId: $issueId, blockingIssueId: $blockingIssueId }) {
          issue {
            number
            url
            blockedBy(first: 100) { totalCount ${BLOCKED_BY_NODES} }
          }
        }
      }
    `,
      { issueId: target.id, blockingIssueId: blocking.id }
    );
  } catch (error) {
    // Lost a race with another writer, or the blocker was beyond the first 100.
    if (mode !== "add" || !ALREADY_BLOCKING.test(errorMessage(error))) throw error;
    return unchanged((await readBlockedBy())?.nodes);
  }

  const issue = result[mutation].issue;
  // Only reachable with more than 100 blockers: the removal was accepted, and
  // the count says whether anything went.
  if (
    mode === "remove" &&
    !isBlocking &&
    typeof before?.totalCount === "number" &&
    issue?.blockedBy?.totalCount === before.totalCount
  ) {
    return unchanged(issue.blockedBy.nodes, issue);
  }
  return {
    number: issue?.number ?? target.number,
    url: issue?.url ?? target.url,
    changed: true,
    [mode === "add" ? "added" : "removed"]: blockingName,
    blockedBy: listed(issue?.blockedBy?.nodes),
  };
}

const BLOCKED_BY_NODES = `nodes { id number title url repository { nameWithOwner } }`;

/** GitHub's wording when the blocker is already there: "Target issue has already been taken". */
const ALREADY_BLOCKING = /already been taken/i;

async function setIssueType(gql: GraphQLFn, args: Record<string, unknown>) {
  const ref = issueRefFromArgs(args);
  if (args.type === undefined) {
    throw new Error(
      "Missing required parameter: 'type'. Pass an issue type name (e.g. \"Bug\") to set it, or null to clear it."
    );
  }
  if (args.type !== null && typeof args.type !== "string") {
    throw new Error("'type' must be an issue type name or null");
  }
  const typeName = typeof args.type === "string" ? args.type.trim() : "";

  const target = await resolveIssueOnly(gql, ref, "issue types (Task / Bug / Feature)");
  const issueType =
    typeName === "" ? null : await resolveIssueType(gql, target.owner, target.repo, typeName);

  const result = await gql<any>(
    `
    mutation($issueId: ID!, $issueTypeId: ID) {
      updateIssueIssueType(input: { issueId: $issueId, issueTypeId: $issueTypeId }) {
        issue {
          number
          url
          issueType { id name }
        }
      }
    }
  `,
    { issueId: target.id, issueTypeId: issueType?.id ?? null }
  );

  const issue = result.updateIssueIssueType.issue;
  return {
    type: "Issue" as const,
    number: issue?.number ?? target.number,
    url: issue?.url ?? target.url,
    issueType: issue?.issueType?.name ?? null,
  };
}

const ISSUE_STATE_SELECTION = `number url title state stateReason`;

async function updateIssue(gql: GraphQLFn, args: Record<string, unknown>) {
  const ref = issueRefFromArgs(args);
  const { title, body } = args;
  if (title !== undefined && !isNonEmptyString(title)) {
    throw new Error("'title' must be a non-empty string");
  }
  if (body !== undefined && typeof body !== "string") {
    throw new Error("'body' must be a string (an empty string clears it)");
  }
  const stateReason = parseStateReason(args.stateReason);
  const hasDuplicateOf =
    args.duplicateOf !== undefined && args.duplicateOf !== null && args.duplicateOf !== "";
  let state = parseState(args.state);
  if (state === "OPEN" && (stateReason || hasDuplicateOf)) {
    throw new Error("'stateReason' and 'duplicateOf' only apply when closing (state: \"closed\")");
  }
  if (state === undefined && (stateReason || hasDuplicateOf)) state = "CLOSED";
  if (stateReason && stateReason !== "DUPLICATE" && hasDuplicateOf) {
    throw new Error("'duplicateOf' needs stateReason \"duplicate\" (or no stateReason)");
  }

  const hasText = title !== undefined || body !== undefined;
  if (!hasText && state === undefined) {
    throw new Error("Nothing to update: pass at least one of 'title', 'body', 'state'");
  }

  const target = await resolveTarget(gql, ref);
  const changed: string[] = [
    ...(title !== undefined ? ["title"] : []),
    ...(body !== undefined ? ["body"] : []),
  ];

  // Only the fields that were passed are sent: an absent body must stay as it is.
  const textDeclarations =
    (title !== undefined ? ", $title: String" : "") +
    (body !== undefined ? ", $body: String" : "");
  const textInputs =
    (title !== undefined ? ", title: $title" : "") + (body !== undefined ? ", body: $body" : "");
  const textVariables: Record<string, unknown> = {
    id: target.id,
    ...(title !== undefined ? { title: (title as string).trim() } : {}),
    ...(body !== undefined ? { body } : {}),
  };

  if (target.type === "PullRequest") {
    if (stateReason || hasDuplicateOf) {
      throw new Error(
        `${describe(target)} is a pull request: it can be closed or reopened, but 'stateReason' and 'duplicateOf' apply to issues only`
      );
    }
    const result = await gql<any>(
      `
      mutation($id: ID!${textDeclarations}${state ? ", $state: PullRequestUpdateState" : ""}) {
        updatePullRequest(input: { pullRequestId: $id${textInputs}${state ? ", state: $state" : ""} }) {
          pullRequest { number url title state }
        }
      }
    `,
      { ...textVariables, ...(state ? { state } : {}) }
    );
    if (state) changed.push("state");
    return { type: "PullRequest" as const, ...result.updatePullRequest.pullRequest, changed };
  }

  // Everything is resolved before the first write.
  const duplicate = hasDuplicateOf
    ? await resolveIssueOnly(
        gql,
        parseRelatedIssueRef(args.duplicateOf, ref, "duplicateOf"),
        "duplicates"
      )
    : undefined;
  const reason: StateReason | undefined = stateReason ?? (duplicate ? "DUPLICATE" : undefined);

  let issue: any;
  if (hasText) {
    const result = await gql<any>(
      `
      mutation($id: ID!${textDeclarations}) {
        updateIssue(input: { id: $id${textInputs} }) {
          issue { ${ISSUE_STATE_SELECTION} }
        }
      }
    `,
      textVariables
    );
    issue = result.updateIssue.issue;
  }

  if (state) {
    try {
      if (state === "CLOSED") {
        const result = await gql<any>(
          `
          mutation($issueId: ID!${reason ? ", $stateReason: IssueClosedStateReason" : ""}${duplicate ? ", $duplicateIssueId: ID" : ""}) {
            closeIssue(input: { issueId: $issueId${reason ? ", stateReason: $stateReason" : ""}${duplicate ? ", duplicateIssueId: $duplicateIssueId" : ""} }) {
              issue { ${ISSUE_STATE_SELECTION} }
            }
          }
        `,
          {
            issueId: target.id,
            ...(reason ? { stateReason: reason } : {}),
            ...(duplicate ? { duplicateIssueId: duplicate.id } : {}),
          }
        );
        issue = result.closeIssue.issue;
      } else {
        const result = await gql<any>(
          `
          mutation($issueId: ID!) {
            reopenIssue(input: { issueId: $issueId }) {
              issue { ${ISSUE_STATE_SELECTION} }
            }
          }
        `,
          { issueId: target.id }
        );
        issue = result.reopenIssue.issue;
      }
    } catch (error) {
      if (!hasText) throw error;
      throw new Error(
        `${describe(target)}: ${changed.join(" and ")} updated, but ${state === "CLOSED" ? "closing" : "reopening"} it failed: ${errorMessage(error)}`
      );
    }
    changed.push("state");
  }

  return { type: "Issue" as const, ...issue, changed };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const LABELS_PROPERTY = {
  type: "array",
  items: { type: "string" },
  description: "Label names (case-insensitive)",
} as const;

const CREATE_MISSING_PROPERTY = {
  type: "boolean",
  description:
    "Create labels that do not exist in the repository (grey, no description) instead of failing. Default false.",
} as const;

const ASSIGNEES_PROPERTY = {
  type: "array",
  items: { type: "string" },
  description: "User logins",
} as const;

const BLOCKED_BY_PROPERTY = {
  type: "string",
  description:
    "The blocking issue: a number in the same repository, owner/repo#123 or an issue URL",
} as const;

export const issueMetaTools: ToolModule = [
  {
    definition: {
      name: "set_issue_type",
      description:
        "Set or clear the issue type (e.g. Task, Bug, Feature) of an existing issue, by type name. An unknown name fails with the types the repository offers. Pull requests have no issue type.",
      inputSchema: {
        type: "object",
        properties: {
          ...ISSUE_REF_PROPERTIES,
          type: {
            type: ["string", "null"],
            description:
              "Issue type name, case-insensitive (e.g. \"Bug\"), or null (or an empty string) to clear the type",
          },
        },
        required: ["type"],
      },
    },
    handler: async (args, ctx) => jsonResult(await setIssueType(ctx.graphql, args)),
  },
  {
    definition: {
      name: "add_labels",
      description:
        "Add labels to an issue or pull request by label name. Existing labels are kept. An unknown name fails with the closest labels unless createMissing is true.",
      inputSchema: {
        type: "object",
        properties: {
          ...ISSUE_REF_PROPERTIES,
          labels: LABELS_PROPERTY,
          createMissing: CREATE_MISSING_PROPERTY,
        },
        required: ["labels"],
      },
    },
    handler: async (args, ctx) => jsonResult(await changeLabels(ctx.graphql, args, "add")),
  },
  {
    definition: {
      name: "remove_labels",
      description:
        "Remove labels from an issue or pull request by label name. Other labels are kept.",
      inputSchema: {
        type: "object",
        properties: {
          ...ISSUE_REF_PROPERTIES,
          labels: LABELS_PROPERTY,
        },
        required: ["labels"],
      },
    },
    handler: async (args, ctx) => jsonResult(await changeLabels(ctx.graphql, args, "remove")),
  },
  {
    definition: {
      name: "set_labels",
      description:
        "Replace all labels of an issue or pull request with the given label names. An empty array removes every label.",
      inputSchema: {
        type: "object",
        properties: {
          ...ISSUE_REF_PROPERTIES,
          labels: LABELS_PROPERTY,
          createMissing: CREATE_MISSING_PROPERTY,
        },
        required: ["labels"],
      },
    },
    handler: async (args, ctx) => jsonResult(await changeLabels(ctx.graphql, args, "set")),
  },
  {
    definition: {
      name: "add_assignees",
      description: "Assign users to an issue or pull request by login. Existing assignees are kept.",
      inputSchema: {
        type: "object",
        properties: {
          ...ISSUE_REF_PROPERTIES,
          assignees: ASSIGNEES_PROPERTY,
        },
        required: ["assignees"],
      },
    },
    handler: async (args, ctx) => jsonResult(await changeAssignees(ctx.graphql, args, "add")),
  },
  {
    definition: {
      name: "remove_assignees",
      description: "Unassign users from an issue or pull request by login.",
      inputSchema: {
        type: "object",
        properties: {
          ...ISSUE_REF_PROPERTIES,
          assignees: ASSIGNEES_PROPERTY,
        },
        required: ["assignees"],
      },
    },
    handler: async (args, ctx) => jsonResult(await changeAssignees(ctx.graphql, args, "remove")),
  },
  {
    definition: {
      name: "update_issue",
      description:
        "Change the title, body or state of an issue or pull request. Close an issue with a reason (completed, not_planned, duplicate) or reopen it. Only the fields passed are changed.",
      inputSchema: {
        type: "object",
        properties: {
          ...ISSUE_REF_PROPERTIES,
          title: { type: "string", description: "New title" },
          body: { type: "string", description: "New body (markdown); an empty string clears it" },
          state: {
            type: "string",
            enum: ["open", "closed"],
            description: "\"closed\" to close, \"open\" to reopen",
          },
          stateReason: {
            type: "string",
            enum: ["completed", "not_planned", "duplicate"],
            description:
              "Why an issue is closed (issues only; implies state \"closed\"). GitHub uses completed when omitted.",
          },
          duplicateOf: {
            type: "string",
            description:
              "Issue this one duplicates (number in the same repository, owner/repo#123 or URL); closes as duplicate. Issues only.",
          },
        },
        required: [],
      },
    },
    handler: async (args, ctx) => jsonResult(await updateIssue(ctx.graphql, args)),
  },
  {
    definition: {
      name: "add_blocked_by",
      description:
        "Mark an issue as blocked by another issue (issue dependency). Returns everything the issue is blocked by.",
      inputSchema: {
        type: "object",
        properties: {
          ...ISSUE_REF_PROPERTIES,
          blockedBy: BLOCKED_BY_PROPERTY,
        },
        required: ["blockedBy"],
      },
    },
    handler: async (args, ctx) => jsonResult(await changeBlockedBy(ctx.graphql, args, "add")),
  },
  {
    definition: {
      name: "remove_blocked_by",
      description: "Remove a blocked-by dependency between two issues.",
      inputSchema: {
        type: "object",
        properties: {
          ...ISSUE_REF_PROPERTIES,
          blockedBy: BLOCKED_BY_PROPERTY,
        },
        required: ["blockedBy"],
      },
    },
    handler: async (args, ctx) => jsonResult(await changeBlockedBy(ctx.graphql, args, "remove")),
  },
];
