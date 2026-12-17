import type { GraphQLFn } from "../lib/graphql.js";
import { jsonResult } from "../lib/result.js";
import type { ToolModule } from "./registry.js";

export type { GraphQLFn };

export interface SetIssueMilestoneInput {
  owner: string;
  repo: string;
  /** Issue or pull request number. */
  issueNumber: number;
  /** Milestone number to assign, or `null` to clear the milestone. */
  milestoneNumber: number | null;
}

export interface SetIssueMilestoneResult {
  type: "Issue" | "PullRequest";
  number: number;
  url: string;
  milestone: { number: number; title: string } | null;
}

/** Resolve a milestone number to its node ID. */
export async function getMilestoneId(
  gql: GraphQLFn,
  owner: string,
  repo: string,
  number: number
): Promise<string> {
  const result = await gql<any>(
    `
    query($owner: String!, $repo: String!, $number: Int!) {
      repository(owner: $owner, name: $repo) {
        milestone(number: $number) {
          id
          title
        }
      }
    }
  `,
    { owner, repo, number }
  );

  const milestone = result.repository?.milestone;
  if (!milestone) {
    throw new Error(`Milestone #${number} not found in ${owner}/${repo}`);
  }
  return milestone.id;
}

/**
 * Set (or clear) the milestone on an issue or pull request that already exists.
 *
 * `create_issue` can attach a milestone at creation time, but there was no way to change one
 * afterwards — the gap in #23, which forced a fall back to `gh issue edit --milestone`. Board
 * fields (`update_item_status`, `assign_issue_to_iteration`) have always been mutable; this
 * brings milestones in line.
 *
 * Pull requests carry milestones too, so the number is resolved through the
 * `issueOrPullRequest` union and dispatched to the matching mutation.
 */
export async function setIssueMilestone(
  gql: GraphQLFn,
  input: SetIssueMilestoneInput
): Promise<SetIssueMilestoneResult> {
  if (input.milestoneNumber === undefined) {
    throw new Error(
      "Missing required parameter: 'milestoneNumber'. Pass a milestone number to assign, or null to clear the milestone."
    );
  }

  const lookup = await gql<any>(
    `
    query($owner: String!, $repo: String!, $number: Int!) {
      repository(owner: $owner, name: $repo) {
        issueOrPullRequest(number: $number) {
          __typename
          ... on Issue {
            id
            number
            milestone { number title }
          }
          ... on PullRequest {
            id
            number
            milestone { number title }
          }
        }
      }
    }
  `,
    { owner: input.owner, repo: input.repo, number: input.issueNumber }
  );

  const content = lookup.repository?.issueOrPullRequest;
  if (!content) {
    throw new Error(
      `No issue or pull request #${input.issueNumber} in ${input.owner}/${input.repo}`
    );
  }

  const milestoneId =
    input.milestoneNumber === null
      ? null
      : await getMilestoneId(gql, input.owner, input.repo, input.milestoneNumber);

  const isPullRequest = content.__typename === "PullRequest";

  // `updateIssue`/`updatePullRequest` treat an explicit null milestoneId as "clear it".
  const result = await gql<any>(
    isPullRequest
      ? `
      mutation($id: ID!, $milestoneId: ID) {
        updatePullRequest(input: { pullRequestId: $id, milestoneId: $milestoneId }) {
          pullRequest {
            number
            url
            milestone { number title }
          }
        }
      }
    `
      : `
      mutation($id: ID!, $milestoneId: ID) {
        updateIssue(input: { id: $id, milestoneId: $milestoneId }) {
          issue {
            number
            url
            milestone { number title }
          }
        }
      }
    `,
    { id: content.id, milestoneId }
  );

  const updated = isPullRequest
    ? result.updatePullRequest.pullRequest
    : result.updateIssue.issue;

  return {
    type: isPullRequest ? "PullRequest" : "Issue",
    number: updated.number,
    url: updated.url,
    milestone: updated.milestone ?? null,
  };
}

interface MilestoneInput {
  owner: string;
  repo: string;
  title: string;
  description?: string;
  dueOn?: string;
}

export const milestoneTools: ToolModule = [
  {
    definition: {
      name: "create_milestone",
      description:
        "Create a milestone in a repository. Returns the milestone number and ID.",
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
          title: {
            type: "string",
            description: "Milestone title",
          },
          description: {
            type: "string",
            description: "Milestone description (optional)",
          },
          dueOn: {
            type: "string",
            description: "Due date in ISO 8601 format (optional)",
          },
        },
        required: ["owner", "repo", "title"],
      },
    },
    handler: async (args, ctx) => {
      const input = args as unknown as MilestoneInput;

      // GitHub GraphQL API does not have a createMilestone mutation.
      // Use the REST API instead: POST /repos/{owner}/{repo}/milestones
      const body: Record<string, unknown> = {
        title: input.title,
      };
      if (input.description) {
        body.description = input.description;
      }
      if (input.dueOn) {
        body.due_on = input.dueOn;
      }

      const milestone = await ctx.rest<Record<string, unknown>>(
        "POST",
        `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/milestones`,
        body
      );

      return jsonResult({
        number: milestone.number,
        title: milestone.title,
        id: milestone.node_id,
      });
    },
  },
  {
    definition: {
      name: "set_issue_milestone",
      description:
        "Set or change the milestone on an existing issue or pull request. Pass milestoneNumber: null to clear it.",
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
          issueNumber: {
            type: "number",
            description: "Issue or pull request number",
          },
          milestoneNumber: {
            type: ["number", "null"],
            description:
              "Milestone number to assign, or null to remove the current milestone",
          },
        },
        required: ["owner", "repo", "issueNumber", "milestoneNumber"],
      },
    },
    handler: async (args, ctx) => {
      const input = args as unknown as SetIssueMilestoneInput;
      const result = await setIssueMilestone(ctx.graphql, input);
      return jsonResult(result);
    },
  },
];
