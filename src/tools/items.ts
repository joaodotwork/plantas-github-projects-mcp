import type { GraphQLFn } from "../lib/graphql.js";
import { paginateQuery } from "../lib/paginate.js";
import {
  parseIssueRef,
  resolveIssueOrPullRequest,
  resolveProjectId,
  resolveProjectItem,
  type ProjectRef,
} from "../lib/resolve.js";
import { jsonResult } from "../lib/result.js";
import type { ToolModule } from "./registry.js";

/**
 * Project ITEM write tools: field values, add / archive / delete / move, and
 * draft issues.
 *
 * Every mutation here takes a single `$input` variable of the mutation's own
 * input type, so a dry run can show exactly what would be sent. The input
 * types were checked against the live schema by introspection (2026-12):
 *
 * - `ProjectV2FieldValue` accepts `text`, `number`, `date`,
 *   `singleSelectOptionId`, `multiSelectOptionIds` and `iterationId`.
 * - `updateProjectV2ItemFieldValue` supports single-select, multi-select,
 *   text, number, date and iteration fields.
 * - `clearProjectV2ItemFieldValue` supports those plus assignees, labels and
 *   milestone.
 * - `updateProjectV2DraftIssue` takes `draftIssueId` (the DraftIssue content
 *   node), not the project item ID; `convertProjectV2DraftIssueItemToIssue`
 *   takes the project item ID.
 */

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

export const MUTATIONS = {
  updateProjectV2ItemFieldValue: `
    mutation($input: UpdateProjectV2ItemFieldValueInput!) {
      updateProjectV2ItemFieldValue(input: $input) {
        projectV2Item { id }
      }
    }
  `,
  clearProjectV2ItemFieldValue: `
    mutation($input: ClearProjectV2ItemFieldValueInput!) {
      clearProjectV2ItemFieldValue(input: $input) {
        projectV2Item { id }
      }
    }
  `,
  addProjectV2ItemById: `
    mutation($input: AddProjectV2ItemByIdInput!) {
      addProjectV2ItemById(input: $input) {
        item { id type isArchived }
      }
    }
  `,
  archiveProjectV2Item: `
    mutation($input: ArchiveProjectV2ItemInput!) {
      archiveProjectV2Item(input: $input) {
        item { id isArchived }
      }
    }
  `,
  unarchiveProjectV2Item: `
    mutation($input: UnarchiveProjectV2ItemInput!) {
      unarchiveProjectV2Item(input: $input) {
        item { id isArchived }
      }
    }
  `,
  deleteProjectV2Item: `
    mutation($input: DeleteProjectV2ItemInput!) {
      deleteProjectV2Item(input: $input) {
        deletedItemId
      }
    }
  `,
  updateProjectV2ItemPosition: `
    mutation($input: UpdateProjectV2ItemPositionInput!) {
      updateProjectV2ItemPosition(input: $input) {
        clientMutationId
      }
    }
  `,
  addProjectV2DraftIssue: `
    mutation($input: AddProjectV2DraftIssueInput!) {
      addProjectV2DraftIssue(input: $input) {
        projectItem {
          id
          content { ... on DraftIssue { id title } }
        }
      }
    }
  `,
  updateProjectV2DraftIssue: `
    mutation($input: UpdateProjectV2DraftIssueInput!) {
      updateProjectV2DraftIssue(input: $input) {
        draftIssue {
          id
          title
          body
          assignees(first: 20) { nodes { login } }
        }
      }
    }
  `,
  convertProjectV2DraftIssueItemToIssue: `
    mutation($input: ConvertProjectV2DraftIssueItemToIssueInput!) {
      convertProjectV2DraftIssueItemToIssue(input: $input) {
        item {
          id
          type
          content { ... on Issue { id number title url } }
        }
      }
    }
  `,
} as const;

export type MutationName = keyof typeof MUTATIONS;

interface PlannedMutation {
  mutation: MutationName;
  input: Record<string, unknown>;
}

async function run(gql: GraphQLFn, planned: PlannedMutation): Promise<any> {
  const data = await gql<any>(MUTATIONS[planned.mutation], { input: planned.input });
  return data[planned.mutation];
}

// ---------------------------------------------------------------------------
// Small argument helpers
// ---------------------------------------------------------------------------

