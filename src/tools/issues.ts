import { jsonResult } from "../lib/result.js";
import { getRepositoryId, getUserId } from "../lib/resolve.js";
import { getMilestoneId } from "./milestones.js";
import type { ToolModule } from "./registry.js";

interface IssueInput {
  owner: string;
  repo: string;
  title: string;
  body: string;
  milestoneNumber?: number;
  labelIds?: string[];
  assignees?: string[];
}

export const issueTools: ToolModule = [
  {
    definition: {
      name: "create_issue",
      description:
        "Create an issue with optional milestone and labels. Returns the issue number and URL.",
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
            description: "Issue title",
          },
          body: {
            type: "string",
            description: "Issue body (markdown)",
          },
          milestoneNumber: {
            type: "number",
            description: "Milestone number to assign (optional)",
          },
          labelIds: {
            type: "array",
            items: { type: "string" },
            description: "Array of label IDs to assign (optional)",
          },
          assignees: {
            type: "array",
            items: { type: "string" },
            description: "Array of usernames to assign (optional)",
          },
        },
        required: ["owner", "repo", "title", "body"],
      },
    },
    handler: async (args, ctx) => {
      const input = args as unknown as IssueInput;
      const repoId = await getRepositoryId(ctx.graphql, input.owner, input.repo);

      // Get milestone ID if milestone number provided
      let milestoneId = null;
      if (input.milestoneNumber) {
        milestoneId = await getMilestoneId(
          ctx.graphql,
          input.owner,
          input.repo,
          input.milestoneNumber
        );
      }

      const result = await ctx.graphql<any>(
        `
          mutation($repoId: ID!, $title: String!, $body: String!, $milestoneId: ID, $labelIds: [ID!], $assigneeIds: [ID!]) {
            createIssue(input: {
              repositoryId: $repoId
              title: $title
              body: $body
              milestoneId: $milestoneId
              labelIds: $labelIds
              assigneeIds: $assigneeIds
            }) {
              issue {
                id
                number
                title
                url
              }
            }
          }
        `,
        {
          repoId,
          title: input.title,
          body: input.body,
          milestoneId,
          labelIds: input.labelIds || [],
          assigneeIds: input.assignees
            ? await Promise.all(
                input.assignees.map((username) => getUserId(ctx.graphql, username))
              )
            : [],
        }
      );

      return jsonResult(result.createIssue.issue);
    },
  },
];
