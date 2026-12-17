import { jsonResult } from "../lib/result.js";
import type { ToolModule } from "./registry.js";

export const repositoryTools: ToolModule = [
  {
    definition: {
      name: "get_repository_info",
      description:
        "Get repository ID, label IDs, and milestone info. Useful for gathering IDs needed for other operations.",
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

      const result = await ctx.graphql<any>(
        `
          query($owner: String!, $repo: String!) {
            repository(owner: $owner, name: $repo) {
              id
              name
              labels(first: 100) {
                nodes {
                  id
                  name
                }
              }
              milestones(first: 100, orderBy: {field: CREATED_AT, direction: DESC}) {
                nodes {
                  id
                  number
                  title
                }
              }
            }
          }
        `,
        { owner, repo }
      );

      return jsonResult(result.repository);
    },
  },
];
