import type { GraphQLFn } from "../lib/graphql.js";
import { paginate } from "../lib/paginate.js";
import { jsonResult } from "../lib/result.js";
import type { ToolModule } from "./registry.js";

const REPOSITORY_QUERY = (withIssueTypes: boolean) => `
          query($owner: String!, $repo: String!) {
            repository(owner: $owner, name: $repo) {
              id
              name
              labels(first: 100) {
                nodes {
                  id
                  name
                }
                pageInfo { hasNextPage endCursor }
              }
              milestones(first: 100, orderBy: {field: CREATED_AT, direction: DESC}) {
                nodes {
                  id
                  number
                  title
                }
                pageInfo { hasNextPage endCursor }
              }${
                withIssueTypes
                  ? `
              issueTypes(first: 100) {
                nodes {
                  id
                  name
                  description
                  isEnabled
                }
              }`
                  : ""
              }
            }
          }
        `;

/** Cap on labels / milestones read beyond the first 100. */
const MAX_EXTRA_NODES = 5000;

/** Fetch the pages after the first one of `labels` or `milestones` and append them. */
async function appendRemainingPages(
  gql: GraphQLFn,
  owner: string,
  repo: string,
  connection: any,
  field: "labels" | "milestones"
): Promise<void> {
  const pageInfo = connection?.pageInfo;
  if (connection) delete connection.pageInfo;
  if (!pageInfo?.hasNextPage || !pageInfo.endCursor) return;

  const selection =
    field === "labels"
      ? `labels(first: $first, after: $after) { nodes { id name } pageInfo { hasNextPage endCursor } }`
      : `milestones(first: $first, after: $after, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { id number title } pageInfo { hasNextPage endCursor } }`;
  // The first page came with the main query: continue from its cursor.
  const start: string = pageInfo.endCursor;
  const query = `
    query($owner: String!, $repo: String!, $first: Int!, $after: String) {
      repository(owner: $owner, name: $repo) {
        ${selection}
      }
    }
  `;
  const { nodes, truncated } = await paginate<any>(
    async (after, first) =>
      (await gql<any>(query, { owner, repo, first, after: after ?? start })).repository?.[field],
    { maxItems: MAX_EXTRA_NODES }
  );
  connection.nodes = [...(connection.nodes ?? []), ...nodes];
  if (truncated) connection.truncated = true;
}

export const repositoryTools: ToolModule = [
  {
    definition: {
      name: "get_repository_info",
      description:
        "Get repository ID, label IDs, milestone info and available issue types. Useful for gathering IDs needed for other operations.",
      inputSchema: {
        type: "object",
        properties: {
          owner: {
            type: "string",
            description: "Repository owner",
          },
          repo: {
            type: "string",
            description: "Repository name",
          },
        },
        required: ["owner", "repo"],
      },
    },
    handler: async (args, ctx) => {
      const { owner, repo } = args as { owner: string; repo: string };

      let repository: any;
      let issueTypesError: string | undefined;
      try {
        const result = await ctx.graphql<any>(REPOSITORY_QUERY(true), { owner, repo });
        repository = result.repository;
      } catch (error: any) {
        // Issue types need their own permission. When they are the only thing
        // that failed, answer with everything else, as before they were added.
        const errors: any[] = Array.isArray(error?.errors) ? error.errors : [];
        const onlyIssueTypes =
          errors.length > 0 && errors.every((e) => e?.path?.includes?.("issueTypes"));
        if (!onlyIssueTypes) throw error;
        issueTypesError = error instanceof Error ? error.message : String(error);
        repository =
          error.data?.repository ??
          (await ctx.graphql<any>(REPOSITORY_QUERY(false), { owner, repo })).repository;
        if (repository) repository.issueTypes = null;
      }

      if (repository) {
        await appendRemainingPages(ctx.graphql, owner, repo, repository.labels, "labels");
        await appendRemainingPages(ctx.graphql, owner, repo, repository.milestones, "milestones");
        if (issueTypesError) repository.issueTypesError = issueTypesError;
      }

      return jsonResult(repository);
    },
  },
];
