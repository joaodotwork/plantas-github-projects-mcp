import type { GraphQLFn } from "./graphql.js";
import { paginateQuery } from "./paginate.js";

/**
 * Shared lookups that turn what a person types (logins, numbers, URLs) into
 * the node IDs the GraphQL API wants.
 *
 * The `get*` functions were moved here verbatim from src/index.ts and
 * src/tools/iterations.ts and are what the original tools call; their queries
 * and error behaviour are unchanged. The `resolve*` / `parse*` functions are
 * newer and report a missing owner, project, issue or item with a clear error.
 */

// ---------------------------------------------------------------------------
// Owners, repositories, users
// ---------------------------------------------------------------------------

/** Node ID of a user or organization. Does not check that the login exists. */
export async function getOwnerId(gql: GraphQLFn, owner: string): Promise<string> {
  const result = await gql<any>(
    `
    query($login: String!) {
      repositoryOwner(login: $login) {
        id
      }
    }
  `,
    { login: owner }
  );
  return result.repositoryOwner.id;
}

/** Node ID of a repository. */
export async function getRepositoryId(
  gql: GraphQLFn,
  owner: string,
  repo: string
): Promise<string> {
  const result = await gql<any>(
    `
    query($owner: String!, $repo: String!) {
      repository(owner: $owner, name: $repo) {
        id
      }
    }
  `,
    { owner, repo }
  );
  return result.repository.id;
}

/** Node ID of a user (not an organization). */
export async function getUserId(gql: GraphQLFn, username: string): Promise<string> {
  const result = await gql<any>(
    `
    query($login: String!) {
      user(login: $login) {
        id
      }
    }
  `,
    { login: username }
  );
  return result.user.id;
}

export type OwnerType = "User" | "Organization";

export interface ResolvedOwner {
  id: string;
  login: string;
  type: OwnerType;
}

/**
 * Resolve a login to a user or organization. Use `type` to pick between
 * `user(login:)` and `organization(login:)` when a query cannot go through
 * `repositoryOwner`.
 */
