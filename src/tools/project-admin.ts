import {
  findField,
  loadProjectFields,
  PROJECT_REF_PROPERTIES,
  resolveProjectRef,
} from "./fields.js";
import type { GraphQLFn } from "../lib/graphql.js";
import { resolveOwner } from "../lib/resolve.js";
import { jsonResult } from "../lib/result.js";
import type { ToolModule } from "./registry.js";

/**
 * Project administration for ProjectsV2: lifecycle (close, reopen, delete,
 * copy, template), links to repositories and teams, views, status updates,
 * collaborators and workflows.
 *
 * Every mutation and input field used here was checked against the live
 * schema by introspection (2026-12). Inputs, minus clientMutationId:
 *
 *   UpdateProjectV2Input { projectId: ID!, title, shortDescription, readme, closed: Boolean, public }
 *   DeleteProjectV2Input { projectId: ID! }
 *   CopyProjectV2Input { projectId: ID!, ownerId: ID!, title: String!, includeDraftIssues: Boolean }
 *   MarkProjectV2AsTemplateInput / UnmarkProjectV2AsTemplateInput { projectId: ID! }
 *   LinkProjectV2ToRepositoryInput / UnlinkProjectV2FromRepositoryInput { projectId: ID!, repositoryId: ID! }
 *   LinkProjectV2ToTeamInput / UnlinkProjectV2FromTeamInput { projectId: ID!, teamId: ID! }
 *   CreateProjectV2ViewInput { projectId: ID!, name: String!, layout: ProjectV2ViewLayout!,
 *     configuration: ProjectV2ViewConfigurationInput }
 *   UpdateProjectV2ViewInput { viewId: ID!, name, layout, filter: String,
 *     configuration: ProjectV2ViewConfigurationInput }
 *   DeleteProjectV2ViewInput { viewId: ID! }
 *   ProjectV2ViewConfigurationInput { visibleFieldIds: [ID!] }      (nothing else)
 *   ProjectV2ViewLayout = BOARD_LAYOUT | TABLE_LAYOUT | ROADMAP_LAYOUT
 *   UpdateProjectV2StatusUpdateInput { statusUpdateId: ID!, startDate, targetDate, status, body }
 *   DeleteProjectV2StatusUpdateInput { statusUpdateId: ID! }
 *   UpdateProjectV2CollaboratorsInput { projectId: ID!, collaborators: [ProjectV2Collaborator!]! }
 *   ProjectV2Collaborator { userId: ID, teamId: ID, role: ProjectV2Roles! }   (NONE | READER | WRITER | ADMIN)
 *   DeleteProjectV2WorkflowInput { workflowId: ID! }
 *
 * Views: the API can set a view's name, layout, filter (update only) and
 * visible fields. Sorting, grouping, column field and slicing are readable
 * (sortByFields, groupByFields, verticalGroupByFields) but have no input.
 */

// ---------------------------------------------------------------------------
// Lookups
// ---------------------------------------------------------------------------

const PROJECT_SELECTION = `
  id
  number
  title
  url
  closed
  public
  template
  items { totalCount }
  owner {
    __typename
    id
    ... on User { login }
    ... on Organization { login }
  }`;

export interface ProjectSummary {
  id: string;
  number: number;
  title: string;
  url: string;
  closed: boolean;
  public: boolean;
  template: boolean;
  itemCount: number;
  owner: { id: string; login: string; type: string };
}

function summarizeProject(project: any): ProjectSummary {
  return {
    id: project.id,
    number: project.number,
    title: project.title,
    url: project.url,
    closed: project.closed,
    public: project.public,
    template: project.template,
    itemCount: project.items?.totalCount ?? 0,
    owner: {
      id: project.owner?.id,
      login: project.owner?.login,
      type: project.owner?.__typename,
    },
  };
}

export async function loadProject(
  gql: GraphQLFn,
  projectId: string,
): Promise<ProjectSummary> {
  const result = await gql<any>(
    `
    query($projectId: ID!) {
      node(id: $projectId) {
        ... on ProjectV2 {${PROJECT_SELECTION}
        }
      }
    }
  `,
    { projectId },
  );
  if (!result?.node?.id) {
    throw new Error(
      `No project with the ID "${projectId}" (or the credential cannot see it)`,
    );
  }
  return summarizeProject(result.node);
}

function splitSlash(value: unknown, what: string, example: string): [string, string] {
  const parts = typeof value === "string" ? value.trim().split("/") : [];
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`Pass ${what} as ${example}`);
  }
  return [parts[0], parts[1]];
}