function str(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function projectNumberOf(args: Record<string, unknown>): number | undefined {
  const raw = args.projectNumber;
  if (raw === undefined || raw === null || raw === "") return undefined;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`projectNumber must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return n;
}

function isNotFound(error: any): boolean {
  return Boolean(error?.errors?.some?.((e: any) => e?.type === "NOT_FOUND"));
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// Addressing a project and an item
// ---------------------------------------------------------------------------

const PROJECT_HELP =
  "Give the project as projectId (PVT_...), or as owner + projectNumber.";
const ITEM_HELP =
  "Give either itemId (PVTI_...), or the project (projectId, or owner + projectNumber) together with issue (owner/repo#123 or an issue / pull request URL).";

/** Project node ID from `projectId`, or from `owner` + `projectNumber`. */
async function resolveProject(
  gql: GraphQLFn,
  args: Record<string, unknown>
): Promise<string> {
  const projectId = str(args.projectId);
  if (projectId) return projectId;
  const owner = str(args.owner);
  const number = projectNumberOf(args);
  if (owner && number !== undefined) return resolveProjectId(gql, owner, number);
  throw new Error(`Which project? ${PROJECT_HELP}`);
}

export interface ItemInfo {
  itemId: string;
  projectId: string;
  projectNumber?: number;
  projectTitle?: string;
  /** ISSUE, PULL_REQUEST, DRAFT_ISSUE or REDACTED. Absent when resolved by reference without detail. */
  type?: string;
  isArchived?: boolean;
  /** Node ID of the issue, pull request or draft issue behind the item. */
  contentId?: string;
  title?: string;
  url?: string;
  /** `owner/repo#123` for an issue or pull request. */
  ref?: string;
}

const NODE_QUERY = `
  query($id: ID!) {
    node(id: $id) {
      __typename
      ... on ProjectV2Item {
        id
        type
        isArchived
        project { id number title }
        content {
          __typename
          ... on DraftIssue { id title }
          ... on Issue { id number title url repository { nameWithOwner } }
          ... on PullRequest { id number title url repository { nameWithOwner } }
        }
      }
      ... on DraftIssue {
        id
        title
        projectV2Items(first: 10) {
          nodes { id type isArchived project { id number title } }
        }
      }
    }
  }
`;

function itemInfoFromNode(node: any): ItemInfo {
  const content = node.content;
  return {
    itemId: node.id,
    projectId: node.project.id,
    projectNumber: node.project.number,
    projectTitle: node.project.title,
    type: node.type,
    isArchived: node.isArchived,
    contentId: content?.id,
    title: content?.title,
    url: content?.url,
    ref:
      content?.repository && content.number !== undefined
        ? `${content.repository.nameWithOwner}#${content.number}`
        : undefined,
  };
}

/** Read a project item by its node ID. Throws when the ID is something else. */
async function loadItem(gql: GraphQLFn, itemId: string): Promise<ItemInfo> {
  const data = await gql<any>(NODE_QUERY, { id: itemId });
  const node = data.node;
  if (!node) throw new Error(`No node with the ID "${itemId}"`);
  if (node.__typename !== "ProjectV2Item") {
    throw new Error(
      `"${itemId}" is a ${node.__typename}, not a project item (PVTI_...). ${ITEM_HELP}`
    );
  }
  return itemInfoFromNode(node);
}

/**
 * Resolve the item a tool call is about. With `detail`, an item found by
 * reference is read once more for its type, archived state and title.
 */
async function resolveItem(
  gql: GraphQLFn,
  args: Record<string, unknown>,
  options: { detail?: boolean } = {}
): Promise<ItemInfo> {
  const itemId = str(args.itemId);
  const projectId = str(args.projectId);

  if (itemId) {
    const info = await loadItem(gql, itemId);
    if (projectId && projectId !== info.projectId) {
      throw new Error(
        `Item ${itemId} belongs to project ${info.projectId} (#${info.projectNumber} ${info.projectTitle}), not to ${projectId}`
      );
    }
    return info;
  }

  const issue = str(args.issue);
  if (!issue) throw new Error(`Which item? ${ITEM_HELP}`);

  let project: ProjectRef;
  const number = projectNumberOf(args);
  if (projectId) {
    project = { projectId };
  } else if (number !== undefined) {
    project = { projectNumber: number, owner: str(args.owner) };
  } else {
    throw new Error(`Which project is ${issue} on? ${PROJECT_HELP}`);
  }

  const ref = parseIssueRef(issue);
  const found = await resolveProjectItem(gql, project, ref);
  if (options.detail) return loadItem(gql, found.itemId);
  return {
    itemId: found.itemId,
    projectId: found.projectId,
    projectNumber: found.projectNumber,
    type: found.contentType === "PullRequest" ? "PULL_REQUEST" : "ISSUE",
    contentId: found.contentId,
    ref: `${ref.owner}/${ref.repo}#${ref.number}`,
  };
}

// ---------------------------------------------------------------------------
// Project fields
// ---------------------------------------------------------------------------

interface Iteration {
  id: string;
  title: string;
  startDate: string;
  duration: number;
  completed: boolean;
}

export interface ProjectField {
  id: string;
  name: string;
  dataType: string;
  options?: Array<{ id: string; name: string }>;
  iterations?: Iteration[];
}

const FIELDS_QUERY = `
  query($projectId: ID!, $first: Int!, $after: String) {
    node(id: $projectId) {
      __typename
      ... on ProjectV2 {
        fields(first: $first, after: $after) {
          nodes {
            __typename
            ... on ProjectV2Field { id name dataType }
            ... on ProjectV2SingleSelectField { id name dataType options { id name } }
            ... on ProjectV2MultiSelectField { id name dataType multiSelectOptions { id name } }
            ... on ProjectV2IterationField {
              id
              name
              dataType
              configuration {
                iterations { id title startDate duration }
                completedIterations { id title startDate duration }
              }
            }
          }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  }
`;

async function loadFields(gql: GraphQLFn, projectId: string): Promise<ProjectField[]> {
  const { nodes } = await paginateQuery<any>(
    gql,
    FIELDS_QUERY,
    { projectId },
    (data) => {
      const node = data.node;
      if (!node) throw new Error(`No project with the ID "${projectId}"`);
      if (node.__typename !== undefined && node.__typename !== "ProjectV2") {
        throw new Error(`"${projectId}" is a ${node.__typename}, not a project (PVT_...)`);
      }
      return node.fields;
    }
  );

  return nodes
    .filter((node) => node?.id && node?.name)
    .map((node) => {
      const field: ProjectField = { id: node.id, name: node.name, dataType: node.dataType };
      const options = node.options ?? node.multiSelectOptions;
      if (options) field.options = options.map((o: any) => ({ id: o.id, name: o.name }));
      if (node.configuration) {
        const of = (list: any[] | undefined, completed: boolean): Iteration[] =>
          (list ?? []).map((i) => ({
            id: i.id,
            title: i.title,
            startDate: i.startDate,
            duration: i.duration,
            completed,
          }));
        field.iterations = [
          ...of(node.configuration.iterations, false),
          ...of(node.configuration.completedIterations, true),
        ];
      }
      return field;
    });
}

/** What `updateProjectV2ItemFieldValue` can set, per its schema description. */
const SETTABLE = new Set(["TEXT", "NUMBER", "DATE", "SINGLE_SELECT", "MULTI_SELECT", "ITERATION"]);
/** What `clearProjectV2ItemFieldValue` can clear, per its schema description. */
const CLEARABLE = new Set([...SETTABLE, "ASSIGNEES", "LABELS", "MILESTONE"]);

const ISSUE_PROPERTY_HINT: Record<string, string> = {
  TITLE:
    "It is the title of the issue, pull request or draft: use update_draft_issue for a draft, update_issue for an issue or pull request.",
  ASSIGNEES:
    "Assignees belong to the issue or pull request: use add_assignees / remove_assignees (for a draft, update_draft_issue with assignees). clear_item_field_value can remove all of them.",
  LABELS:
    "Labels belong to the issue or pull request: use add_labels / remove_labels / set_labels. clear_item_field_value can remove all of them.",
  MILESTONE:
    "The milestone belongs to the issue or pull request: use set_issue_milestone. clear_item_field_value can remove it.",
  REPOSITORY:
    "The repository is where the issue lives: for a draft use convert_draft_to_issue; an existing issue has to be transferred on GitHub.",
  PARENT_ISSUE: "The parent is a sub-issue relation: use add_subissue / remove_subissue.",
  SUB_ISSUES_PROGRESS: "It is computed from the sub-issues: use add_subissue / remove_subissue.",
  LINKED_PULL_REQUESTS: "It is computed from the pull requests that close the issue.",
  REVIEWERS: "Reviewers belong to the pull request: request reviews on the pull request.",
  ISSUE_TYPE: "The issue type belongs to the issue: use set_issue_type.",
  TRACKS: "It is computed from the issue's task list.",
  TRACKED_BY: "It is computed from the issue's task list.",
  CREATED: "It is a read-only timestamp.",
  UPDATED: "It is a read-only timestamp.",
  CLOSED: "It is a read-only timestamp.",
};

function list(values: string[], max = 40): string {
  const shown = values.slice(0, max).join(", ");
  return values.length > max ? `${shown}, and ${values.length - max} more` : shown;
}

function describeFields(fields: ProjectField[], usable: Set<string>): string {
  return list(
    fields.filter((f) => usable.has(f.dataType)).map((f) => `${f.name} (${f.dataType})`)
  );
}

/** Match by exact ID, then by name ignoring case (an exact-case match wins a tie). */
function matchByName<T extends { id: string }>(
  items: T[],
  wanted: string,
  nameOf: (item: T) => string
): T[] {
  const byId = items.filter((item) => item.id === wanted);
  if (byId.length > 0) return byId;
  const lower = wanted.trim().toLowerCase();
  const loose = items.filter((item) => nameOf(item).trim().toLowerCase() === lower);
  if (loose.length <= 1) return loose;
  const exact = loose.filter((item) => nameOf(item).trim() === wanted.trim());
  return exact.length > 0 ? exact : loose;
}

function findField(
  fields: ProjectField[],
  wanted: string,
  usable: Set<string>,
  verb: "set" | "cleared"
): ProjectField {
  const matches = matchByName(fields, wanted, (f) => f.name);
  if (matches.length === 0) {
    throw new Error(
      `Unknown field "${wanted}". Fields that can be ${verb} on this project: ${describeFields(fields, usable)}`
    );
  }
  if (matches.length > 1) {
    throw new Error(
      `"${wanted}" matches ${matches.length} fields: ${matches
        .map((f) => `${f.name} (${f.id})`)
        .join(", ")}. Pass the field ID.`
    );
  }
  const field = matches[0];
  if (!usable.has(field.dataType)) {
    const hint = ISSUE_PROPERTY_HINT[field.dataType] ?? "";
    throw new Error(
      `Field "${field.name}" (${field.dataType}) cannot be ${verb} through a project field mutation. ${hint} Fields that can be ${verb} here: ${describeFields(fields, usable)}`.replace(
        /\s+/g,
        " "
      )
    );
  }
  return field;
}

// ---------------------------------------------------------------------------
// Turning a value into a ProjectV2FieldValue
// ---------------------------------------------------------------------------

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isIsoDate(text: string): boolean {
  const m = ISO_DATE.exec(text);
  if (!m) return false;
  const date = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return date.toISOString().slice(0, 10) === text;
}

/** Today as yyyy-mm-dd in the server's local time zone. */
function localToday(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function addDays(date: string, days: number): string {
  const m = ISO_DATE.exec(date)!;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days))
    .toISOString()
    .slice(0, 10);
}