export async function resolveOwner(gql: GraphQLFn, login: string): Promise<ResolvedOwner> {
  const result = await gql<any>(
    `
    query($login: String!) {
      repositoryOwner(login: $login) {
        __typename
        id
        login
      }
    }
  `,
    { login }
  );
  const owner = result.repositoryOwner;
  if (!owner) {
    throw new Error(`No user or organization with the login "${login}"`);
  }
  if (owner.__typename !== "User" && owner.__typename !== "Organization") {
    throw new Error(`"${login}" is a ${owner.__typename}, not a user or organization`);
  }
  return { id: owner.id, login: owner.login, type: owner.__typename };
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

/**
 * Node ID of a ProjectV2 from its owner (user or organization) and number.
 * A missing owner or project surfaces as the API's error or a TypeError; use
 * `resolveProjectId` for a clear message.
 */
export async function getProjectId(
  graphqlFn: GraphQLFn,
  owner: string,
  number: number
): Promise<string> {
  const result = await graphqlFn<any>(
    `
    query($owner: String!, $number: Int!) {
      repositoryOwner(login: $owner) {
        ... on User {
          projectV2(number: $number) {
            id
          }
        }
        ... on Organization {
          projectV2(number: $number) {
            id
          }
        }
      }
    }
  `,
    { owner, number }
  );
  return result.repositoryOwner.projectV2.id;
}

/** Like `getProjectId`, but a missing owner or project is reported clearly. */
export async function resolveProjectId(
  gql: GraphQLFn,
  owner: string,
  number: number
): Promise<string> {
  let id: string | undefined;
  try {
    id = await getProjectId(gql, owner, number);
  } catch (error: any) {
    // The API answers NOT_FOUND for a missing project; a missing owner comes
    // back as a null repositoryOwner, which getProjectId trips over.
    const notFound =
      error instanceof TypeError ||
      error?.errors?.some?.((e: any) => e?.type === "NOT_FOUND");
    if (!notFound) throw error;
  }
  if (!id) {
    throw new Error(
      `Project #${number} not found for owner "${owner}" (or the credential cannot see it)`
    );
  }
  return id;
}

// ---------------------------------------------------------------------------
// Issues and pull requests
// ---------------------------------------------------------------------------

export interface IssueRef {
  owner: string;
  repo: string;
  number: number;
}

const SHORTHAND_REF = /^([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+)#(\d+)$/;
const URL_PATH_REF = /^\/([^/]+)\/([^/]+)\/(?:issues|pull)\/(\d+)(?:\/.*)?$/;

/**
 * Parse `owner/repo#123` or an issue / pull request URL
 * (`https://github.com/owner/repo/issues/123`, `.../pull/123`, any host, so
 * GitHub Enterprise URLs work; trailing path, query and fragment are ignored).
 */
export function parseIssueRef(ref: string): IssueRef {
  const text = ref.trim();

  const shorthand = SHORTHAND_REF.exec(text);
  if (shorthand) {
    return { owner: shorthand[1], repo: shorthand[2], number: Number(shorthand[3]) };
  }

  if (/^https?:\/\//i.test(text)) {
    let url: URL | undefined;
    try {
      url = new URL(text);
    } catch {
      url = undefined;
    }
    const match = url ? URL_PATH_REF.exec(url.pathname) : null;
    if (match) {
      return {
        owner: decodeURIComponent(match[1]),
        repo: decodeURIComponent(match[2]),
        number: Number(match[3]),
      };
    }
  }

  throw new Error(
    `Cannot parse "${ref}" as an issue or pull request. Use owner/repo#123 or a URL like https://github.com/owner/repo/issues/123`
  );
}

export interface ResolvedIssueOrPullRequest extends IssueRef {
  id: string;
  type: "Issue" | "PullRequest";
  title: string;
  url: string;
}

/**
 * The API fails a query with a NOT_FOUND error (rather than returning null) for
 * a missing repository, issue or pull request. Turn that into a clear message.
 */
function withNotFound(gql: GraphQLFn, message: string): GraphQLFn {
  return (async (query: any, variables: any) => {
    try {
      return await (gql as any)(query, variables);
    } catch (error: any) {
      if (error?.errors?.some?.((e: any) => e?.type === "NOT_FOUND")) {
        throw new Error(message);
      }
      throw error;
    }
  }) as unknown as GraphQLFn;
}

/** Resolve an issue or pull request (reference string or parsed ref) to its node ID. */
export async function resolveIssueOrPullRequest(
  gql: GraphQLFn,
  ref: string | IssueRef
): Promise<ResolvedIssueOrPullRequest> {
  const { owner, repo, number } = typeof ref === "string" ? parseIssueRef(ref) : ref;
  gql = withNotFound(gql, `No issue or pull request #${number} in ${owner}/${repo} (or the credential cannot see it)`);
  const result = await gql<any>(
    `
    query($owner: String!, $repo: String!, $number: Int!) {
      repository(owner: $owner, name: $repo) {
        issueOrPullRequest(number: $number) {
          __typename
          ... on Issue { id number title url }
          ... on PullRequest { id number title url }
        }
      }
    }
  `,
    { owner, repo, number }
  );

  const content = result.repository?.issueOrPullRequest;
  if (!content) {
    throw new Error(`No issue or pull request #${number} in ${owner}/${repo}`);
  }
  return {
    owner,
    repo,
    number: content.number,
    id: content.id,
    type: content.__typename,
    title: content.title,
    url: content.url,
  };
}

// ---------------------------------------------------------------------------
// Project items
// ---------------------------------------------------------------------------

/**
 * Resolve a project item ID from an issue *or* pull request number.
 *
 * ProjectsV2 boards hold both, so this queries the `issueOrPullRequest` union. The previous
 * `repository.issue(number:)` form failed outright on PR items with "Could not resolve to an
 * Issue with the number of N" (#20, #25).
 */
export async function getProjectItemId(
  graphqlFn: GraphQLFn,
  owner: string,
  repo: string,
  issueNumber: number,
  projectNumber: number
): Promise<string> {
  const result = await graphqlFn<any>(
    `
    query($owner: String!, $repo: String!, $issueNumber: Int!) {
      repository(owner: $owner, name: $repo) {
        issueOrPullRequest(number: $issueNumber) {
          __typename
          ... on Issue {
            projectItems(first: 20) {
              nodes { id project { number } }
            }
          }
          ... on PullRequest {
            projectItems(first: 20) {
              nodes { id project { number } }
            }
          }
        }
      }
    }
  `,
    { owner, repo, issueNumber }
  );

  const content = result.repository?.issueOrPullRequest;
  if (!content) {
    throw new Error(
      `No issue or pull request #${issueNumber} in ${owner}/${repo}`
    );
  }

  const item = content.projectItems.nodes.find(
    (node: any) => node.project.number === projectNumber
  );

  if (!item) {
    const kind = content.__typename === "PullRequest" ? "Pull request" : "Issue";
    throw new Error(
      `${kind} #${issueNumber} not found in project #${projectNumber}`
    );
  }

  return item.id;
}

/**
 * Which project to look in: by node ID (exact), or by number. A number alone
 * matches a project with that number under any owner, as `getProjectItemId`
 * does; add `owner` (login) to tell apart a user project and an organization
 * project that share a number.
 */
export type ProjectRef =
  | { projectId: string }
  | { projectNumber: number; owner?: string };

export interface ResolvedProjectItem {
  itemId: string;
  projectId: string;
  projectNumber: number;
  /** Node ID of the issue or pull request. */
  contentId: string;
  contentType: "Issue" | "PullRequest";
}

/**
 * Find the project item for an issue or pull request on a given project.
 * Pages through every project the content is on (the original
 * `getProjectItemId` only looks at the first 20). Throws when the issue or
 * pull request does not exist or is not on that project.
 */
export async function resolveProjectItem(
  gql: GraphQLFn,
  project: ProjectRef,
  ref: string | IssueRef
): Promise<ResolvedProjectItem> {
  const { owner, repo, number } = typeof ref === "string" ? parseIssueRef(ref) : ref;
  gql = withNotFound(gql, `No issue or pull request #${number} in ${owner}/${repo} (or the credential cannot see it)`);

  let content: { id: string; type: "Issue" | "PullRequest" } | undefined;
  const { nodes } = await paginateQuery<any>(
    gql,
    `
    query($owner: String!, $repo: String!, $number: Int!, $first: Int!, $after: String) {
      repository(owner: $owner, name: $repo) {
        issueOrPullRequest(number: $number) {
          __typename
          ... on Issue {
            id
            projectItems(first: $first, after: $after) {
              nodes { id project { id number owner { ... on User { login } ... on Organization { login } } } }
              pageInfo { hasNextPage endCursor }
            }
          }
          ... on PullRequest {
            id
            projectItems(first: $first, after: $after) {
              nodes { id project { id number owner { ... on User { login } ... on Organization { login } } } }
              pageInfo { hasNextPage endCursor }
            }
          }
        }
      }
    }
  `,
    { owner, repo, number },
    (data) => {
      const found = data.repository?.issueOrPullRequest;
      if (!found) {
        throw new Error(`No issue or pull request #${number} in ${owner}/${repo}`);
      }
      content = { id: found.id, type: found.__typename };
      return found.projectItems;
    }
  );

  const wanted = (node: any): boolean => {
    if ("projectId" in project) return node.project?.id === project.projectId;
    if (node.project?.number !== project.projectNumber) return false;
    return (
      project.owner === undefined ||
      node.project.owner?.login?.toLowerCase() === project.owner.toLowerCase()
    );
  };
  const item = nodes.find(wanted);

  if (!item || !content) {
    const kind = content?.type === "PullRequest" ? "Pull request" : "Issue";
    const where =
      "projectId" in project
        ? `project ${project.projectId}`
        : `project #${project.projectNumber}${project.owner ? ` of ${project.owner}` : ""}`;
    throw new Error(`${kind} ${owner}/${repo}#${number} is not on ${where}`);
  }

  return {
    itemId: item.id,
    projectId: item.project.id,
    projectNumber: item.project.number,
    contentId: content.id,
    contentType: content.type,
  };
}

/** Just the project item ID; see `resolveProjectItem`. */
export async function resolveProjectItemId(
  gql: GraphQLFn,
  project: ProjectRef,
  ref: string | IssueRef
): Promise<string> {
  return (await resolveProjectItem(gql, project, ref)).itemId;
}