async function resolveRepository(gql: GraphQLFn, ref: unknown) {
  const [owner, name] = splitSlash(ref, "the repository", "owner/repo");
  let repository: any;
  try {
    const result = await gql<any>(
      `
      query($owner: String!, $name: String!) {
        repository(owner: $owner, name: $name) { id nameWithOwner url }
      }
    `,
      { owner, name },
    );
    repository = result?.repository;
  } catch (error: any) {
    if (!error?.errors?.some?.((e: any) => e?.type === "NOT_FOUND")) throw error;
  }
  if (!repository) {
    throw new Error(
      `Repository ${owner}/${name} not found (or the credential cannot see it)`,
    );
  }
  return repository as { id: string; nameWithOwner: string; url: string };
}

async function resolveTeam(gql: GraphQLFn, ref: unknown) {
  const [org, slug] = splitSlash(ref, "the team", "org/team-slug");
  let organization: any;
  try {
    const result = await gql<any>(
      `
      query($org: String!, $slug: String!) {
        organization(login: $org) {
          team(slug: $slug) { id slug name }
        }
      }
    `,
      { org, slug },
    );
    organization = result?.organization;
  } catch (error: any) {
    if (!error?.errors?.some?.((e: any) => e?.type === "NOT_FOUND")) throw error;
  }
  if (!organization) {
    throw new Error(
      `Organization "${org}" not found (teams exist only in organizations; pass org/team-slug)`,
    );
  }
  if (!organization.team) {
    throw new Error(`No team "${slug}" in ${org} (or the credential cannot see it)`);
  }
  return { ...organization.team, organization: org } as {
    id: string;
    slug: string;
    name: string;
    organization: string;
  };
}

async function resolveUser(gql: GraphQLFn, login: string) {
  let user: any;
  try {
    const result = await gql<any>(
      `
      query($login: String!) {
        user(login: $login) { id login }
      }
    `,
      { login },
    );
    user = result?.user;
  } catch (error: any) {
    if (!error?.errors?.some?.((e: any) => e?.type === "NOT_FOUND")) throw error;
  }
  if (!user) throw new Error(`No user with the login "${login}"`);
  return user as { id: string; login: string };
}

// ---------------------------------------------------------------------------
// Close, reopen, delete, copy, template
// ---------------------------------------------------------------------------

async function setClosed(gql: GraphQLFn, args: Record<string, unknown>, closed: boolean) {
  const projectId = await resolveProjectRef(gql, args);
  const result = await gql<any>(
    `
    mutation($input: UpdateProjectV2Input!) {
      updateProjectV2(input: $input) {
        projectV2 { id number title url closed }
      }
    }
  `,
    { input: { projectId, closed } },
  );
  return result.updateProjectV2.projectV2;
}

export async function deleteProject(gql: GraphQLFn, args: Record<string, unknown>) {
  const projectId = await resolveProjectRef(gql, args);
  const project = await loadProject(gql, projectId);

  const titleMatches = args.confirmTitle === project.title;
  if (args.confirm !== true || !titleMatches) {
    return {
      deleted: false,
      reason:
        args.confirm !== true
          ? "confirm: true was not given"
          : args.confirmTitle == null
            ? "confirmTitle was not given"
            : `confirmTitle ${JSON.stringify(args.confirmTitle)} does not match the project title exactly`,
      wouldDelete: project,
      hint: `Deleting a project removes its ${project.itemCount} item${project.itemCount === 1 ? "" : "s"} from the board (issues and pull requests themselves stay; draft issues are lost), with all fields, views and workflows. It cannot be undone. To delete, call again with confirm: true and confirmTitle set to the exact title. To keep the data, use close_project instead.`,
    };
  }

  await gql<any>(
    `
    mutation($input: DeleteProjectV2Input!) {
      deleteProjectV2(input: $input) {
        projectV2 { id }
      }
    }
  `,
    { input: { projectId } },
  );
  return { deleted: true, project };
}

export async function copyProject(gql: GraphQLFn, args: Record<string, unknown>) {
  const title = typeof args.title === "string" ? args.title.trim() : "";
  if (!title) throw new Error("Missing required parameter: 'title'");
  const projectId = await resolveProjectRef(gql, args);

  const targetOwner = typeof args.targetOwner === "string" ? args.targetOwner.trim() : "";
  const ownerId = targetOwner
    ? (await resolveOwner(gql, targetOwner)).id
    : (await loadProject(gql, projectId)).owner.id;

  const result = await gql<any>(
    `
    mutation($input: CopyProjectV2Input!) {
      copyProjectV2(input: $input) {
        projectV2 {${PROJECT_SELECTION}
        }
      }
    }
  `,
    {
      input: {
        projectId,
        ownerId,
        title,
        includeDraftIssues: args.includeDraftIssues === true,
      },
    },
  );
  return { copiedFrom: projectId, project: summarizeProject(result.copyProjectV2.projectV2) };
}