function describeIteration(i: Iteration): string {
  return `${i.title} (${i.startDate}, ${i.duration}d${i.completed ? ", completed" : ""})`;
}

function pickIteration(field: ProjectField, wanted: string, today: string): Iteration {
  const iterations = field.iterations ?? [];
  const choices = () =>
    `Iterations of "${field.name}": ${
      iterations.length ? list(iterations.map(describeIteration)) : "(none)"
    }. Also accepted: @current, @next.`;

  const keyword = wanted.trim().toLowerCase();
  if (keyword === "@current") {
    const current = iterations.find(
      (i) => i.startDate <= today && today < addDays(i.startDate, i.duration)
    );
    if (!current) {
      throw new Error(`No iteration of "${field.name}" contains today (${today}). ${choices()}`);
    }
    return current;
  }
  if (keyword === "@next") {
    const upcoming = iterations
      .filter((i) => i.startDate > today)
      .sort((a, b) => a.startDate.localeCompare(b.startDate));
    if (upcoming.length === 0) {
      throw new Error(`No iteration of "${field.name}" starts after today (${today}). ${choices()}`);
    }
    return upcoming[0];
  }

  let matches = matchByName(iterations, wanted, (i) => i.title);
  if (matches.length > 1) {
    // Titles are not unique; an open iteration wins over completed ones.
    const open = matches.filter((i) => !i.completed);
    if (open.length === 1) matches = open;
  }
  if (matches.length === 0) {
    throw new Error(`Unknown iteration "${wanted}". ${choices()}`);
  }
  if (matches.length > 1) {
    throw new Error(
      `"${wanted}" matches ${matches.length} iterations of "${field.name}": ${matches
        .map((i) => `${describeIteration(i)} id ${i.id}`)
        .join("; ")}. Pass the iteration ID.`
    );
  }
  return matches[0];
}

function pickOption(field: ProjectField, wanted: unknown): { id: string; name: string } {
  const options = field.options ?? [];
  const text = typeof wanted === "string" ? wanted : String(wanted);
  const matches = matchByName(options, text, (o) => o.name);
  if (matches.length === 0) {
    throw new Error(
      `Unknown option "${text}" for field "${field.name}". Options: ${
        options.length ? list(options.map((o) => o.name)) : "(none)"
      }`
    );
  }
  if (matches.length > 1) {
    throw new Error(
      `"${text}" matches ${matches.length} options of "${field.name}": ${matches
        .map((o) => `${o.name} (${o.id})`)
        .join(", ")}. Pass the option ID.`
    );
  }
  return matches[0];
}

