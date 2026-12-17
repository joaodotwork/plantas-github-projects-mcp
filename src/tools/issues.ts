import { jsonResult } from "../lib/result.js";
import { getRepositoryId, getUserId } from "../lib/resolve.js";
import {
  parseRelatedIssueRef,
  resolveIssueType,
  resolveLabels,
  resolveProjectTarget,
  resolveTarget,
  stringList,
  type ProjectTarget,
} from "./issue-meta.js";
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
  /** Label names, resolved case-insensitively; merged with `labelIds`. */
  labels?: string[];
  /** Issue type name (e.g. "Bug"). */
  issueType?: string;
  /** Parent issue: number in the same repository, owner/repo#123 or URL. */
  parentIssue?: string | number;
  /** Projects to add the new issue to. */
  projects?: Array<{ owner?: string; number?: number; status?: string }>;
}

interface FailedStep {
  step: string;
  error: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const issueTools: ToolModule = [
  {
    definition: {
      name: "create_issue",
      description:
        "Create an issue with optional milestone, labels, assignees, issue type, parent issue and projects. Returns the issue number and URL.",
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
          labels: {
            type: "array",
            items: { type: "string" },
            description:
              "Array of label names to assign, case-insensitive (optional; combined with labelIds)",
          },
          issueType: {
            type: "string",
            description: "Issue type name, e.g. Task, Bug or Feature (optional)",
          },
          parentIssue: {
            type: "string",
            description:
              "Parent issue, to create this as its sub-issue: a number in the same repository, owner/repo#123 or an issue URL (optional)",
          },
          projects: {
            type: "array",
            items: {
              type: "object",
              properties: {
                owner: {
                  type: "string",
                  description: "Project owner (username or org); defaults to the repository owner",
                },
                number: {
                  type: "number",
                  description: "Project number",
                },
                status: {
                  type: "string",
                  description: "Status to set on the new item, e.g. Todo (optional)",
                },
              },
              required: ["number"],
            },
            description: "ProjectsV2 boards to add the issue to (optional)",
          },
        },
        required: ["owner", "repo", "title", "body"],
      },
    },
    handler: async (args, ctx) => {
      const input = args as unknown as IssueInput;
      const gql = ctx.graphql;
      const repoId = await getRepositoryId(gql, input.owner, input.repo);

      // Get milestone ID if milestone number provided
      let milestoneId = null;
      if (input.milestoneNumber) {
        milestoneId = await getMilestoneId(
          gql,
          input.owner,
          input.repo,
          input.milestoneNumber
        );
      }

      const assigneeIds = input.assignees
        ? await Promise.all(input.assignees.map((username) => getUserId(gql, username)))
        : [];

      // Everything below is resolved before the issue is created, so a typo
      // in a label, type, parent or project fails without creating anything.
      const labelNames =
        input.labels === undefined || input.labels === null
          ? []
          : stringList(input.labels, "labels");
      const { labels } = await resolveLabels(gql, input.owner, input.repo, labelNames);
      const labelIds = [
        ...new Set([...(input.labelIds || []), ...labels.map((label) => label.id)]),
      ];

      const issueType =
        typeof input.issueType === "string" && input.issueType.trim() !== ""
          ? await resolveIssueType(gql, input.owner, input.repo, input.issueType)
          : undefined;

      let parent: Awaited<ReturnType<typeof resolveTarget>> | undefined;
      if (input.parentIssue !== undefined && input.parentIssue !== null && input.parentIssue !== "") {
        parent = await resolveTarget(
          gql,
          parseRelatedIssueRef(
            input.parentIssue,
            { owner: input.owner, repo: input.repo },
            "parentIssue"
          )
        );
        if (parent.type !== "Issue") {
          throw new Error(
            `parentIssue ${parent.owner}/${parent.repo}#${parent.number} is a pull request; a parent must be an issue`
          );
        }
      }

      const projects: ProjectTarget[] = [];
      if (input.projects !== undefined && input.projects !== null) {
        if (!Array.isArray(input.projects)) {
          throw new Error("'projects' must be an array of { owner, number, status? }");
        }
        for (const entry of input.projects) {
          const number = Number(entry?.number);
          if (!Number.isInteger(number) || number < 1) {
            throw new Error("Each entry of 'projects' needs a project 'number'");
          }
          const owner =
            typeof entry.owner === "string" && entry.owner.trim() !== ""
              ? entry.owner.trim()
              : input.owner;
          const status =
            typeof entry.status === "string" && entry.status.trim() !== ""
              ? entry.status
              : undefined;
          const target = await resolveProjectTarget(gql, owner, number, status);
          if (!projects.some((p) => p.projectId === target.projectId)) projects.push(target);
        }
      }

      // Only the inputs that are used are declared, so a call with the
      // original parameters sends exactly the original mutation and variables.
      const extraDeclarations =
        (issueType ? ", $issueTypeId: ID" : "") +
        (parent ? ", $parentIssueId: ID" : "") +
        (projects.length > 0 ? ", $projectV2Ids: [ID!]" : "");
      const extraInputs =
        (issueType ? "\n              issueTypeId: $issueTypeId" : "") +
        (parent ? "\n              parentIssueId: $parentIssueId" : "") +
        (projects.length > 0 ? "\n              projectV2Ids: $projectV2Ids" : "");
      const extraSelection =
        (labels.length > 0 ? "\n                labels(first: 100) { nodes { name } }" : "") +
        (issueType ? "\n                issueType { name }" : "") +
        (parent ? "\n                parent { number url }" : "") +
        (projects.length > 0
          ? "\n                projectItems(first: 100) { nodes { id project { id } } }"
          : "");

      const failedSteps: FailedStep[] = [];
      let created: any;
      try {
        const result = await gql<any>(
          `
          mutation($repoId: ID!, $title: String!, $body: String!, $milestoneId: ID, $labelIds: [ID!], $assigneeIds: [ID!]${extraDeclarations}) {
            createIssue(input: {
              repositoryId: $repoId
              title: $title
              body: $body
              milestoneId: $milestoneId
              labelIds: $labelIds
              assigneeIds: $assigneeIds${extraInputs}
            }) {
              issue {
                id
                number
                title
                url${extraSelection}
              }
            }
          }
        `,
          {
            repoId,
            title: input.title,
            body: input.body,
            milestoneId,
            labelIds,
            assigneeIds,
            ...(issueType ? { issueTypeId: issueType.id } : {}),
            ...(parent ? { parentIssueId: parent.id } : {}),
            ...(projects.length > 0
              ? { projectV2Ids: projects.map((project) => project.projectId) }
              : {}),
          }
        );
        created = result.createIssue.issue;
      } catch (error: any) {
        // GitHub can answer with errors and still have created the issue.
        created = error?.data?.createIssue?.issue;
        if (!created?.number) throw error;
        failedSteps.push({ step: "create issue (partial)", error: errorMessage(error) });
      }

      const issue: Record<string, unknown> = {
        id: created.id,
        number: created.number,
        title: created.title,
        url: created.url,
      };
      if (labels.length > 0) {
        issue.labels = (created.labels?.nodes ?? []).filter(Boolean).map((l: any) => l.name);
      }
      if (issueType) issue.issueType = created.issueType?.name ?? null;
      if (parent) issue.parentIssue = created.parent ?? null;

      if (projects.length > 0) {
        const items: any[] = (created.projectItems?.nodes ?? []).filter(Boolean);
        const report = [];
        for (const project of projects) {
          const where = `project #${project.number} of ${project.owner}`;
          let itemId: string | null =
            items.find((item) => item.project?.id === project.projectId)?.id ?? null;

          if (!itemId) {
            // Not reported by createIssue: add it explicitly. Adding an item
            // that is already on the board returns the existing item.
            try {
              const added = await gql<any>(
                `
                mutation($projectId: ID!, $contentId: ID!) {
                  addProjectV2ItemById(input: { projectId: $projectId, contentId: $contentId }) {
                    item { id }
                  }
                }
              `,
                { projectId: project.projectId, contentId: created.id }
              );
              itemId = added.addProjectV2ItemById.item.id;
            } catch (error) {
              failedSteps.push({ step: `add to ${where}`, error: errorMessage(error) });
            }
          }

          let status: string | null | undefined;
          if (project.status) {
            status = null;
            if (itemId) {
              try {
                await gql<any>(
                  `
                  mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!, $value: ProjectV2FieldValue!) {
                    updateProjectV2ItemFieldValue(input: {
                      projectId: $projectId
                      itemId: $itemId
                      fieldId: $fieldId
                      value: $value
                    }) {
                      projectV2Item { id }
                    }
                  }
                `,
                  {
                    projectId: project.projectId,
                    itemId,
                    fieldId: project.status.fieldId,
                    value: { singleSelectOptionId: project.status.optionId },
                  }
                );
                status = project.status.name;
              } catch (error) {
                failedSteps.push({
                  step: `set status "${project.status.name}" on ${where}`,
                  error: errorMessage(error),
                });
              }
            } else {
              failedSteps.push({
                step: `set status "${project.status.name}" on ${where}`,
                error: "skipped: the issue is not on the project",
              });
            }
          }

          report.push({
            owner: project.owner,
            number: project.number,
            title: project.title,
            projectId: project.projectId,
            itemId,
            ...(status !== undefined ? { status } : {}),
          });
        }
        issue.projects = report;
      }

      if (failedSteps.length > 0) {
        issue.partialFailure = true;
        issue.failedSteps = failedSteps;
        issue.message = `Issue #${created.number} was created (${created.url}), but ${failedSteps.length} follow-up step${failedSteps.length > 1 ? "s" : ""} failed: ${failedSteps.map((f) => f.step).join("; ")}. Do not create the issue again; retry only the failed step${failedSteps.length > 1 ? "s" : ""}.`;
      }

      return jsonResult(issue);
    },
  },
];