async function setTemplate(gql: GraphQLFn, args: Record<string, unknown>, template: boolean) {
  const projectId = await resolveProjectRef(gql, args);
  const project = await loadProject(gql, projectId);

  if (project.owner.type !== "Organization") {
    // From the schema's own description of markProjectV2AsTemplate: "only projects
    // which are owned by an Organization can be marked as a template."
    throw new Error(
      `Project #${project.number} "${project.title}" belongs to the user ${project.owner.login}. ` +
        `Only organization-owned projects can be templates; copy it to an organization with copy_project first.`,
    );
  }
  if (project.template === template) {
    return { changed: false, project };
  }

  const mutation = template ? "markProjectV2AsTemplate" : "unmarkProjectV2AsTemplate";
  const inputType = template
    ? "MarkProjectV2AsTemplateInput"
    : "UnmarkProjectV2AsTemplateInput";
  const result = await gql<any>(
    `
    mutation($input: ${inputType}!) {
      ${mutation}(input: $input) {
        projectV2 { id number title url template }
      }
    }
  `,
    { input: { projectId } },
  );
  return { changed: true, project: { ...project, ...result[mutation].projectV2 } };
}

// ---------------------------------------------------------------------------
// Links to repositories and teams
// ---------------------------------------------------------------------------

async function setRepositoryLink(gql: GraphQLFn, args: Record<string, unknown>, link: boolean) {
  const repository = await resolveRepository(gql, args.repository);
  const projectId = await resolveProjectRef(gql, args);
  const mutation = link ? "linkProjectV2ToRepository" : "unlinkProjectV2FromRepository";
  const inputType = link
    ? "LinkProjectV2ToRepositoryInput"
    : "UnlinkProjectV2FromRepositoryInput";
  await gql<any>(
    `
    mutation($input: ${inputType}!) {
      ${mutation}(input: $input) {
        repository { id nameWithOwner }
      }
    }
  `,
    { input: { projectId, repositoryId: repository.id } },
  );
  return { linked: link, projectId, repository };
}