interface FieldPlan {
  field: ProjectField;
  /** The `ProjectV2FieldValue` to send. */
  value: Record<string, unknown>;
  /** What the value resolved to, in words (option or iteration name). */
  resolved: unknown;
}

function planValue(field: ProjectField, raw: unknown, today: string): FieldPlan {
  const fail = (expected: string): never => {
    throw new Error(
      `Field "${field.name}" (${field.dataType}) needs ${expected}, got ${JSON.stringify(raw)}`
    );
  };
  if (raw === null || raw === undefined) {
    throw new Error(
      `No value given for field "${field.name}". To empty a field use clear_item_field_value.`
    );
  }

  switch (field.dataType) {
    case "TEXT": {
      if (typeof raw !== "string" && typeof raw !== "number" && typeof raw !== "boolean") {
        fail("a string");
      }
      const text = String(raw);
      if (text === "") {
        throw new Error(
          `Empty text for field "${field.name}". To empty a field use clear_item_field_value.`
        );
      }
      return { field, value: { text }, resolved: text };
    }
    case "NUMBER": {
      const n =
        typeof raw === "number"
          ? raw
          : typeof raw === "string" && raw.trim() !== ""
            ? Number(raw)
            : NaN;
      if (!Number.isFinite(n)) fail("a number");
      return { field, value: { number: n }, resolved: n };
    }
    case "DATE": {
      const text = typeof raw === "string" ? raw.trim() : "";
      if (!isIsoDate(text)) fail("an ISO date (yyyy-mm-dd)");
      return { field, value: { date: text }, resolved: text };
    }
    case "SINGLE_SELECT": {
      if (typeof raw !== "string" && typeof raw !== "number") fail("an option name");
      const option = pickOption(field, raw);
      return { field, value: { singleSelectOptionId: option.id }, resolved: option.name };
    }
    case "MULTI_SELECT": {
      const wanted = Array.isArray(raw) ? raw : [raw];
      if (wanted.length === 0) {
        throw new Error(
          `No options given for field "${field.name}". To empty a field use clear_item_field_value.`
        );
      }
      const options = wanted.map((w) => pickOption(field, w));
      return {
        field,
        value: { multiSelectOptionIds: [...new Set(options.map((o) => o.id))] },
        resolved: [...new Set(options.map((o) => o.name))],
      };
    }
    case "ITERATION": {
      if (typeof raw !== "string") fail("an iteration title, @current or @next");
      const iteration = pickIteration(field, raw as string, today);
      return {
        field,
        value: { iterationId: iteration.id },
        resolved: { title: iteration.title, startDate: iteration.startDate },
      };
    }
    default:
      throw new Error(`Field "${field.name}" (${field.dataType}) cannot be set`);
  }
}

/**
 * Read `field` + `value` and / or `fields` from the arguments. `fields` is an
 * object mapping field name (or ID) to value, or an array of
 * `{ field, value }`.
 */
function fieldEntries(args: Record<string, unknown>): Array<[string, unknown]> {
  const entries: Array<[string, unknown]> = [];
  const single = str(args.field);
  if (single) {
    if (!("value" in args)) {
      throw new Error(`"field" was given without "value"`);
    }
    entries.push([single, args.value]);
  }
  const many = args.fields;
  if (Array.isArray(many)) {
    for (const entry of many) {
      const name = str((entry as any)?.field) ?? str((entry as any)?.name);
      if (!name) {
        throw new Error(
          `Each element of "fields" must be { field, value }, got ${JSON.stringify(entry)}`
        );
      }
      entries.push([name, (entry as any).value]);
    }
  } else if (many && typeof many === "object") {
    entries.push(...Object.entries(many as Record<string, unknown>));
  } else if (many !== undefined && many !== null) {
    throw new Error(`"fields" must be an object mapping field name to value`);
  }
  return entries;
}

/** Resolve every field and value before anything is written. Throws on the first problem. */
function planFieldValues(
  fields: ProjectField[],
  entries: Array<[string, unknown]>
): FieldPlan[] {
  const today = localToday();
  const plans = entries.map(([name, raw]) =>
    planValue(findField(fields, name, SETTABLE, "set"), raw, today)
  );
  const seen = new Set<string>();
  for (const plan of plans) {
    if (seen.has(plan.field.id)) {
      throw new Error(`Field "${plan.field.name}" is given more than once`);
    }
    seen.add(plan.field.id);
  }
  return plans;
}

function describePlan(plan: FieldPlan) {
  return {
    field: plan.field.name,
    fieldId: plan.field.id,
    dataType: plan.field.dataType,
    resolved: plan.resolved,
    value: plan.value,
  };
}

function setMutation(projectId: string, itemId: string, plan: FieldPlan): PlannedMutation {
  return {
    mutation: "updateProjectV2ItemFieldValue",
    input: { projectId, itemId, fieldId: plan.field.id, value: plan.value },
  };
}

interface FieldResult {
  field: string;
  fieldId: string;
  dataType: string;
  resolved?: unknown;
  value?: Record<string, unknown>;
  ok: boolean;
  error?: string;
}

/** Apply the planned field values one after the other; a failure does not stop the rest. */
async function applyFieldPlans(
  gql: GraphQLFn,
  projectId: string,
  itemId: string,
  plans: FieldPlan[]
): Promise<FieldResult[]> {
  const results: FieldResult[] = [];
  for (const plan of plans) {
    try {
      await run(gql, setMutation(projectId, itemId, plan));
      results.push({ ...describePlan(plan), ok: true });
    } catch (error) {
      results.push({ ...describePlan(plan), ok: false, error: message(error) });
    }
  }
  return results;
}

/** Throw when any field failed, saying what was and was not written. */
function assertAllApplied(results: FieldResult[], context: string): void {
  const failed = results.filter((r) => !r.ok);
  if (failed.length === 0) return;
  const applied = results.filter((r) => r.ok).map((r) => r.field);
  throw new Error(
    `${context}${failed.length} of ${results.length} field update(s) failed: ${failed
      .map((r) => `${r.field}: ${r.error}`)
      .join("; ")}. Applied: ${applied.length ? applied.join(", ") : "none"}.`
  );
}

