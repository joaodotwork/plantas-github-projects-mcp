import { jsonResult } from "../lib/result.js";
import { getOwnerId } from "../lib/resolve.js";
import type { ToolModule } from "./registry.js";

interface ProjectInput {
  owner: string;
  title: string;
  description?: string;
}

interface UpdateProjectSettingsInput {
  projectId: string;
  title?: string;
  shortDescription?: string;
  readme?: string;
  public?: boolean;
}

interface ProjectStatusUpdateInput {
  projectId: string;
  status: "INACTIVE" | "ON_TRACK" | "AT_RISK" | "OFF_TRACK" | "COMPLETE";
  body?: string;
  startDate?: string;
  targetDate?: string;
}

export const projectTools: ToolModule = [
  {
    definition: {
      name: "create_project",
      description:
        "Create a new GitHub Project (ProjectsV2). Returns the project ID and number.",
      inputSchema: {
        type: "object",
        properties: {
          owner: {
            type: "string",
            description: "GitHub username or organization name",
          },
          title: {
            type: "string",
            description: "Project title",
          },
          description: {
            type: "string",
            description: "Project description (optional)",
          },
        },
        required: ["owner", "title"],
      },
    },
    handler: async (args, ctx) => {
      const input = args as unknown as ProjectInput;
      const result = await ctx.graphql<any>(
        `
          mutation($ownerId: ID!, $title: String!) {
            createProjectV2(input: {
              ownerId: $ownerId
              title: $title
            }) {
              projectV2 {
                id
                number
                title
                url
              }
            }
          }
        `,
        {
          ownerId: await getOwnerId(ctx.graphql, input.owner),
          title: input.title,
        }
      );

      const project = result.createProjectV2.projectV2;

      // CreateProjectV2Input has no description field (checked against the
      // live schema), so the description is set with a second mutation.
      const description =
        typeof input.description === "string" ? input.description.trim() : "";
      if (!description) return jsonResult(project);

      try {
        const updated = await ctx.graphql<any>(
          `
            mutation($input: UpdateProjectV2Input!) {
              updateProjectV2(input: $input) {
                projectV2 { shortDescription }
              }
            }
          `,
          { input: { projectId: project.id, shortDescription: description } }
        );
        return jsonResult({
          ...project,
          shortDescription: updated.updateProjectV2.projectV2.shortDescription,
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return jsonResult({
          ...project,
          shortDescription: null,
          warning: `The project was created, but its description could not be set: ${reason}. Set it with update_project_settings.`,
        });
      }
    },
  },
  {
    definition: {
      name: "add_issue_to_project",
      description:
        "Add an issue to a ProjectsV2 board. Returns the project item ID.",
      inputSchema: {
        type: "object",
        properties: {
          projectId: {
            type: "string",
            description: "Project node ID (e.g., PVT_kwHOAwJiCM4BNC20)",
          },
          issueId: {
            type: "string",
            description: "Issue node ID",
          },
        },
        required: ["projectId", "issueId"],
      },
    },
    handler: async (args, ctx) => {
      const { projectId, issueId } = args as {
        projectId: string;
        issueId: string;
      };

      const result = await ctx.graphql<any>(
        `
          mutation($projectId: ID!, $contentId: ID!) {
            addProjectV2ItemById(input: {
              projectId: $projectId
              contentId: $contentId
            }) {
              item {
                id
              }
            }
          }
        `,
        { projectId, contentId: issueId }
      );

      return jsonResult(result.addProjectV2ItemById.item);
    },
  },
  {
    definition: {
      name: "get_project_info",
      description:
        "Get project ID, field IDs, and iteration IDs. Useful for configuring iterations.",
      inputSchema: {
        type: "object",
        properties: {
          owner: {
            type: "string",
            description: "Project owner (username or org)",
          },
          projectNumber: {
            type: "number",
            description: "Project number",
          },
        },
        required: ["owner", "projectNumber"],
      },
    },
    handler: async (args, ctx) => {
      const { owner, projectNumber } = args as {
        owner: string;
        projectNumber: number;
      };

      const result = await ctx.graphql<any>(
        `
          query($owner: String!, $number: Int!) {
            repositoryOwner(login: $owner) {
              ... on User {
                projectV2(number: $number) {
                  id
                  title
                  number
                  fields(first: 100) {
                    nodes {
                      ... on ProjectV2Field {
                        id
                        name
                        dataType
                      }
                      ... on ProjectV2IterationField {
                        id
                        name
                        dataType
                        configuration {
                          iterations {
                            id
                            title
                            startDate
                            duration
                          }
                        }
                      }
                      ... on ProjectV2SingleSelectField {
                        id
                        name
                        dataType
                        options {
                          id
                          name
                        }
                      }
                    }
                  }
                }
              }
              ... on Organization {
                projectV2(number: $number) {
                  id
                  title
                  number
                  fields(first: 100) {
                    nodes {
                      ... on ProjectV2Field {
                        id
                        name
                        dataType
                      }
                      ... on ProjectV2IterationField {
                        id
                        name
                        dataType
                        configuration {
                          iterations {
                            id
                            title
                            startDate
                            duration
                          }
                        }
                      }
                      ... on ProjectV2SingleSelectField {
                        id
                        name
                        dataType
                        options {
                          id
                          name
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        `,
        { owner, number: projectNumber }
      );

      return jsonResult(result.repositoryOwner.projectV2);
    },
  },
  {
    definition: {
      name: "update_project_settings",
      description:
        "Update project settings like title, description, readme, or visibility.",
      inputSchema: {
        type: "object",
        properties: {
          projectId: {
            type: "string",
            description: "Project node ID (e.g., PVT_kwHOAwJiCM4BNC20)",
          },
          title: {
            type: "string",
            description: "New project title (optional)",
          },
          shortDescription: {
            type: "string",
            description: "New short description (optional)",
          },
          readme: {
            type: "string",
            description: "New README content (optional)",
          },
          public: {
            type: "boolean",
            description: "Set project visibility (optional)",
          },
        },
        required: ["projectId"],
      },
    },
    handler: async (args, ctx) => {
      const input = args as unknown as UpdateProjectSettingsInput;

      // Build the mutation input dynamically based on provided fields
      const updateInput: any = { projectId: input.projectId };
      if (input.title !== undefined) updateInput.title = input.title;
      if (input.shortDescription !== undefined)
        updateInput.shortDescription = input.shortDescription;
      if (input.readme !== undefined) updateInput.readme = input.readme;
      if (input.public !== undefined) updateInput.public = input.public;

      const result = await ctx.graphql<any>(
        `
          mutation($input: UpdateProjectV2Input!) {
            updateProjectV2(input: $input) {
              projectV2 {
                id
                title
                shortDescription
                readme
                public
                url
              }
            }
          }
        `,
        { input: updateInput }
      );

      return jsonResult({
        success: true,
        message: "Project settings updated successfully",
        project: result.updateProjectV2.projectV2,
      });
    },
  },
  {
    definition: {
      name: "create_project_status_update",
      description: "Create a status update for a project board.",
      inputSchema: {
        type: "object",
        properties: {
          projectId: {
            type: "string",
            description: "Project node ID",
          },
          status: {
            type: "string",
            enum: ["INACTIVE", "ON_TRACK", "AT_RISK", "OFF_TRACK", "COMPLETE"],
            description: "The status level",
          },
          body: {
            type: "string",
            description: "Status update body (markdown)",
          },
          startDate: {
            type: "string",
            description: "Start date (YYYY-MM-DD)",
          },
          targetDate: {
            type: "string",
            description: "Target date (YYYY-MM-DD)",
          },
        },
        required: ["projectId", "status"],
      },
    },
    handler: async (args, ctx) => {
      const input = args as unknown as ProjectStatusUpdateInput;

      const result = await ctx.graphql<any>(
        `
          mutation($projectId: ID!, $status: ProjectV2StatusUpdateStatus!, $body: String, $startDate: Date, $targetDate: Date) {
            createProjectV2StatusUpdate(input: {
              projectId: $projectId
              status: $status
              body: $body
              startDate: $startDate
              targetDate: $targetDate
            }) {
              statusUpdate {
                id
                status
                body
                startDate
                targetDate
              }
            }
          }
        `,
        {
          projectId: input.projectId,
          status: input.status,
          body: input.body || "",
          startDate: input.startDate || null,
          targetDate: input.targetDate || null,
        }
      );

      return jsonResult(result.createProjectV2StatusUpdate.statusUpdate);
    },
  },
  {
    definition: {
      name: "get_project_status_updates",
      description: "Get recent status updates for a project.",
      inputSchema: {
        type: "object",
        properties: {
          projectId: {
            type: "string",
            description: "Project node ID",
          },
          limit: {
            type: "number",
            description: "Number of updates to retrieve (default: 5)",
          },
        },
        required: ["projectId"],
      },
    },
    handler: async (args, ctx) => {
      const { projectId, limit } = args as { projectId: string; limit?: number };

      const result = await ctx.graphql<any>(
        `
          query($projectId: ID!, $limit: Int!) {
            node(id: $projectId) {
              ... on ProjectV2 {
                statusUpdates(first: $limit) {
                  nodes {
                    id
                    status
                    body
                    startDate
                    targetDate
                    createdAt
                    updatedAt
                    creator {
                      login
                    }
                  }
                }
              }
            }
          }
        `,
        { projectId, limit: limit || 5 }
      );

      return jsonResult(result.node.statusUpdates.nodes);
    },
  },
];