async function setTeamLink(gql: GraphQLFn, args: Record<string, unknown>, link: boolean) {
  const team = await resolveTeam(gql, args.team);
  const projectId = await resolveProjectRef(gql, args);
  const mutation = link ? "linkProjectV2ToTeam" : "unlinkProjectV2FromTeam";
  const inputType = link ? "LinkProjectV2ToTeamInput" : "UnlinkProjectV2FromTeamInput";
  await gql<any>(
    `
    mutation($input: ${inputType}!) {
      ${mutation}(input: $input) {
        team { id slug }
      }
    }
  `,
    { input: { projectId, teamId: team.id } },
  );
  return { linked: link, projectId, team };
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

const FIELD_NAMES = `nodes { ... on ProjectV2FieldCommon { id name } }`;

const VIEW_SELECTION = `
  id
  number
  name
  layout
  filter
  project { id number title }
  fields(first: 100) { ${FIELD_NAMES} }
  sortByFields(first: 20) { nodes { direction field { ... on ProjectV2FieldCommon { id name } } } }
  groupByFields(first: 20) { ${FIELD_NAMES} }
  verticalGroupByFields(first: 20) { ${FIELD_NAMES} }`;

function summarizeView(view: any) {
  const names = (connection: any): string[] =>
    (connection?.nodes ?? []).filter(Boolean).map((n: any) => n.name);
  return {
    id: view.id,
    number: view.number,
    name: view.name,
    layout: view.layout,
    filter: view.filter ?? "",
    project: view.project,
    visibleFields: names(view.fields),
    // Read-only: the API has no input for these.
    sortBy: (view.sortByFields?.nodes ?? [])
      .filter(Boolean)
      .map((n: any) => ({ field: n.field?.name, direction: n.direction })),
    groupBy: names(view.groupByFields),
    verticalGroupBy: names(view.verticalGroupByFields),
  };
}

const LAYOUTS = ["TABLE_LAYOUT", "BOARD_LAYOUT", "ROADMAP_LAYOUT"];

/** Accepts TABLE / BOARD / ROADMAP with or without the `_LAYOUT` suffix, any case. */
function parseLayout(value: unknown): string | undefined {
  if (value == null || value === "") return undefined;
  const text = String(value).trim().toUpperCase();
  const layout = text.endsWith("_LAYOUT") ? text : `${text}_LAYOUT`;
  if (!LAYOUTS.includes(layout)) {
    throw new Error(`Invalid layout '${value}'. Use TABLE, BOARD or ROADMAP.`);
  }
  return layout;
}

/** Field names or IDs -> `ProjectV2ViewConfigurationInput`, in the given order. */
async function viewConfiguration(
  gql: GraphQLFn,
  projectId: string,
  visibleFields: unknown,
): Promise<{ visibleFieldIds: string[] } | undefined> {
  if (visibleFields == null) return undefined;
  if (!Array.isArray(visibleFields) || visibleFields.length === 0) {
    throw new Error("visibleFields must be a non-empty array of field names or IDs");
  }
  const { fields } = await loadProjectFields(gql, projectId);
  const ids = visibleFields.map((ref) => {
    const text = String(ref);
    return (fields.find((f) => f.id === text) ?? findField(fields, { fieldName: text })).id;
  });
  return { visibleFieldIds: ids };
}

/** A view by `viewId`, or by project (projectId / owner + projectNumber) + `viewNumber`. */
async function resolveView(gql: GraphQLFn, args: Record<string, unknown>) {
  if (typeof args.viewId === "string" && args.viewId.trim() !== "") {
    const viewId = args.viewId.trim();
    const result = await gql<any>(
      `
      query($viewId: ID!) {
        node(id: $viewId) {
          ... on ProjectV2View {${VIEW_SELECTION}
          }
        }
      }
    `,
      { viewId },
    );
    if (!result?.node?.id) throw new Error(`No project view with the ID "${viewId}"`);
    return summarizeView(result.node);
  }

  const number = Number(args.viewNumber);
  if (args.viewNumber == null || !Number.isInteger(number) || number < 1) {
    throw new Error(
      "Cannot identify the view: pass viewId, or the project (projectId or owner + projectNumber) and viewNumber.",
    );
  }
  const projectId = await resolveProjectRef(gql, args);
  const result = await gql<any>(
    `
    query($projectId: ID!, $number: Int!) {
      node(id: $projectId) {
        ... on ProjectV2 {
          view(number: $number) {${VIEW_SELECTION}
          }
        }
      }
    }
  `,
    { projectId, number },
  );
  if (!result?.node?.view) throw new Error(`No view #${number} in the project`);
  return summarizeView(result.node.view);
}

const UPDATE_VIEW_MUTATION = `
  mutation($input: UpdateProjectV2ViewInput!) {
    updateProjectV2View(input: $input) {
      projectV2View {${VIEW_SELECTION}
      }
    }
  }`;

export async function createProjectView(gql: GraphQLFn, args: Record<string, unknown>) {
  const name = typeof args.name === "string" ? args.name.trim() : "";
  if (!name) throw new Error("Missing required parameter: 'name'");
  const layout = parseLayout(args.layout) ?? "TABLE_LAYOUT";
  const projectId = await resolveProjectRef(gql, args);
  const configuration = await viewConfiguration(gql, projectId, args.visibleFields);

  const result = await gql<any>(
    `
    mutation($input: CreateProjectV2ViewInput!) {
      createProjectV2View(input: $input) {
        projectV2View {${VIEW_SELECTION}
        }
      }
    }
  `,
    { input: { projectId, name, layout, ...(configuration ? { configuration } : {}) } },
  );
  const created = result.createProjectV2View.projectV2View;

  // CreateProjectV2ViewInput has no `filter`; only the update input does.
  if (typeof args.filter !== "string" || args.filter === "") {
    return summarizeView(created);
  }
  try {
    const updated = await gql<any>(UPDATE_VIEW_MUTATION, {
      input: { viewId: created.id, filter: args.filter },
    });
    return summarizeView(updated.updateProjectV2View.projectV2View);
  } catch (error) {
    return {
      ...summarizeView(created),
      filterError: `The view was created, but setting its filter failed: ${
        error instanceof Error ? error.message : String(error)
      }. Retry with update_project_view.`,
    };
  }
}

export async function updateProjectView(gql: GraphQLFn, args: Record<string, unknown>) {
  const view = await resolveView(gql, args);
  const input: Record<string, unknown> = { viewId: view.id };

  if (args.name != null) {
    const name = String(args.name).trim();
    if (!name) throw new Error("'name' cannot be empty");
    input.name = name;
  }
  const layout = parseLayout(args.layout);
  if (layout) input.layout = layout;
  // An empty string is meaningful here: it clears the filter.
  if (typeof args.filter === "string") input.filter = args.filter;
  const configuration = await viewConfiguration(gql, view.project.id, args.visibleFields);
  if (configuration) input.configuration = configuration;

  if (Object.keys(input).length === 1) {
    throw new Error("Nothing to change: pass name, layout, filter or visibleFields.");
  }
  const result = await gql<any>(UPDATE_VIEW_MUTATION, { input });
  return summarizeView(result.updateProjectV2View.projectV2View);
}

export async function deleteProjectView(gql: GraphQLFn, args: Record<string, unknown>) {
  const view = await resolveView(gql, args);
  if (args.confirm !== true) {
    return {
      deleted: false,
      wouldDelete: view,
      hint: "Deleting a view removes its layout, filter and field configuration; items are not affected. It cannot be undone. Call again with confirm: true to delete it.",
    };
  }
  await gql<any>(
    `
    mutation($input: DeleteProjectV2ViewInput!) {
      deleteProjectV2View(input: $input) {
        projectV2View { id }
      }
    }
  `,
    { input: { viewId: view.id } },
  );
  return { deleted: true, view };
}

// ---------------------------------------------------------------------------
// Status updates
// ---------------------------------------------------------------------------

const STATUS_UPDATE_STATUSES = ["INACTIVE", "ON_TRACK", "AT_RISK", "OFF_TRACK", "COMPLETE"];

const STATUS_UPDATE_SELECTION = `
  id
  status
  body
  startDate
  targetDate
  createdAt
  updatedAt
  creator { login }
  project { id number title }`;

function requireId(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Missing required parameter: '${key}'`);
  }
  return value.trim();
}

export async function updateStatusUpdate(gql: GraphQLFn, args: Record<string, unknown>) {
  const input: Record<string, unknown> = {
    statusUpdateId: requireId(args, "statusUpdateId"),
  };
  if (args.status != null) {
    const status = String(args.status).trim().toUpperCase();
    if (!STATUS_UPDATE_STATUSES.includes(status)) {
      throw new Error(
        `Invalid status '${args.status}'. Use one of: ${STATUS_UPDATE_STATUSES.join(", ")}`,
      );
    }
    input.status = status;
  }
  for (const key of ["body", "startDate", "targetDate"]) {
    if (typeof args[key] === "string") input[key] = args[key];
  }
  if (Object.keys(input).length === 1) {
    throw new Error("Nothing to change: pass status, body, startDate or targetDate.");
  }

  const result = await gql<any>(
    `
    mutation($input: UpdateProjectV2StatusUpdateInput!) {
      updateProjectV2StatusUpdate(input: $input) {
        statusUpdate {${STATUS_UPDATE_SELECTION}
        }
      }
    }
  `,
    { input },
  );
  return result.updateProjectV2StatusUpdate.statusUpdate;
}

export async function deleteStatusUpdate(gql: GraphQLFn, args: Record<string, unknown>) {
  const statusUpdateId = requireId(args, "statusUpdateId");

  if (args.confirm !== true) {
    const result = await gql<any>(
      `
      query($id: ID!) {
        node(id: $id) {
          ... on ProjectV2StatusUpdate {${STATUS_UPDATE_SELECTION}
          }
        }
      }
    `,
      { id: statusUpdateId },
    );
    if (!result?.node?.id) {
      throw new Error(`No project status update with the ID "${statusUpdateId}"`);
    }
    return {
      deleted: false,
      wouldDelete: result.node,
      hint: "Call again with confirm: true to delete this status update. It cannot be undone.",
    };
  }

  const result = await gql<any>(
    `
    mutation($input: DeleteProjectV2StatusUpdateInput!) {
      deleteProjectV2StatusUpdate(input: $input) {
        deletedStatusUpdateId
        projectV2 { id number title }
      }
    }
  `,
    { input: { statusUpdateId } },
  );
  return {
    deleted: true,
    deletedStatusUpdateId:
      result.deleteProjectV2StatusUpdate.deletedStatusUpdateId ?? statusUpdateId,
    project: result.deleteProjectV2StatusUpdate.projectV2,
  };
}

// ---------------------------------------------------------------------------
// Collaborators and workflows
// ---------------------------------------------------------------------------

const ROLES = ["NONE", "READER", "WRITER", "ADMIN"];

export async function updateCollaborators(gql: GraphQLFn, args: Record<string, unknown>) {
  const raw = Array.isArray(args.collaborators) ? args.collaborators : [];
  if (raw.length === 0) {
    throw new Error("Missing required parameter: 'collaborators' (a non-empty array)");
  }

  // Validate everything before the first lookup.
  const parsed = raw.map((entry: any) => {
    const role = String(entry?.role ?? "").trim().toUpperCase();
    if (!ROLES.includes(role)) {
      throw new Error(`Invalid role '${entry?.role ?? ""}'. Use one of: ${ROLES.join(", ")}`);
    }
    const hasUser = typeof entry.user === "string" && entry.user.trim() !== "";
    const hasTeam = typeof entry.team === "string" && entry.team.trim() !== "";
    if (hasUser === hasTeam) {
      throw new Error(
        "Each collaborator needs exactly one of 'user' (login) or 'team' (org/team-slug)",
      );
    }
    return { role, user: hasUser ? entry.user.trim() : null, team: hasTeam ? entry.team : null };
  });

  const projectId = await resolveProjectRef(gql, args);
  const collaborators: Array<Record<string, string>> = [];
  const applied: Array<Record<string, string>> = [];
  for (const entry of parsed) {
    if (entry.user) {
      const user = await resolveUser(gql, entry.user);
      collaborators.push({ userId: user.id, role: entry.role });
      applied.push({ user: user.login, role: entry.role });
    } else {
      const team = await resolveTeam(gql, entry.team);
      collaborators.push({ teamId: team.id, role: entry.role });
      applied.push({ team: `${team.organization}/${team.slug}`, role: entry.role });
    }
  }

  const result = await gql<any>(
    `
    mutation($input: UpdateProjectV2CollaboratorsInput!) {
      updateProjectV2Collaborators(input: $input) {
        collaborators(first: 100) {
          totalCount
          nodes {
            __typename
            ... on User { login }
            ... on Team { slug organization { login } }
          }
        }
      }
    }
  `,
    { input: { projectId, collaborators } },
  );
  const connection = result.updateProjectV2Collaborators.collaborators;
  // The API returns who collaborates, not with which role.
  const listed: Array<{ user: string } | { team: string }> = (connection?.nodes ?? [])
    .filter(Boolean)
    .map((n: any) =>
      n.__typename === "Team"
        ? { team: `${n.organization?.login}/${n.slug}` }
        : { user: n.login },
    );
  // Seen live: the user who created the project is listed whatever role is
  // sent, NONE included. Say so, since "removed" and "still listed" would
  // otherwise read as a failure.
  const key = (c: Record<string, string>) =>
    (c.user ? `user:${c.user}` : `team:${c.team}`).toLowerCase();
  const stillListed = applied
    .filter((a) => a.role === "NONE" && listed.some((c) => key(c) === key(a)))
    .map(({ role: _role, ...who }) => who);
  return {
    projectId,
    applied,
    collaborators: listed,
    collaboratorCount: connection?.totalCount,
    ...(stillListed.length > 0
      ? {
          stillListed,
          note:
            "Role NONE was accepted, but GitHub still lists these collaborators. It does this for the user who created the project, whose access cannot be removed this way. The API does not return roles, so the effective role cannot be read back.",
        }
      : {}),
  };
}

export async function listWorkflows(gql: GraphQLFn, args: Record<string, unknown>) {
  const projectId = await resolveProjectRef(gql, args);
  // Unpaginated on purpose: a project has a small fixed set of built-in workflows
  // plus a plan-limited number of auto-add workflows, far below 100.
  const result = await gql<any>(
    `
    query($projectId: ID!) {
      node(id: $projectId) {
        ... on ProjectV2 {
          id
          number
          title
          workflows(first: 100) {
            totalCount
            nodes { id number name enabled updatedAt }
          }
        }
      }
    }
  `,
    { projectId },
  );
  const project = result?.node;
  if (!project?.workflows) {
    throw new Error(
      `No project with the ID "${projectId}" (or the credential cannot see it)`,
    );
  }
  return {
    project: { id: project.id, number: project.number, title: project.title },
    workflows: [...project.workflows.nodes]
      .filter(Boolean)
      .sort((a: any, b: any) => a.number - b.number),
  };
}

export async function deleteWorkflow(gql: GraphQLFn, args: Record<string, unknown>) {
  const workflowId = requireId(args, "workflowId");

  if (args.confirm !== true) {
    const result = await gql<any>(
      `
      query($id: ID!) {
        node(id: $id) {
          ... on ProjectV2Workflow {
            id
            number
            name
            enabled
            project { id number title }
          }
        }
      }
    `,
      { id: workflowId },
    );
    if (!result?.node?.id) {
      throw new Error(`No project workflow with the ID "${workflowId}"`);
    }
    return {
      deleted: false,
      wouldDelete: result.node,
      hint: "Call again with confirm: true to delete this workflow. The API cannot create or edit workflows, so a deleted one can only be rebuilt in the GitHub UI.",
    };
  }

  const result = await gql<any>(
    `
    mutation($input: DeleteProjectV2WorkflowInput!) {
      deleteProjectV2Workflow(input: $input) {
        deletedWorkflowId
        projectV2 { id number title }
      }
    }
  `,
    { input: { workflowId } },
  );
  return {
    deleted: true,
    deletedWorkflowId: result.deleteProjectV2Workflow.deletedWorkflowId ?? workflowId,
    project: result.deleteProjectV2Workflow.projectV2,
  };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const CONFIRM = {
  type: "boolean",
  description: "Must be true to actually delete. Without it the call only describes what would be deleted.",
} as const;

const VIEW_REF_PROPERTIES = {
  viewId: {
    type: "string",
    description: "View node ID (PVTV_...). Give this, or the project and viewNumber.",
  },
  viewNumber: {
    type: "number",
    description: "View number within the project (the N in .../views/N).",
  },
  ...PROJECT_REF_PROPERTIES,
} as const;

const VIEW_EDIT_PROPERTIES = {
  layout: {
    type: "string",
    enum: ["TABLE", "BOARD", "ROADMAP"],
    description: "View layout",
  },
  filter: {
    type: "string",
    description:
      "Filter in the project filter syntax, e.g. 'status:Todo assignee:@me -label:bug'.",
  },
  visibleFields: {
    type: "array",
    items: { type: "string" },
    description:
      "Fields shown in the view, in order, by name or field ID. Replaces the current list.",
  },
} as const;

const VIEW_LIMITS =
  "The API cannot set sorting, grouping, the board's column field or slicing; those are returned read-only and must be changed in the GitHub UI.";

function projectTool(
  name: string,
  description: string,
  run: (gql: GraphQLFn, args: Record<string, unknown>) => Promise<unknown>,
  properties: Record<string, unknown> = {},
  required: string[] = [],
): ToolModule[number] {
  return {
    definition: {
      name,
      description,
      inputSchema: {
        type: "object",
        properties: { ...PROJECT_REF_PROPERTIES, ...properties },
        ...(required.length > 0 ? { required } : {}),
      },
    },
    handler: async (args, ctx) => jsonResult(await run(ctx.graphql, args)),
  };
}

export const projectAdminTools: ToolModule = [
  projectTool(
    "close_project",
    "Close a ProjectsV2. A closed project keeps all its items, fields and views and can be reopened with reopen_project.",
    (gql, args) => setClosed(gql, args, true),
  ),
  projectTool(
    "reopen_project",
    "Reopen a closed ProjectsV2.",
    (gql, args) => setClosed(gql, args, false),
  ),
  projectTool(
    "delete_project",
    "Permanently delete a ProjectsV2. Needs confirm: true AND confirmTitle equal to the project's exact title; otherwise nothing is deleted and the call describes the project (title, item count). Issues and pull requests on the board are not deleted, draft issues are. Prefer close_project when the data may be needed again.",
    deleteProject,
    {
      confirm: CONFIRM,
      confirmTitle: {
        type: "string",
        description: "The project's exact title, echoed back as a second confirmation.",
      },
    },
  ),
  projectTool(
    "copy_project",
    "Copy a ProjectsV2 into a new project: the structure (custom fields, views, workflows) is copied, issues and pull requests are not, draft issues only with includeDraftIssues. The new project can belong to another user or organization.",
    copyProject,
    {
      title: { type: "string", description: "Title of the new project" },
      targetOwner: {
        type: "string",
        description:
          "Login of the user or organization that will own the copy. Default: the owner of the source project.",
      },
      includeDraftIssues: {
        type: "boolean",
        description: "Also copy the source project's draft issues. Default false.",
      },
    },
    ["title"],
  ),
  projectTool(
    "mark_project_as_template",
    "Mark an organization-owned ProjectsV2 as a template, so members can create projects from it. Only organization projects can be templates; a user-owned project is rejected.",
    (gql, args) => setTemplate(gql, args, true),
  ),
  projectTool(
    "unmark_project_as_template",
    "Stop an organization-owned ProjectsV2 from being a template.",
    (gql, args) => setTemplate(gql, args, false),
  ),
  projectTool(
    "link_project_to_repository",
    "Link a ProjectsV2 to a repository, so the project appears on the repository's Projects tab.",
    (gql, args) => setRepositoryLink(gql, args, true),
    { repository: { type: "string", description: "Repository as owner/repo" } },
    ["repository"],
  ),
  projectTool(
    "unlink_project_from_repository",
    "Remove the link between a ProjectsV2 and a repository. Items from that repository stay on the project.",
    (gql, args) => setRepositoryLink(gql, args, false),
    { repository: { type: "string", description: "Repository as owner/repo" } },
    ["repository"],
  ),
  projectTool(
    "link_project_to_team",
    "Link a ProjectsV2 to an organization team, so the project appears on the team's Projects page.",
    (gql, args) => setTeamLink(gql, args, true),
    { team: { type: "string", description: "Team as org/team-slug" } },
    ["team"],
  ),
  projectTool(
    "unlink_project_from_team",
    "Remove the link between a ProjectsV2 and an organization team.",
    (gql, args) => setTeamLink(gql, args, false),
    { team: { type: "string", description: "Team as org/team-slug" } },
    ["team"],
  ),
  projectTool(
    "create_project_view",
    `Create a view (tab) in a ProjectsV2 with a name, a layout and optionally a filter and the visible fields. ${VIEW_LIMITS}`,
    createProjectView,
    {
      name: { type: "string", description: "View name" },
      ...VIEW_EDIT_PROPERTIES,
      layout: { ...VIEW_EDIT_PROPERTIES.layout, description: "View layout. Default TABLE." },
    },
    ["name"],
  ),
  {
    definition: {
      name: "update_project_view",
      description: `Change a ProjectsV2 view's name, layout, filter or visible fields. Only what is given changes; filter: "" clears the filter. ${VIEW_LIMITS}`,
      inputSchema: {
        type: "object",
        properties: {
          ...VIEW_REF_PROPERTIES,
          name: { type: "string", description: "New view name" },
          ...VIEW_EDIT_PROPERTIES,
        },
      },
    },
    handler: async (args, ctx) => jsonResult(await updateProjectView(ctx.graphql, args)),
  },
  {
    definition: {
      name: "delete_project_view",
      description:
        "Delete a view from a ProjectsV2. Items are not affected. Without confirm: true nothing is deleted and the call describes the view.",
      inputSchema: {
        type: "object",
        properties: { ...VIEW_REF_PROPERTIES, confirm: CONFIRM },
      },
    },
    handler: async (args, ctx) => jsonResult(await deleteProjectView(ctx.graphql, args)),
  },
  {
    definition: {
      name: "update_project_status_update",
      description:
        "Edit an existing ProjectsV2 status update: its status, body, start date or target date. Get the ID from get_project_status_updates.",
      inputSchema: {
        type: "object",
        properties: {
          statusUpdateId: { type: "string", description: "Status update node ID" },
          status: { type: "string", enum: STATUS_UPDATE_STATUSES },
          body: { type: "string", description: "New body (Markdown)" },
          startDate: { type: "string", description: "YYYY-MM-DD" },
          targetDate: { type: "string", description: "YYYY-MM-DD" },
        },
        required: ["statusUpdateId"],
      },
    },
    handler: async (args, ctx) => jsonResult(await updateStatusUpdate(ctx.graphql, args)),
  },
  {
    definition: {
      name: "delete_project_status_update",
      description:
        "Delete a ProjectsV2 status update. Without confirm: true nothing is deleted and the call shows the status update.",
      inputSchema: {
        type: "object",
        properties: {
          statusUpdateId: { type: "string", description: "Status update node ID" },
          confirm: CONFIRM,
        },
        required: ["statusUpdateId"],
      },
    },
    handler: async (args, ctx) => jsonResult(await deleteStatusUpdate(ctx.graphql, args)),
  },
  projectTool(
    "update_project_collaborators",
    "Grant, change or remove direct access to a ProjectsV2 for users and teams. Each entry sets one collaborator's role; role NONE removes their direct access. Collaborators not listed are left as they are.",
    updateCollaborators,
    {
      collaborators: {
        type: "array",
        items: {
          type: "object",
          properties: {
            user: { type: "string", description: "User login. Give this or team." },
            team: { type: "string", description: "Team as org/team-slug. Give this or user." },
            role: { type: "string", enum: ROLES },
          },
          required: ["role"],
        },
      },
    },
    ["collaborators"],
  ),
  projectTool(
    "list_project_workflows",
    "List a ProjectsV2's built-in automation workflows (e.g. 'Item closed', 'Auto-add to project') with their IDs and whether each is enabled. The API can list and delete workflows but not create, edit, enable or disable them.",
    listWorkflows,
  ),
  {
    definition: {
      name: "delete_project_workflow",
      description:
        "Delete a ProjectsV2 workflow. Without confirm: true nothing is deleted and the call describes the workflow. A deleted workflow cannot be recreated through the API.",
      inputSchema: {
        type: "object",
        properties: {
          workflowId: {
            type: "string",
            description: "Workflow node ID (PWF_...), from list_project_workflows",
          },
          confirm: CONFIRM,
        },
        required: ["workflowId"],
      },
    },
    handler: async (args, ctx) => jsonResult(await deleteWorkflow(ctx.graphql, args)),
  },
];