// ---------------------------------------------------------------------------
// Users and repositories
// ---------------------------------------------------------------------------

async function resolveAssigneeIds(gql: GraphQLFn, logins: unknown): Promise<string[]> {
  if (!Array.isArray(logins)) {
    throw new Error(`"assignees" must be an array of user logins`);
  }
  const ids: string[] = [];
  for (const raw of logins) {
    const login = str(raw)?.replace(/^@/, "");
    if (!login) throw new Error(`Invalid assignee login: ${JSON.stringify(raw)}`);
    let id: string | undefined;
    try {
      const data = await gql<any>(`query($login: String!) { user(login: $login) { id } }`, {
        login,
      });
      id = data.user?.id;
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    if (!id) throw new Error(`No user with the login "${login}"`);
    ids.push(id);
  }
  return ids;
}

async function resolveRepository(
  gql: GraphQLFn,
  repository: unknown
): Promise<{ id: string; nameWithOwner: string }> {
  const text = str(repository);
  const match = text ? /^([^/\s]+)\/([^/\s#]+)$/.exec(text) : null;
  if (!match) {
    throw new Error(`"repository" must be owner/repo, got ${JSON.stringify(repository)}`);
  }
  let repo: any;
  try {
    const data = await gql<any>(
      `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { id nameWithOwner } }`,
      { owner: match[1], name: match[2] }
    );
    repo = data.repository;
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
  if (!repo) {
    throw new Error(`Repository ${text} not found (or the credential cannot see it)`);
  }
  return { id: repo.id, nameWithOwner: repo.nameWithOwner };
}

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const PROJECT_PROPS = {
  projectId: {
    type: "string",
    description: "Project node ID (PVT_...). Alternative to owner + projectNumber.",
  },
  owner: {
    type: "string",
    description: "Login of the user or organization that owns the project (with projectNumber)",
  },
  projectNumber: {
    type: "number",
    description: "Project number, as in the project URL (with owner)",
  },
} as const;

const ITEM_PROPS = {
  itemId: {
    type: "string",
    description:
      "Project item node ID (PVTI_...). Alternative to project + issue; the project is then read from the item.",
  },
  ...PROJECT_PROPS,
  issue: {
    type: "string",
    description:
      "Issue or pull request on the project, as owner/repo#123 or a URL. Needs the project (projectId, or owner + projectNumber; owner may be omitted when the number is unambiguous).",
  },
} as const;

const DRY_RUN_PROP = {
  dryRun: {
    type: "boolean",
    description:
      "Resolve everything and return the IDs and the mutation that would run, without running it",
  },
} as const;

const FIELDS_PROP_DESCRIPTION =
  'Field values as an object { "<field name or ID>": <value> }. Text: string. Number: number. Date: "yyyy-mm-dd". Single select: option name. Multi select: array of option names. Iteration: iteration title, "@current" or "@next". Names match case-insensitively.';

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

export const itemTools: ToolModule = [
  {
    definition: {
      name: "set_item_field_value",
      description:
        "Set one or more project field values on a project item, by field NAME: text, number, date (yyyy-mm-dd), single select by option name, multi select by option names, iteration by title (or @current / @next). Names match case-insensitively; an unknown field, option or iteration fails with the list of valid choices, before anything is written. Several fields are applied one after the other and reported per field. Title, assignees, labels, milestone and repository are properties of the issue, not project fields, and are rejected with a pointer to the right tool. To empty a field use clear_item_field_value.",
      inputSchema: {
        type: "object",
        properties: {
          ...ITEM_PROPS,
          field: { type: "string", description: "Field name or ID (single field form, with value)" },
          value: {
            description: "Value for `field` (see `fields` for the accepted forms)",
          },
          fields: { type: "object", description: FIELDS_PROP_DESCRIPTION },
          ...DRY_RUN_PROP,
        },
      },
    },
    handler: async (args, ctx) => {
      const entries = fieldEntries(args);
      if (entries.length === 0) {
        throw new Error(`Nothing to set: give field + value, or fields`);
      }
      const item = await resolveItem(ctx.graphql, args);
      const plans = planFieldValues(await loadFields(ctx.graphql, item.projectId), entries);

      if (args.dryRun === true) {
        return jsonResult({
          dryRun: true,
          item,
          wouldRun: plans.map((plan) => ({
            ...setMutation(item.projectId, item.itemId, plan),
            field: plan.field.name,
            dataType: plan.field.dataType,
            resolved: plan.resolved,
          })),
        });
      }

      const results = await applyFieldPlans(ctx.graphql, item.projectId, item.itemId, plans);
      assertAllApplied(results, "");
      return jsonResult({ success: true, itemId: item.itemId, projectId: item.projectId, results });
    },
  },
  {
    definition: {
      name: "clear_item_field_value",
      description:
        "Clear (empty) one or more project field values on a project item, by field name or ID. Works for text, number, date, single select, multi select and iteration fields. The API also clears Assignees, Labels and Milestone this way: that changes the underlying issue or pull request, not just the project.",
      inputSchema: {
        type: "object",
        properties: {
          ...ITEM_PROPS,
          field: { type: "string", description: "Field name or ID" },
          fields: {
            type: "array",
            items: { type: "string" },
            description: "Several field names or IDs",
          },
          ...DRY_RUN_PROP,
        },
      },
    },
    handler: async (args, ctx) => {
      const names: string[] = [];
      const single = str(args.field);
      if (single) names.push(single);
      if (Array.isArray(args.fields)) {
        for (const name of args.fields) {
          const text = str(name);
          if (!text) throw new Error(`Invalid field name in "fields": ${JSON.stringify(name)}`);
          names.push(text);
        }
      } else if (args.fields !== undefined && args.fields !== null) {
        throw new Error(`"fields" must be an array of field names`);
      }
      if (names.length === 0) throw new Error(`Nothing to clear: give field or fields`);

      const item = await resolveItem(ctx.graphql, args);
      const projectFields = await loadFields(ctx.graphql, item.projectId);
      const targets = [
        ...new Map(
          names.map((name) => {
            const field = findField(projectFields, name, CLEARABLE, "cleared");
            return [field.id, field] as const;
          })
        ).values(),
      ];
      const planned = targets.map((field) => ({
        field,
        mutation: {
          mutation: "clearProjectV2ItemFieldValue",
          input: { projectId: item.projectId, itemId: item.itemId, fieldId: field.id },
        } satisfies PlannedMutation,
      }));

      if (args.dryRun === true) {
        return jsonResult({
          dryRun: true,
          item,
          wouldRun: planned.map((p) => ({
            ...p.mutation,
            field: p.field.name,
            dataType: p.field.dataType,
          })),
        });
      }

      const results: FieldResult[] = [];
      for (const { field, mutation } of planned) {
        const base = { field: field.name, fieldId: field.id, dataType: field.dataType };
        try {
          await run(ctx.graphql, mutation);
          results.push({ ...base, ok: true });
        } catch (error) {
          results.push({ ...base, ok: false, error: message(error) });
        }
      }
      assertAllApplied(results, "");
      return jsonResult({ success: true, itemId: item.itemId, projectId: item.projectId, results });
    },
  },
  {
    definition: {
      name: "add_item_to_project",
      description:
        "Add an issue or pull request to a project by reference (owner/repo#123 or URL) or node ID, optionally setting field values in the same call. Adding something that is already on the project returns the existing item. Field names, options and iterations are checked before the item is added.",
      inputSchema: {
        type: "object",
        properties: {
          ...PROJECT_PROPS,
          issue: {
            type: "string",
            description: "Issue or pull request to add, as owner/repo#123 or a URL",
          },
          contentId: {
            type: "string",
            description: "Node ID of the issue or pull request (alternative to issue)",
          },
          fields: { type: "object", description: `Optional. ${FIELDS_PROP_DESCRIPTION}` },
          ...DRY_RUN_PROP,
        },
      },
    },
    handler: async (args, ctx) => {
      const issue = str(args.issue);
      let contentId = str(args.contentId);
      if (!issue && !contentId) {
        throw new Error(
          `What should be added? Give issue (owner/repo#123 or a URL) or contentId (node ID).`
        );
      }
      // Parse before any request, so a malformed reference costs nothing.
      const ref = issue ? parseIssueRef(issue) : undefined;
      const entries = fieldEntries(args);

      const projectId = await resolveProject(ctx.graphql, args);
      let content: Record<string, unknown> = { id: contentId };
      if (ref) {
        const found = await resolveIssueOrPullRequest(ctx.graphql, ref);
        if (contentId && contentId !== found.id) {
          throw new Error(`issue (${issue}) and contentId (${contentId}) are different things`);
        }
        contentId = found.id;
        content = {
          id: found.id,
          type: found.type,
          ref: `${found.owner}/${found.repo}#${found.number}`,
          title: found.title,
          url: found.url,
        };
      }
      const plans =
        entries.length > 0
          ? planFieldValues(await loadFields(ctx.graphql, projectId), entries)
          : [];
      const add: PlannedMutation = {
        mutation: "addProjectV2ItemById",
        input: { projectId, contentId },
      };

      if (args.dryRun === true) {
        return jsonResult({
          dryRun: true,
          projectId,
          content,
          wouldRun: [
            add,
            ...plans.map((plan) => ({
              ...setMutation(projectId, "<id of the added item>", plan),
              field: plan.field.name,
              dataType: plan.field.dataType,
              resolved: plan.resolved,
            })),
          ],
        });
      }

      const added = (await run(ctx.graphql, add)).item;
      const results = await applyFieldPlans(ctx.graphql, projectId, added.id, plans);
      assertAllApplied(results, `The item was added (itemId ${added.id}), but `);
      return jsonResult({
        success: true,
        itemId: added.id,
        projectId,
        type: added.type,
        isArchived: added.isArchived,
        content,
        fields: results,
      });
    },
  },
  {
    definition: {
      name: "archive_item",
      description:
        "Archive a project item. It leaves the views but keeps its field values, and can be restored with unarchive_item.",
      inputSchema: { type: "object", properties: { ...ITEM_PROPS, ...DRY_RUN_PROP } },
    },
    handler: async (args, ctx) => {
      const item = await resolveItem(ctx.graphql, args);
      const planned: PlannedMutation = {
        mutation: "archiveProjectV2Item",
        input: { projectId: item.projectId, itemId: item.itemId },
      };
      if (args.dryRun === true) return jsonResult({ dryRun: true, item, wouldRun: planned });
      const result = await run(ctx.graphql, planned);
      // GitHub answers with a null payload and no error when the item is
      // already in the requested state (seen live).
      if (!result?.item) {
        const current = await loadItem(ctx.graphql, item.itemId);
        return jsonResult({
          success: current.isArchived === true,
          changed: false,
          itemId: item.itemId,
          projectId: item.projectId,
          isArchived: current.isArchived,
          message: "The item was already archived; nothing changed.",
        });
      }
      return jsonResult({
        success: true,
        changed: true,
        itemId: result.item.id,
        projectId: item.projectId,
        isArchived: result.item.isArchived,
      });
    },
  },
  {
    definition: {
      name: "unarchive_item",
      description: "Restore an archived project item to the project.",
      inputSchema: { type: "object", properties: { ...ITEM_PROPS, ...DRY_RUN_PROP } },
    },
    handler: async (args, ctx) => {
      const item = await resolveItem(ctx.graphql, args);
      const planned: PlannedMutation = {
        mutation: "unarchiveProjectV2Item",
        input: { projectId: item.projectId, itemId: item.itemId },
      };
      if (args.dryRun === true) return jsonResult({ dryRun: true, item, wouldRun: planned });
      const result = await run(ctx.graphql, planned);
      // GitHub answers with a null payload and no error when the item is
      // already in the requested state (seen live).
      if (!result?.item) {
        const current = await loadItem(ctx.graphql, item.itemId);
        return jsonResult({
          success: current.isArchived === false,
          changed: false,
          itemId: item.itemId,
          projectId: item.projectId,
          isArchived: current.isArchived,
          message: "The item was already not archived; nothing changed.",
        });
      }
      return jsonResult({
        success: true,
        changed: true,
        itemId: result.item.id,
        projectId: item.projectId,
        isArchived: result.item.isArchived,
      });
    },
  },
  {
    definition: {
      name: "delete_item",
      description:
        "DESTRUCTIVE. Remove an item from a project. Its field values on that project are lost; for an issue or pull request the issue itself is untouched, but a DRAFT issue exists only in the project and is deleted for good. Requires confirm: true; without it (or with dryRun) nothing is deleted and the call returns a description of what would be. Consider archive_item, which can be undone.",
      inputSchema: {
        type: "object",
        properties: {
          ...ITEM_PROPS,
          confirm: {
            type: "boolean",
            description: "Must be true to actually delete",
          },
          ...DRY_RUN_PROP,
        },
      },
    },
    handler: async (args, ctx) => {
      const item = await resolveItem(ctx.graphql, args, { detail: true });
      const planned: PlannedMutation = {
        mutation: "deleteProjectV2Item",
        input: { projectId: item.projectId, itemId: item.itemId },
      };
      const consequence =
        item.type === "DRAFT_ISSUE"
          ? "The draft issue exists only in this project: it would be deleted permanently."
          : "The item and its field values on this project would be removed; the issue or pull request itself stays.";

      if (args.dryRun === true || args.confirm !== true) {
        return jsonResult({
          deleted: false,
          dryRun: args.dryRun === true,
          message:
            args.dryRun === true
              ? "Dry run: nothing was deleted."
              : "Nothing was deleted. Call again with confirm: true to delete this item.",
          wouldDelete: item,
          consequence,
          wouldRun: planned,
        });
      }

      const result = await run(ctx.graphql, planned);
      return jsonResult({
        deleted: true,
        deletedItemId: result.deletedItemId,
        projectId: item.projectId,
        item,
      });
    },
  },
  {
    definition: {
      name: "move_item",
      description:
        "Reposition a project item: directly after another item (afterId or afterIssue), or to the top when neither is given. The position is PROJECT-GLOBAL: it is the item's rank in the project's manual order, shared by every view, and it shows only in views without a sort. It does not move an item between board columns: that is the Status (or other grouping) field, set with set_item_field_value.",
      inputSchema: {
        type: "object",
        properties: {
          ...ITEM_PROPS,
          afterId: {
            type: "string",
            description: "Item node ID (PVTI_...) to place this item after",
          },
          afterIssue: {
            type: "string",
            description:
              "Issue or pull request on the same project (owner/repo#123 or URL) to place this item after",
          },
          ...DRY_RUN_PROP,
        },
      },
    },
    handler: async (args, ctx) => {
      const item = await resolveItem(ctx.graphql, args);
      let afterId = str(args.afterId);
      const afterIssue = str(args.afterIssue);
      if (afterId && afterIssue) {
        throw new Error(`Give afterId or afterIssue, not both`);
      }
      if (afterIssue) {
        afterId = (await resolveProjectItem(ctx.graphql, { projectId: item.projectId }, afterIssue))
          .itemId;
      }
      if (afterId === item.itemId) {
        throw new Error(`An item cannot be placed after itself`);
      }
      const planned: PlannedMutation = {
        mutation: "updateProjectV2ItemPosition",
        input: afterId
          ? { projectId: item.projectId, itemId: item.itemId, afterId }
          : { projectId: item.projectId, itemId: item.itemId },
      };
      const position = afterId ? `after ${afterId}` : "top";
      if (args.dryRun === true) {
        return jsonResult({ dryRun: true, item, position, wouldRun: planned });
      }
      await run(ctx.graphql, planned);
      return jsonResult({
        success: true,
        itemId: item.itemId,
        projectId: item.projectId,
        position,
      });
    },
  },
  {
    definition: {
      name: "create_draft_issue",
      description:
        "Create a draft issue in a project (a card that lives only in the project until converted with convert_draft_to_issue), optionally with assignees and field values.",
      inputSchema: {
        type: "object",
        properties: {
          ...PROJECT_PROPS,
          title: { type: "string", description: "Draft title" },
          body: { type: "string", description: "Draft body (markdown)" },
          assignees: {
            type: "array",
            items: { type: "string" },
            description: "User logins to assign",
          },
          fields: { type: "object", description: `Optional. ${FIELDS_PROP_DESCRIPTION}` },
          ...DRY_RUN_PROP,
        },
        required: ["title"],
      },
    },
    handler: async (args, ctx) => {
      const title = str(args.title);
      if (!title) throw new Error(`Missing required parameter: title`);
      const entries = fieldEntries(args);

      const projectId = await resolveProject(ctx.graphql, args);
      const input: Record<string, unknown> = { projectId, title };
      if (typeof args.body === "string") input.body = args.body;
      if (args.assignees !== undefined && args.assignees !== null) {
        input.assigneeIds = await resolveAssigneeIds(ctx.graphql, args.assignees);
      }
      const plans =
        entries.length > 0
          ? planFieldValues(await loadFields(ctx.graphql, projectId), entries)
          : [];
      const create: PlannedMutation = { mutation: "addProjectV2DraftIssue", input };

      if (args.dryRun === true) {
        return jsonResult({
          dryRun: true,
          projectId,
          wouldRun: [
            create,
            ...plans.map((plan) => ({
              ...setMutation(projectId, "<id of the new item>", plan),
              field: plan.field.name,
              dataType: plan.field.dataType,
              resolved: plan.resolved,
            })),
          ],
        });
      }

      const created = (await run(ctx.graphql, create)).projectItem;
      const results = await applyFieldPlans(ctx.graphql, projectId, created.id, plans);
      assertAllApplied(results, `The draft was created (itemId ${created.id}), but `);
      return jsonResult({
        success: true,
        itemId: created.id,
        draftIssueId: created.content?.id,
        projectId,
        title: created.content?.title ?? title,
        fields: results,
      });
    },
  },
  {
    definition: {
      name: "update_draft_issue",
      description:
        "Update the title, body and / or assignees of a draft issue. Accepts the project item ID (PVTI_...) or the draft issue's own ID (DI_...): the API wants the latter, and it is looked up from the item when the item ID is given. `assignees` replaces the whole list.",
      inputSchema: {
        type: "object",
        properties: {
          itemId: {
            type: "string",
            description: "Project item node ID of the draft (PVTI_...); a DI_... ID is accepted too",
          },
          draftIssueId: {
            type: "string",
            description: "Draft issue content node ID (DI_...), alternative to itemId",
          },
          title: { type: "string", description: "New title" },
          body: { type: "string", description: "New body (markdown)" },
          assignees: {
            type: "array",
            items: { type: "string" },
            description: "User logins; replaces the current assignees",
          },
          ...DRY_RUN_PROP,
        },
      },
    },
    handler: async (args, ctx) => {
      const id = str(args.draftIssueId) ?? str(args.itemId);
      if (!id) throw new Error(`Which draft? Give itemId (PVTI_...) or draftIssueId (DI_...).`);
      const changes: Record<string, unknown> = {};
      if (typeof args.title === "string") {
        if (args.title.trim() === "") throw new Error(`title cannot be empty`);
        changes.title = args.title;
      }
      if (typeof args.body === "string") changes.body = args.body;
      if (
        Object.keys(changes).length === 0 &&
        (args.assignees === undefined || args.assignees === null)
      ) {
        throw new Error(`Nothing to update: give title, body or assignees`);
      }

      const draft = await resolveDraft(ctx.graphql, id);
      if (args.assignees !== undefined && args.assignees !== null) {
        changes.assigneeIds = await resolveAssigneeIds(ctx.graphql, args.assignees);
      }
      const planned: PlannedMutation = {
        mutation: "updateProjectV2DraftIssue",
        input: { draftIssueId: draft.draftIssueId, ...changes },
      };
      if (args.dryRun === true) return jsonResult({ dryRun: true, draft, wouldRun: planned });

      const updated = (await run(ctx.graphql, planned)).draftIssue;
      return jsonResult({
        success: true,
        draftIssueId: updated.id,
        itemId: draft.itemId,
        title: updated.title,
        body: updated.body,
        assignees: (updated.assignees?.nodes ?? []).map((u: any) => u.login),
      });
    },
  },
  {
    definition: {
      name: "convert_draft_to_issue",
      description:
        "Convert a draft issue on a project into a real issue in a repository. The item stays on the project with its field values. This cannot be undone.",
      inputSchema: {
        type: "object",
        properties: {
          itemId: {
            type: "string",
            description: "Project item node ID of the draft (PVTI_...); a DI_... ID is accepted too",
          },
          draftIssueId: {
            type: "string",
            description: "Draft issue content node ID (DI_...), alternative to itemId",
          },
          repository: {
            type: "string",
            description: "Repository to create the issue in, as owner/repo",
          },
          ...DRY_RUN_PROP,
        },
        required: ["repository"],
      },
    },
    handler: async (args, ctx) => {
      const id = str(args.itemId) ?? str(args.draftIssueId);
      if (!id) throw new Error(`Which draft? Give itemId (PVTI_...) or draftIssueId (DI_...).`);
      if (!str(args.repository)) {
        throw new Error(`Missing required parameter: repository (owner/repo)`);
      }
      const draft = await resolveDraft(ctx.graphql, id);
      if (!draft.itemId) {
        throw new Error(
          `Draft issue ${draft.draftIssueId} is on ${draft.itemCount} project items; pass the itemId (PVTI_...) of the one to convert`
        );
      }
      const repository = await resolveRepository(ctx.graphql, args.repository);
      const planned: PlannedMutation = {
        mutation: "convertProjectV2DraftIssueItemToIssue",
        input: { itemId: draft.itemId, repositoryId: repository.id },
      };
      if (args.dryRun === true) {
        return jsonResult({ dryRun: true, draft, repository, wouldRun: planned });
      }

      const item = (await run(ctx.graphql, planned)).item;
      return jsonResult({
        success: true,
        itemId: item.id,
        type: item.type,
        repository: repository.nameWithOwner,
        issue: item.content ?? null,
      });
    },
  },
];

// ---------------------------------------------------------------------------
// Draft issues
// ---------------------------------------------------------------------------

interface DraftInfo {
  /** The DraftIssue content node: what `updateProjectV2DraftIssue` takes. */
  draftIssueId: string;
  /** The project item: what `convertProjectV2DraftIssueItemToIssue` takes. Absent when ambiguous. */
  itemId?: string;
  projectId?: string;
  title?: string;
  /** Number of project items the draft is on (only when resolved from a DI_ ID). */
  itemCount?: number;
}

/** Resolve a draft from either its project item ID or its DraftIssue ID. */
async function resolveDraft(gql: GraphQLFn, id: string): Promise<DraftInfo> {
  const data = await gql<any>(NODE_QUERY, { id });
  const node = data.node;
  if (!node) throw new Error(`No node with the ID "${id}"`);

  if (node.__typename === "DraftIssue") {
    const items: any[] = node.projectV2Items?.nodes?.filter(Boolean) ?? [];
    const only = items.length === 1 ? items[0] : undefined;
    return {
      draftIssueId: node.id,
      itemId: only?.id,
      projectId: only?.project?.id,
      title: node.title,
      itemCount: items.length,
    };
  }

  if (node.__typename === "ProjectV2Item") {
    if (node.type !== "DRAFT_ISSUE" || !node.content?.id) {
      const what =
        node.type === "ISSUE"
          ? "an issue"
          : node.type === "PULL_REQUEST"
            ? "a pull request"
            : `of type ${node.type}`;
      throw new Error(
        `Item ${id} is ${what}, not a draft issue${
          node.content?.url ? ` (${node.content.url})` : ""
        }. Only drafts can be edited or converted here.`
      );
    }
    return {
      draftIssueId: node.content.id,
      itemId: node.id,
      projectId: node.project?.id,
      title: node.content.title,
    };
  }

  throw new Error(
    `"${id}" is a ${node.__typename}, not a draft issue (DI_...) or a project item (PVTI_...)`
  );
}
