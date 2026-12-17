import { jsonResult } from "../lib/result.js";
import type { ToolModule } from "./registry.js";

interface AddSubIssueInput {
  issueId: string;
  subIssueId?: string;
  subIssueUrl?: string;
  replaceParent?: boolean;
}

interface RemoveSubIssueInput {
  issueId: string;
  subIssueId: string;
}

interface ReprioritizeSubIssueInput {
  issueId: string;
  subIssueId: string;
  afterId?: string;
  beforeId?: string;
}

export const subissueTools: ToolModule = [
  {
    definition: {
      name: "add_subissue",
      description: "Add a sub-issue to a given issue.",
      inputSchema: {
        type: "object",
        properties: {
          issueId: {
            type: "string",
            description: "The node ID of the parent issue.",
          },
          subIssueId: {
            type: "string",
            description: "The node ID of the sub-issue.",
          },
          subIssueUrl: {
            type: "string",
            description: "The URL of the sub-issue.",
          },
          replaceParent: {
            type: "boolean",
            description: "Option to replace parent issue if one already exists.",
          },
        },
        required: ["issueId"],
      },
    },
    handler: async (args, ctx) => {
      const input = args as unknown as AddSubIssueInput;
      const result = await ctx.graphql<any>(
        `
          mutation($issueId: ID!, $subIssueId: ID, $subIssueUrl: String, $replaceParent: Boolean) {
            addSubIssue(input: {
              issueId: $issueId
              subIssueId: $subIssueId
              subIssueUrl: $subIssueUrl
              replaceParent: $replaceParent
            }) {
              issue {
                id
                number
                title
              }
              subIssue {
                id
                number
                title
              }
            }
          }
        `,
        {
          issueId: input.issueId,
          subIssueId: input.subIssueId || null,
          subIssueUrl: input.subIssueUrl || null,
          replaceParent: input.replaceParent || false,
        }
      );

      return jsonResult(result.addSubIssue);
    },
  },
  {
    definition: {
      name: "remove_subissue",
      description: "Remove a sub-issue from a given issue.",
      inputSchema: {
        type: "object",
        properties: {
          issueId: {
            type: "string",
            description: "The node ID of the parent issue.",
          },
          subIssueId: {
            type: "string",
            description: "The node ID of the sub-issue to remove.",
          },
        },
        required: ["issueId", "subIssueId"],
      },
    },
    handler: async (args, ctx) => {
      const input = args as unknown as RemoveSubIssueInput;
      const result = await ctx.graphql<any>(
        `
          mutation($issueId: ID!, $subIssueId: ID!) {
            removeSubIssue(input: {
              issueId: $issueId
              subIssueId: $subIssueId
            }) {
              issue {
                id
                number
                title
              }
              subIssue {
                id
                number
                title
              }
            }
          }
        `,
        {
          issueId: input.issueId,
          subIssueId: input.subIssueId,
        }
      );

      return jsonResult(result.removeSubIssue);
    },
  },
  {
    definition: {
      name: "reprioritize_subissue",
      description: "Reprioritize a sub-issue within a given issue.",
      inputSchema: {
        type: "object",
        properties: {
          issueId: {
            type: "string",
            description: "The node ID of the parent issue.",
          },
          subIssueId: {
            type: "string",
            description: "The node ID of the sub-issue to reprioritize.",
          },
          afterId: {
            type: "string",
            description:
              "The ID of the sub-issue to be prioritized after (either afterId OR beforeId should be specified).",
          },
          beforeId: {
            type: "string",
            description:
              "The ID of the sub-issue to be prioritized before (either afterId OR beforeId should be specified).",
          },
        },
        required: ["issueId", "subIssueId"],
      },
    },
    handler: async (args, ctx) => {
      const input = args as unknown as ReprioritizeSubIssueInput;
      const result = await ctx.graphql<any>(
        `
          mutation($issueId: ID!, $subIssueId: ID!, $afterId: ID, $beforeId: ID) {
            reprioritizeSubIssue(input: {
              issueId: $issueId
              subIssueId: $subIssueId
              afterId: $afterId
              beforeId: $beforeId
            }) {
              issue {
                id
                number
                title
              }
            }
          }
        `,
        {
          issueId: input.issueId,
          subIssueId: input.subIssueId,
          afterId: input.afterId || null,
          beforeId: input.beforeId || null,
        }
      );

      return jsonResult(result.reprioritizeSubIssue);
    },
  },
];
