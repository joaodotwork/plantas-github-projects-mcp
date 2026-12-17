import fs from "fs";
import path from "path";
import { snapshotDir } from "./iteration-snapshots.js";
import type { GraphQLFn } from "../lib/graphql.js";
import { paginateQuery } from "../lib/paginate.js";
import { resolveProjectId } from "../lib/resolve.js";
import { jsonResult } from "../lib/result.js";
import { readItemFieldValues, verifyAndRetry } from "../lib/verify-restore.js";
import type { ToolModule } from "./registry.js";

/**
 * Field administration for ProjectsV2: create, update (rename, edit select
 * options) and delete custom fields.
 *
 * Every mutation name and input field used here was checked against the live
 * schema by introspection (2026-12). The relevant shapes:
 *
 *   CreateProjectV2FieldInput { projectId: ID!, dataType: ProjectV2CustomFieldType!, name: String!,
 *     singleSelectOptions, multiSelectOptions, iterationConfiguration }
 *   UpdateProjectV2FieldInput { fieldId: ID!, name, singleSelectOptions, multiSelectOptions,
 *     iterationConfiguration }   ("provided values overwrite existing options")
 *   DeleteProjectV2FieldInput { fieldId: ID! }
 *   ProjectV2SingleSelectFieldOptionInput / ProjectV2MultiSelectFieldOptionInput
 *     { id: String, name: String!, color: ProjectV2SingleSelectFieldOptionColor!, description: String! }
 *   ProjectV2CustomFieldType = TEXT | SINGLE_SELECT | MULTI_SELECT | NUMBER | DATE | ITERATION
 *
 * The option input's `id` is documented by the schema as "Include this to
 * preserve the option's identity during updates, preventing item field values
 * from being cleared." `update_project_field` always sends it for existing
 * options, and still does not trust it: item values are snapshotted to disk
 * before the mutation, re-read after it, and any that went missing are put back.
 */

// ---------------------------------------------------------------------------
// Addressing a project and a field
// ---------------------------------------------------------------------------

/** JSON-schema properties shared by every tool that addresses a project. */
export const PROJECT_REF_PROPERTIES = {
  projectId: {
    type: "string",
    description:
      "Project node ID (PVT_...). Give this, or owner + projectNumber.",
  },
  owner: {
    type: "string",
    description:
      "Login of the user or organization that owns the project. Used with projectNumber.",
  },
  projectNumber: {
    type: "number",
    description: "Project number, as in the project URL. Used with owner.",
  },
} as const;

/** Project node ID from `projectId`, or from `owner` + `projectNumber`. */
export async function resolveProjectRef(
  gql: GraphQLFn,
  args: Record<string, unknown>,
): Promise<string> {
  if (typeof args.projectId === "string" && args.projectId.trim() !== "") {
    return args.projectId.trim();
  }
  const number = Number(args.projectNumber);
  if (
    typeof args.owner === "string" &&
    args.owner.trim() !== "" &&
    args.projectNumber != null &&
    Number.isInteger(number) &&
    number > 0
  ) {
    return resolveProjectId(gql, args.owner.trim(), number);
  }
  throw new Error(
    "Cannot identify the project: pass projectId, or owner + projectNumber.",
  );
}

export const OPTION_COLORS = [
  "GRAY",
  "BLUE",
  "GREEN",
  "YELLOW",
  "ORANGE",
  "RED",
  "PINK",
  "PURPLE",
] as const;
export type OptionColor = (typeof OPTION_COLORS)[number];

export interface FieldOption {
  id: string;
  name: string;
  color: string;
  description: string;
}

export interface ProjectField {
  id: string;
  name: string;
  dataType: string;
  /** Present for SINGLE_SELECT and MULTI_SELECT fields only. */
  options?: FieldOption[];
}

/** Selection for a `ProjectV2FieldConfiguration`, covering all four concrete types. */
const FIELD_SELECTION = `
  __typename
  ... on ProjectV2Field { id name dataType }
  ... on ProjectV2IterationField { id name dataType }
  ... on ProjectV2SingleSelectField { id name dataType options { id name color description } }
  ... on ProjectV2MultiSelectField { id name dataType multiSelectOptions { id name color description } }`;

function normalizeField(node: any): ProjectField {
  const options = node.options ?? node.multiSelectOptions;
  return {
    id: node.id,
    name: node.name,
    dataType: node.dataType,
    ...(Array.isArray(options)
      ? {
          options: options.map((o: any) => ({
            id: o.id,
            name: o.name,
            color: o.color,
            description: o.description ?? "",
          })),
        }
      : {}),
  };
}

export interface ProjectWithFields {
  id: string;
  title: string;
  number: number;
  url: string;
  fields: ProjectField[];
}

/**
 * A project's fields. Unpaginated on purpose: a project holds at most 50
 * fields, system fields included, so `first: 100` cannot truncate.
 */
export async function loadProjectFields(
  gql: GraphQLFn,
  projectId: string,
): Promise<ProjectWithFields> {
  const result = await gql<any>(
    `
    query($projectId: ID!) {
      node(id: $projectId) {
        ... on ProjectV2 {
          id
          title
          number
          url
          fields(first: 100) {
            nodes {${FIELD_SELECTION}
            }
          }
        }
      }
    }
  `,
    { projectId },
  );
  const project = result?.node;
  if (!project?.fields) {
    throw new Error(
      `No project with the ID "${projectId}" (or the credential cannot see it)`,
    );
  }
  return {
    id: project.id,
    title: project.title,
    number: project.number,
    url: project.url,
    fields: (project.fields.nodes ?? [])
      .filter((n: any) => n?.id)
      .map(normalizeField),
  };
}

/** Pick a field by `fieldId`, or by `fieldName` (exact, then case-insensitive if unambiguous). */
export function findField(
  fields: ProjectField[],
  args: Record<string, unknown>,
): ProjectField {
  const fieldId = typeof args.fieldId === "string" ? args.fieldId.trim() : "";
  const fieldName = typeof args.fieldName === "string" ? args.fieldName.trim() : "";
  if (!fieldId && !fieldName) {
    throw new Error("Cannot identify the field: pass fieldId or fieldName.");
  }

  if (fieldId) {
    const byId = fields.find((f) => f.id === fieldId);
    if (!byId) throw new Error(`Field ${fieldId} not found in the project`);
    return byId;
  }

  const exact = fields.filter((f) => f.name === fieldName);
  const matches =
    exact.length > 0
      ? exact
      : fields.filter((f) => f.name.toLowerCase() === fieldName.toLowerCase());
  if (matches.length === 1) return matches[0];
  const names = fields.map((f) => `'${f.name}'`).join(", ");
  throw new Error(
    matches.length === 0
      ? `No field named '${fieldName}' in the project. Fields: ${names}`
      : `More than one field matches '${fieldName}'; pass fieldId instead.`,
  );
}

const FIELD_REF_PROPERTIES = {
  fieldId: {
    type: "string",
    description: "Field node ID. Give this, or fieldName.",
  },
  fieldName: {
    type: "string",
    description: "Field name as shown on the project (e.g. 'Status').",
  },
} as const;

function isSelect(dataType: string): boolean {
  return dataType === "SINGLE_SELECT" || dataType === "MULTI_SELECT";
}

function optionsInputKey(dataType: string): "singleSelectOptions" | "multiSelectOptions" {
  return dataType === "MULTI_SELECT" ? "multiSelectOptions" : "singleSelectOptions";
}

function parseColor(value: unknown, where: string): OptionColor | undefined {
  if (value == null || value === "") return undefined;
  const color = String(value).trim().toUpperCase();
  if (!(OPTION_COLORS as readonly string[]).includes(color)) {
    throw new Error(
      `Invalid color '${value}' for ${where}. Use one of: ${OPTION_COLORS.join(", ")}`,
    );
  }
  return color as OptionColor;
}

// ---------------------------------------------------------------------------
// Planning option changes (pure)
// ---------------------------------------------------------------------------

export interface OptionChanges {
  /** New options, appended after the existing ones unless `order` places them. */
  add?: Array<{ name: string; color?: string; description?: string }>;
  /** Edits to existing options; `option` is the current name or the option ID. */
  update?: Array<{
    option: string;
    name?: string;
    color?: string;
    description?: string;
  }>;
  /** Options to remove, by current name or option ID. */
  remove?: string[];
  /** Final order, by name (after renames) or option ID. Unlisted options follow, in their current order. */
  order?: string[];
}

export interface OptionInput {
  /** Absent for a new option. */
  id?: string;
  name: string;
  color: string;
  description: string;
}

interface ValueChange {
  from: string;
  to: string;
}

export interface OptionPlan {
  /** Existing options sent back unchanged (their position may still change). */
  kept: Array<{ id: string; name: string }>;
  renamed: Array<{
    id: string;
    from: string;
    to: string;
    color?: ValueChange;
    description?: ValueChange;
  }>;
  /** Existing options whose color or description changes but whose name does not. */
  updated: Array<{
    id: string;
    name: string;
    color?: ValueChange;
    description?: ValueChange;
  }>;
  added: Array<{ name: string; color: string; description: string }>;
  removed: Array<{ id: string; name: string }>;
  reordered: boolean;
  orderBefore: string[];
  orderAfter: string[];
  /** The full list to send as `singleSelectOptions` / `multiSelectOptions`. */
  options: OptionInput[];
  /** Old option ID -> name after the change. Removed options are absent. */
  finalNameByOldId: Map<string, string>;
  hasChanges: boolean;
}

function resolveOption<T extends { id?: string; name: string }>(
  list: T[],
  ref: unknown,
  what: string,
): T {
  const text = typeof ref === "string" ? ref.trim() : "";
  if (!text) throw new Error(`${what}: an option name or ID is required`);
  const byId = list.find((o) => o.id === text);
  if (byId) return byId;
  const exact = list.filter((o) => o.name === text);
  const matches =
    exact.length > 0
      ? exact
      : list.filter((o) => o.name.toLowerCase() === text.toLowerCase());
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new Error(
      `${what}: more than one option is named '${text}'; use the option ID instead`,
    );
  }
  throw new Error(
    `${what}: no option '${text}'. Options: ${list.map((o) => `'${o.name}'`).join(", ")}`,
  );
}

/**
 * Work out the option list to send and what it changes. Throws on anything
 * ambiguous: unknown or doubly-matched options, an option both removed and
 * updated, duplicate names in the result, or a result with no options (the
 * API ignores an empty list, so "remove everything" would silently do nothing).
 */
export function planOptionChanges(
  current: FieldOption[],
  changes: OptionChanges,
): OptionPlan {
  interface Working extends OptionInput {
    original?: FieldOption;
  }

  const removedIds = new Set<string>();
  const removed: OptionPlan["removed"] = [];
  for (const ref of changes.remove ?? []) {
    const option = resolveOption(current, ref, "removeOptions");
    if (removedIds.has(option.id)) continue;
    removedIds.add(option.id);
    removed.push({ id: option.id, name: option.name });
  }

  let working: Working[] = current
    .filter((o) => !removedIds.has(o.id))
    .map((o) => ({ ...o, original: o }));

  const updatedIds = new Set<string>();
  for (const edit of changes.update ?? []) {
    const original = resolveOption(current, edit?.option, "updateOptions");
    if (removedIds.has(original.id)) {
      throw new Error(
        `Option '${original.name}' is in both removeOptions and updateOptions`,
      );
    }
    if (updatedIds.has(original.id)) {
      throw new Error(`Option '${original.name}' appears twice in updateOptions`);
    }
    updatedIds.add(original.id);
    const target = working.find((o) => o.id === original.id)!;
    if (edit.name != null) {
      const name = String(edit.name).trim();
      if (!name) throw new Error(`updateOptions: empty new name for '${original.name}'`);
      target.name = name;
    }
    const color = parseColor(edit.color, `option '${original.name}'`);
    if (color) target.color = color;
    if (edit.description != null) target.description = String(edit.description);
  }

  const added: OptionPlan["added"] = [];
  for (const option of changes.add ?? []) {
    const name = typeof option?.name === "string" ? option.name.trim() : "";
    if (!name) throw new Error("addOptions: every option needs a name");
    const entry = {
      name,
      color: parseColor(option.color, `option '${name}'`) ?? "GRAY",
      description: option.description != null ? String(option.description) : "",
    };
    added.push(entry);
    working.push({ ...entry });
  }

  // Before ordering, so an order entry can only ever match one option by name.
  const seen = new Set<string>();
  const duplicated = new Set<string>();
  for (const option of working) {
    if (seen.has(option.name)) duplicated.add(option.name);
    seen.add(option.name);
  }
  if (duplicated.size > 0) {
    throw new Error(
      `Option names must be unique, but this call would leave duplicates: ${[...duplicated]
        .map((n) => `'${n}'`)
        .join(", ")}. Item values are restored by option name, so duplicates could put items on the wrong option.`,
    );
  }
  if (working.length === 0) {
    throw new Error(
      "A select field needs at least one option; the API ignores an empty option list, so removing every option would silently change nothing.",
    );
  }

  const unorderedNames = working.map((o) => o.name);
  if (changes.order && changes.order.length > 0) {
    const first: Working[] = [];
    for (const ref of changes.order) {
      const option = resolveOption(working, ref, "optionOrder");
      if (first.includes(option)) {
        throw new Error(`optionOrder lists '${option.name}' more than once`);
      }
      first.push(option);
    }
    working = [...first, ...working.filter((o) => !first.includes(o))];
  }

  const kept: OptionPlan["kept"] = [];
  const renamed: OptionPlan["renamed"] = [];
  const updated: OptionPlan["updated"] = [];
  const finalNameByOldId = new Map<string, string>();
  // Classified in the field's current order, which is what a reader compares against.
  for (const original of current) {
    const option = working.find((o) => o.original === original);
    if (!option) continue;
    finalNameByOldId.set(original.id, option.name);
    const color =
      option.color !== original.color
        ? { color: { from: original.color, to: option.color } }
        : {};
    const description =
      option.description !== original.description
        ? { description: { from: original.description, to: option.description } }
        : {};
    if (option.name !== original.name) {
      renamed.push({
        id: original.id,
        from: original.name,
        to: option.name,
        ...color,
        ...description,
      });
    } else if ("color" in color || "description" in description) {
      updated.push({ id: original.id, name: original.name, ...color, ...description });
    } else {
      kept.push({ id: original.id, name: original.name });
    }
  }

  const orderAfter = working.map((o) => o.name);
  const reordered = orderAfter.some((name, i) => name !== unorderedNames[i]);

  return {
    kept,
    renamed,
    updated,
    added,
    removed,
    reordered,
    orderBefore: current.map((o) => o.name),
    orderAfter,
    options: working.map((o) => ({
      ...(o.id ? { id: o.id } : {}),
      name: o.name,
      color: o.color,
      description: o.description,
    })),
    finalNameByOldId,
    hasChanges:
      renamed.length + updated.length + added.length + removed.length > 0 || reordered,
  };
}

// ---------------------------------------------------------------------------
// Item values: snapshot, compare, restore
// ---------------------------------------------------------------------------

/** One item's value for a select field. A single-select value has exactly one entry. */
export interface OptionAssignment {
  itemId: string;
  /** Human-readable label, for diagnostics only. */
  label: string;
  optionIds: string[];
  optionNames: string[];
}

/** GitHub caps a project at 50,000 items; above this the snapshot would be incomplete. */
const MAX_SNAPSHOT_ITEMS = 100_000;

const ITEM_VALUES_QUERY = `
  query($projectId: ID!, $fieldName: String!, $first: Int!, $after: String) {
    node(id: $projectId) {
      ... on ProjectV2 {
        items(first: $first, after: $after, archivedStates: [ARCHIVED, NOT_ARCHIVED]) {
          pageInfo { hasNextPage endCursor }
          nodes {
            id
            content {
              __typename
              ... on Issue { number }
              ... on PullRequest { number }
              ... on DraftIssue { title }
            }
            fieldValueByName(name: $fieldName) {
              __typename
              ... on ProjectV2ItemFieldSingleSelectValue { name optionId }
              ... on ProjectV2ItemFieldMultiSelectValue { options { id name } }
            }
          }
        }
      }
    }
  }`;

function itemLabel(node: any): string {
  const content = node.content ?? {};
  return content.number != null
    ? `${content.__typename} #${content.number}`
    : (content.title ?? node.id);
}

async function readItems(
  gql: GraphQLFn,
  projectId: string,
  fieldName: string,
): Promise<any[]> {
  const { nodes, truncated } = await paginateQuery<any>(
    gql,
    ITEM_VALUES_QUERY,
    { projectId, fieldName },
    (data) => data?.node?.items,
    { maxItems: MAX_SNAPSHOT_ITEMS },
  );
  if (truncated) {
    throw new Error(
      `The project has more than ${MAX_SNAPSHOT_ITEMS} items; refusing to work from an incomplete read.`,
    );
  }
  return nodes;
}

/** The option(s) in a select field value as the API returns it; none for no value. */
function valueOptions(value: any): Array<{ id: string; name: string }> {
  if (!value) return [];
  if (Array.isArray(value.options)) return value.options;
  return value.name != null || value.optionId != null
    ? [{ id: value.optionId, name: value.name }]
    : [];
}

/**
 * Every item's value for a select field, archived items included. Items with
 * no value are left out.
 */
export async function snapshotOptionValues(
  gql: GraphQLFn,
  projectId: string,
  fieldName: string,
): Promise<OptionAssignment[]> {
  const out: OptionAssignment[] = [];
  for (const node of await readItems(gql, projectId, fieldName)) {
    const options = valueOptions(node.fieldValueByName);
    if (options.length === 0) continue;
    out.push({
      itemId: node.id,
      label: itemLabel(node),
      optionIds: options.map((o) => o.id),
      optionNames: options.map((o) => o.name),
    });
  }
  return out;
}

/** How many items have any value for a field, whatever its type. */
async function countItemsWithValue(
  gql: GraphQLFn,
  projectId: string,
  fieldName: string,
): Promise<{ itemsWithValue: number; itemsTotal: number }> {
  const nodes = await readItems(gql, projectId, fieldName);
  return {
    itemsWithValue: nodes.filter((n) => n.fieldValueByName != null).length,
    itemsTotal: nodes.length,
  };
}

export type CountsByOption = Record<string, number>;

function countByOption(entries: Array<{ optionNames: string[] }>): CountsByOption {
  const counts: CountsByOption = {};
  for (const entry of entries) {
    for (const name of entry.optionNames) counts[name] = (counts[name] ?? 0) + 1;
  }
  return counts;
}

/** An entry to (re)apply: the option names an item should hold. */
export interface OptionValueEntry {
  itemId: string;
  label: string;
  optionNames: string[];
  /** Names as they were before the change, when a rename or removal altered them. */
  originalOptionNames?: string[];
  /** Why the value could not be applied. Only on entries reported as failed. */
  reason?: string;
}

const SET_ITEM_VALUE_MUTATION = `
  mutation($input: UpdateProjectV2ItemFieldValueInput!) {
    updateProjectV2ItemFieldValue(input: $input) { projectV2Item { id } }
  }`;

const UNARCHIVE_ITEM_MUTATION = `
  mutation($input: UnarchiveProjectV2ItemInput!) {
    unarchiveProjectV2Item(input: $input) { item { id } }
  }`;

const ARCHIVE_ITEM_MUTATION = `
  mutation($input: ArchiveProjectV2ItemInput!) {
    archiveProjectV2Item(input: $input) { item { id } }
  }`;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Set select values on items, mapping option names to the field's current option IDs.
 *
 * GitHub refuses `updateProjectV2ItemFieldValue` on an archived item ("The item
 * is archived and cannot be updated", seen live), so such an item is
 * unarchived, set and archived again. `rearchived` counts those.
 *
 * The writes are then verified: the items are read back, and any whose value
 * is not in place is written again (see src/lib/verify-restore.ts). `restored`
 * counts accepted writes the read did not contradict, `verified` those it
 * confirmed, `retried` those that needed another write; an item still without
 * its value after the retries is in `failed`.
 */
export async function applyOptionValues(
  gql: GraphQLFn,
  target: {
    projectId: string;
    fieldId: string;
    /** The field's current name: the verifying read addresses the field by name. */
    fieldName: string;
    dataType: string;
    /** Named in the reason of an entry that is still missing. */
    snapshotPath?: string;
  },
  entries: OptionValueEntry[],
  currentOptions: Array<{ id: string; name: string }>,
): Promise<{
  restored: number;
  verified: number;
  retried: number;
  rearchived: number;
  failed: OptionValueEntry[];
  byOption: CountsByOption;
  unverified?: number;
  verificationError?: string;
}> {
  const idByName = new Map(currentOptions.map((o) => [o.name, o.id]));
  const failed: OptionValueEntry[] = [];
  const written: OptionValueEntry[] = [];
  const rearchivedItems = new Set<string>();

  /** One write. Returns null when the value was set, otherwise why it was not. */
  const write = async (entry: OptionValueEntry): Promise<string | null> => {
    const ids = entry.optionNames.map((name) => idByName.get(name));
    if (ids.length === 0 || ids.some((id) => !id)) {
      const missing = entry.optionNames.filter((name) => !idByName.has(name));
      return missing.length > 0
        ? `The field no longer has the option${missing.length === 1 ? "" : "s"} ${missing.map((n) => `'${n}'`).join(", ")}`
        : "No option recorded for this item";
    }
    const value =
      target.dataType === "MULTI_SELECT"
        ? { multiSelectOptionIds: ids }
        : { singleSelectOptionId: ids[0] };
    const itemRef = { projectId: target.projectId, itemId: entry.itemId };
    const setValue = () =>
      gql<any>(SET_ITEM_VALUE_MUTATION, {
        input: { ...itemRef, fieldId: target.fieldId, value },
      });

    try {
      await setValue();
      return null;
    } catch (error) {
      const reason = errorText(error);
      if (!/archived/i.test(reason)) return reason;
    }

    // Archived item: take it out of the archive for the length of one write.
    try {
      await gql<any>(UNARCHIVE_ITEM_MUTATION, { input: itemRef });
    } catch (error) {
      return `The item is archived and could not be unarchived: ${errorText(error)}`;
    }
    let setError: string | null = null;
    try {
      await setValue();
    } catch (error) {
      setError = errorText(error);
    }
    try {
      await gql<any>(ARCHIVE_ITEM_MUTATION, { input: itemRef });
    } catch (error) {
      return `${setError ? `The value was not set (${setError})` : "The value was set"}, but the item was unarchived for it and could not be archived again: ${errorText(error)}`;
    }
    if (setError) return setError;
    rearchivedItems.add(entry.itemId);
    return null;
  };

  for (const entry of entries) {
    const reason = await write(entry);
    if (reason === null) written.push(entry);
    else failed.push({ ...entry, reason });
  }

  const outcome = await verifyAndRetry<OptionValueEntry, any>({
    entries: written,
    read: (itemIds) =>
      readItemFieldValues(
        gql,
        itemIds,
        target.fieldName,
        `__typename
              ... on ProjectV2ItemFieldSingleSelectValue { name optionId }
              ... on ProjectV2ItemFieldMultiSelectValue { options { id name } }`,
      ),
    matches: (entry, current) => sameNames(valueOptions(current).map((o) => o.name), entry.optionNames),
    rewrite: async (entry) => {
      const reason = await write(entry);
      if (reason !== null) throw new Error(reason);
    },
    recovery: target.snapshotPath
      ? `Run restore_field_snapshot with ${target.snapshotPath}`
      : undefined,
  });
  for (const { entry, reason } of outcome.missing) failed.push({ ...entry, reason });

  const restored = [...outcome.verified, ...outcome.unverified];
  return {
    restored: restored.length,
    verified: outcome.verified.length,
    retried: outcome.retried.length,
    rearchived: rearchivedItems.size,
    failed,
    byOption: countByOption(restored),
    ...(outcome.verificationError
      ? { unverified: outcome.unverified.length, verificationError: outcome.verificationError }
      : {}),
  };
}

function sameNames(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((name) => set.has(name));
}

// ---------------------------------------------------------------------------
// Disk-backed snapshots (same pattern and config root as iteration snapshots)
// ---------------------------------------------------------------------------

/** Sibling of the iteration snapshot directory, under ~/.config/github-projects-mcp/. */
export function fieldSnapshotDir(): string {
  return path.join(path.dirname(snapshotDir()), "field-snapshots");
}

export const FIELD_SNAPSHOT_VERSION = 1;
const FIELD_SNAPSHOT_KIND = "select_field_options";

export interface FieldSnapshot {
  version: number;
  kind: typeof FIELD_SNAPSHOT_KIND;
  createdAt: string;
  operation: "update_project_field";
  projectId: string;
  fieldId: string;
  /** Field name after the call (the same as before unless it was renamed). */
  fieldName: string;
  fieldNameBefore: string;
  dataType: string;
  /** Options as they were before the mutation, IDs included. */
  optionsBefore: FieldOption[];
  /** The option list sent to the API. */
  optionsPlanned: OptionInput[];
  /**
   * Values to restore, keyed by option name and already remapped for renames,
   * so the file can be replayed without knowing the original call.
   */
  assignments: OptionValueEntry[];
  /** Items whose only option(s) were removed by the call; kept for the record, never replayed. */
  clearedByRemoval: OptionValueEntry[];
}

/**
 * Write the snapshot before the mutation and return its path. Failing to
 * write is fatal on purpose: without the file, a crash between the mutation
 * and the restore could lose item values for good.
 */
export function writeFieldSnapshot(
  snapshot: Omit<FieldSnapshot, "version" | "kind" | "createdAt">,
  now: Date = new Date(),
): string {
  const payload: FieldSnapshot = {
    version: FIELD_SNAPSHOT_VERSION,
    kind: FIELD_SNAPSHOT_KIND,
    createdAt: now.toISOString(),
    ...snapshot,
  };
  const safe = (text: string) => text.replace(/[^A-Za-z0-9_-]/g, "_");
  const dir = fieldSnapshotDir();
  const file = path.join(
    dir,
    `${safe(snapshot.projectId)}-${safe(snapshot.fieldId)}-${now
      .toISOString()
      .replace(/[:.]/g, "-")}.json`,
  );
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(payload, null, 2), "utf-8");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Refusing to change the field's options: could not write the recovery snapshot to ${dir} (${reason}). ` +
        `Without it, item values lost in a failed update could not be put back.`,
    );
  }
  return file;
}

export function readFieldSnapshot(file: string): FieldSnapshot {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf-8");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot read field snapshot ${file}: ${reason}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Field snapshot ${file} is not valid JSON`);
  }
  const snapshot = parsed as FieldSnapshot;
  if (snapshot?.kind !== FIELD_SNAPSHOT_KIND) {
    throw new Error(
      `${file} is not a field snapshot written by update_project_field` +
        ((parsed as any)?.iterationsBefore
          ? " (it looks like an iteration snapshot: use restore_iteration_snapshot)"
          : ""),
    );
  }
  if (snapshot.version !== FIELD_SNAPSHOT_VERSION) {
    throw new Error(
      `Field snapshot ${file} has version ${snapshot.version}, expected ${FIELD_SNAPSHOT_VERSION}`,
    );
  }
  if (!Array.isArray(snapshot.assignments) || !snapshot.projectId || !snapshot.fieldId) {
    throw new Error(
      `Field snapshot ${file} is missing projectId, fieldId or assignments`,
    );
  }
  return snapshot;
}

// ---------------------------------------------------------------------------
// create / update / delete
// ---------------------------------------------------------------------------

const CREATABLE_TYPES = ["TEXT", "NUMBER", "DATE", "SINGLE_SELECT", "MULTI_SELECT"];

export async function createProjectField(
  gql: GraphQLFn,
  args: Record<string, unknown>,
) {
  const name = typeof args.name === "string" ? args.name.trim() : "";
  if (!name) throw new Error("Missing required parameter: 'name'");
  const dataType = String(args.dataType ?? "").trim().toUpperCase();
  if (dataType === "ITERATION") {
    throw new Error(
      "Use create_iteration_field for an ITERATION field: it creates the field and its iterations together.",
    );
  }
  if (!CREATABLE_TYPES.includes(dataType)) {
    throw new Error(
      `Invalid dataType '${args.dataType ?? ""}'. Use one of: ${CREATABLE_TYPES.join(", ")} (or create_iteration_field for ITERATION)`,
    );
  }

  const input: Record<string, unknown> = { dataType, name };
  const rawOptions = Array.isArray(args.options) ? args.options : [];
  if (isSelect(dataType)) {
    if (rawOptions.length === 0) {
      throw new Error(`A ${dataType} field needs at least one entry in 'options'`);
    }
    // Reuses the planner for validation: names present, colors valid, no duplicates.
    input[optionsInputKey(dataType)] = planOptionChanges([], {
      add: rawOptions as OptionChanges["add"],
    }).options;
  } else if (rawOptions.length > 0) {
    throw new Error(`'options' only applies to SINGLE_SELECT and MULTI_SELECT fields, not ${dataType}`);
  }

  input.projectId = await resolveProjectRef(gql, args);
  const result = await gql<any>(
    `
    mutation($input: CreateProjectV2FieldInput!) {
      createProjectV2Field(input: $input) {
        projectV2Field {${FIELD_SELECTION}
        }
      }
    }
  `,
    { input },
  );
  return normalizeField(result.createProjectV2Field.projectV2Field);
}

function describePlan(plan: OptionPlan, itemsByOption: CountsByOption) {
  const items = (name: string) => itemsByOption[name] ?? 0;
  return {
    kept: plan.kept.map((o) => ({ ...o, items: items(o.name) })),
    renamed: plan.renamed.map((o) => ({ ...o, items: items(o.from) })),
    updated: plan.updated.map((o) => ({ ...o, items: items(o.name) })),
    added: plan.added,
    removed: plan.removed.map((o) => ({ ...o, items: items(o.name) })),
    reordered: plan.reordered,
    orderBefore: plan.orderBefore,
    orderAfter: plan.orderAfter,
  };
}

export async function updateProjectField(
  gql: GraphQLFn,
  args: Record<string, unknown>,
) {
  const projectId = await resolveProjectRef(gql, args);
  const project = await loadProjectFields(gql, projectId);
  const field = findField(project.fields, args);
  const dryRun = args.dryRun === true;

  const newName = typeof args.name === "string" ? args.name.trim() : "";
  if (args.name != null && !newName) throw new Error("'name' cannot be empty");
  const rename = newName && newName !== field.name ? newName : null;
  if (rename && project.fields.some((f) => f.id !== field.id && f.name === rename)) {
    throw new Error(`The project already has a field named '${rename}'`);
  }

  const changes: OptionChanges = {
    add: args.addOptions as OptionChanges["add"],
    update: args.updateOptions as OptionChanges["update"],
    remove: args.removeOptions as OptionChanges["remove"],
    order: args.optionOrder as OptionChanges["order"],
  };
  const wantsOptions = Object.values(changes).some(
    (v) => Array.isArray(v) && v.length > 0,
  );
  if (wantsOptions && (!isSelect(field.dataType) || !field.options)) {
    throw new Error(
      `Field '${field.name}' is ${field.dataType}; options can only be changed on SINGLE_SELECT and MULTI_SELECT fields` +
        (field.dataType === "ITERATION" ? " (use add_iteration / update_iteration)" : ""),
    );
  }

  const plan = wantsOptions ? planOptionChanges(field.options!, changes) : null;
  const optionChange = plan?.hasChanges ? plan : null;
  if (!rename && !optionChange) {
    throw new Error(
      "Nothing to change: pass a new name, or addOptions / updateOptions / removeOptions / optionOrder that differ from the field's current options.",
    );
  }

  const fieldSummary = { id: field.id, name: field.name, dataType: field.dataType };
  const renameSummary = rename ? { from: field.name, to: rename } : null;

  // A rename alone never touches option identity, so it needs no snapshot.
  if (!optionChange) {
    if (dryRun) {
      return { dryRun: true, field: fieldSummary, rename: renameSummary, options: null };
    }
    const result = await gql<any>(UPDATE_FIELD_MUTATION, {
      input: { fieldId: field.id, name: rename },
    });
    return {
      field: normalizeField(result.updateProjectV2Field.projectV2Field),
      rename: renameSummary,
      options: null,
    };
  }

  const before = await snapshotOptionValues(gql, projectId, field.name);
  const itemsByOption = countByOption(before);
  const optionsReport = describePlan(optionChange, itemsByOption);

  // What each item should hold afterwards, by the names the options will have.
  const assignments: OptionValueEntry[] = [];
  const clearedByRemoval: OptionValueEntry[] = [];
  for (const entry of before) {
    const expected = entry.optionIds
      .map((id) => optionChange.finalNameByOldId.get(id))
      .filter((name): name is string => name != null);
    const changed = !sameNames(expected, entry.optionNames);
    const out: OptionValueEntry = {
      itemId: entry.itemId,
      label: entry.label,
      optionNames: expected,
      ...(changed ? { originalOptionNames: entry.optionNames } : {}),
    };
    (expected.length > 0 ? assignments : clearedByRemoval).push(out);
  }
  const itemsLosingAnOption = before.filter((entry) =>
    entry.optionIds.some((id) => !optionChange.finalNameByOldId.has(id)),
  ).length;

  if (dryRun) {
    return {
      dryRun: true,
      field: fieldSummary,
      rename: renameSummary,
      options: optionsReport,
      items: {
        withValue: before.length,
        byOption: itemsByOption,
        wouldKeepValue: assignments.length,
        wouldLoseAnOption: itemsLosingAnOption,
        wouldBeLeftEmpty: clearedByRemoval.length,
      },
      note:
        "Existing options are sent with their IDs, which the API documents as preserving item values. " +
        "The real call still snapshots values to disk first, re-reads them afterwards and restores any that went missing.",
    };
  }

  if (itemsLosingAnOption > 0 && args.confirmRemoval !== true) {
    const held = optionsReport.removed
      .filter((o) => o.items > 0)
      .map((o) => `'${o.name}' (${o.items} item${o.items === 1 ? "" : "s"})`)
      .join(", ");
    throw new Error(
      `Removing ${held} would clear that value from ${itemsLosingAnOption} item${itemsLosingAnOption === 1 ? "" : "s"}. ` +
        `Move those items to another option first, or pass confirmRemoval: true to clear them.`,
    );
  }

  // On disk before the mutation, so a crash before the restore is survivable.
  const snapshotPath = writeFieldSnapshot({
    operation: "update_project_field",
    projectId,
    fieldId: field.id,
    fieldName: rename ?? field.name,
    fieldNameBefore: field.name,
    dataType: field.dataType,
    optionsBefore: field.options!,
    optionsPlanned: optionChange.options,
    assignments,
    clearedByRemoval,
  });

  let updated: ProjectField;
  let after: OptionAssignment[];
  try {
    const result = await gql<any>(UPDATE_FIELD_MUTATION, {
      input: {
        fieldId: field.id,
        ...(rename ? { name: rename } : {}),
        [optionsInputKey(field.dataType)]: optionChange.options,
      },
    });
    updated = normalizeField(result.updateProjectV2Field.projectV2Field);
    after = await snapshotOptionValues(gql, projectId, updated.name);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `${reason} | Item values were snapshotted to ${snapshotPath} before the call; ` +
        `if the field was changed, check it and run restore_field_snapshot with that path.`,
    );
  }

  const freshOptions = updated.options ?? [];
  const optionIdsPreserved = [...optionChange.finalNameByOldId].every(([id, name]) =>
    freshOptions.some((o) => o.id === id && o.name === name),
  );

  const afterByItem = new Map(after.map((entry) => [entry.itemId, entry.optionNames]));
  const wiped = assignments.filter(
    (entry) => !sameNames(afterByItem.get(entry.itemId) ?? [], entry.optionNames),
  );
  const restore = await applyOptionValues(
    gql,
    { projectId, fieldId: field.id, fieldName: updated.name, dataType: field.dataType, snapshotPath },
    wiped,
    freshOptions,
  );

  return {
    field: updated,
    rename: renameSummary,
    options: optionsReport,
    optionIdsPreserved,
    values: {
      snapshotted: before.length,
      intact: assignments.length - wiped.length,
      wiped: wiped.length,
      restored: restore.restored,
      verified: restore.verified,
      retried: restore.retried,
      ...(restore.verificationError
        ? { unverified: restore.unverified, verificationError: restore.verificationError }
        : {}),
      restoredViaUnarchive: restore.rearchived,
      restoredByOption: restore.byOption,
      failed: restore.failed,
      clearedByRemoval: clearedByRemoval.length,
    },
    snapshotPath,
  };
}

const UPDATE_FIELD_MUTATION = `
  mutation($input: UpdateProjectV2FieldInput!) {
    updateProjectV2Field(input: $input) {
      projectV2Field {${FIELD_SELECTION}
      }
    }
  }`;

/**
 * Replay a snapshot written by `update_project_field`: set every recorded
 * item back to the option(s) it held, by option name, using the field's
 * current option IDs. Idempotent.
 */
export async function restoreFieldSnapshot(gql: GraphQLFn, snapshotPath: string) {
  const snapshot = readFieldSnapshot(snapshotPath);
  const project = await loadProjectFields(gql, snapshot.projectId);
  const field = findField(project.fields, { fieldId: snapshot.fieldId });
  if (!field.options) {
    throw new Error(`Field '${field.name}' is ${field.dataType}, not a select field`);
  }
  const restore = await applyOptionValues(
    gql,
    {
      projectId: snapshot.projectId,
      fieldId: field.id,
      fieldName: field.name,
      dataType: field.dataType,
      snapshotPath,
    },
    snapshot.assignments,
    field.options,
  );
  return {
    snapshotPath,
    createdAt: snapshot.createdAt,
    fieldId: field.id,
    fieldName: field.name,
    assignmentsInSnapshot: snapshot.assignments.length,
    assignmentsRestored: restore,
  };
}

/**
 * Data types a custom field can have. A field of any other type (TITLE,
 * ASSIGNEES, LABELS, MILESTONE, ...) is built in, and GitHub refuses to delete
 * it: "Only custom fields can be deleted" (seen live).
 */
const CUSTOM_FIELD_TYPES = ["TEXT", "NUMBER", "DATE", "SINGLE_SELECT", "MULTI_SELECT", "ITERATION"];

/**
 * Whether a field is built in, as far as the API lets anyone tell.
 *
 * The schema has no flag for it (checked by introspection, 2026-12: a field
 * exposes id, name, dataType, databaseId, createdAt, updatedAt, isIssueField
 * and project). The data type settles every built-in field but one: Status is
 * built in and is an ordinary SINGLE_SELECT. For it the name is the only hint,
 * and a hint is not enough to refuse a delete, so "likely" only warns.
 */
function builtInField(field: ProjectField): "yes" | "likely" | "no" {
  if (!CUSTOM_FIELD_TYPES.includes(field.dataType)) return "yes";
  if (field.dataType === "SINGLE_SELECT" && field.name === "Status") return "likely";
  return "no";
}

function builtInRefusal(field: ProjectField): string {
  return `Field '${field.name}' is a built-in field${
    CUSTOM_FIELD_TYPES.includes(field.dataType) ? "" : ` (${field.dataType})`
  }, and GitHub only lets custom fields be deleted. Nothing was deleted.`;
}

export async function deleteProjectField(
  gql: GraphQLFn,
  args: Record<string, unknown>,
) {
  const projectId = await resolveProjectRef(gql, args);
  const project = await loadProjectFields(gql, projectId);
  const field = findField(project.fields, args);
  const counts = await countItemsWithValue(gql, projectId, field.name);
  const summary = {
    field,
    project: { id: project.id, number: project.number, title: project.title },
    ...counts,
  };

  const builtIn = builtInField(field);

  if (args.confirm !== true) {
    if (builtIn === "yes") {
      return {
        deleted: false,
        canDelete: false,
        field: summary.field,
        project: summary.project,
        ...counts,
        warning: `${builtInRefusal(field).replace(" Nothing was deleted.", "")} A call with confirm: true would be refused.`,
      };
    }
    return {
      deleted: false,
      wouldDelete: summary,
      ...(builtIn === "likely"
        ? {
            warning:
              `'${field.name}' looks like the project's built-in Status field. GitHub only lets custom fields be deleted, so a call with confirm: true is expected to be refused. ` +
              `(The API does not say which single-select field is the built-in one, so this goes by the name.)`,
          }
        : {}),
      hint: `Deleting the field removes its value from ${counts.itemsWithValue} item${counts.itemsWithValue === 1 ? "" : "s"} and cannot be undone. Call again with confirm: true to delete it.`,
    };
  }

  // Certain from the data type alone, so GitHub is not asked.
  if (builtIn === "yes") throw new Error(builtInRefusal(field));

  let result: any;
  try {
    result = await gql<any>(
      `
      mutation($input: DeleteProjectV2FieldInput!) {
        deleteProjectV2Field(input: $input) {
          projectV2Field {
            ... on ProjectV2FieldCommon { id name }
          }
        }
      }
    `,
      { input: { fieldId: field.id } },
    );
  } catch (error) {
    // The built-in Status field cannot be told apart beforehand; GitHub's refusal can.
    if (/only custom fields can be deleted/i.test(errorText(error))) {
      throw new Error(builtInRefusal(field));
    }
    throw error;
  }
  return {
    deleted: true,
    ...summary,
    deletedFieldId: result.deleteProjectV2Field?.projectV2Field?.id ?? field.id,
  };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const OPTION_COLOR_SCHEMA = {
  type: "string",
  enum: [...OPTION_COLORS],
  description: "Option color. Default GRAY for a new option.",
};

export const fieldTools: ToolModule = [
  {
    definition: {
      name: "create_project_field",
      description:
        "Create a custom field on a ProjectsV2: TEXT, NUMBER, DATE, SINGLE_SELECT or MULTI_SELECT (select fields need at least one option). For an iteration (sprint) field use create_iteration_field instead. Returns the field ID and, for select fields, the option IDs.",
      inputSchema: {
        type: "object",
        properties: {
          ...PROJECT_REF_PROPERTIES,
          name: { type: "string", description: "Field name" },
          dataType: {
            type: "string",
            enum: CREATABLE_TYPES,
            description: "Field type",
          },
          options: {
            type: "array",
            description:
              "Options, in order. Required for SINGLE_SELECT and MULTI_SELECT, not allowed otherwise.",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                color: OPTION_COLOR_SCHEMA,
                description: { type: "string", description: "Default empty" },
              },
              required: ["name"],
            },
          },
        },
        required: ["name", "dataType"],
      },
    },
    handler: async (args, ctx) => jsonResult(await createProjectField(ctx.graphql, args)),
  },
  {
    definition: {
      name: "update_project_field",
      description:
        "Rename a ProjectsV2 field and/or edit the options of a SINGLE_SELECT or MULTI_SELECT field (including Status): add, rename, recolor, re-describe, remove and reorder. Existing options keep their IDs, so items keep their values; as a safety net item values are snapshotted to disk before the change, checked afterwards, and restored if any were lost. Use dryRun: true first to see exactly which options would be kept, added, renamed, updated or removed and how many items hold each. Removing an option that items hold needs confirmRemoval: true. For iteration fields use add_iteration / update_iteration.",
      inputSchema: {
        type: "object",
        properties: {
          ...PROJECT_REF_PROPERTIES,
          ...FIELD_REF_PROPERTIES,
          name: { type: "string", description: "New field name" },
          addOptions: {
            type: "array",
            description: "Options to add, appended after the existing ones unless optionOrder places them.",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                color: OPTION_COLOR_SCHEMA,
                description: { type: "string" },
              },
              required: ["name"],
            },
          },
          updateOptions: {
            type: "array",
            description: "Changes to existing options. Only the properties given change.",
            items: {
              type: "object",
              properties: {
                option: {
                  type: "string",
                  description: "The option's current name, or its option ID",
                },
                name: { type: "string", description: "New name" },
                color: { ...OPTION_COLOR_SCHEMA, description: "New color" },
                description: { type: "string", description: "New description" },
              },
              required: ["option"],
            },
          },
          removeOptions: {
            type: "array",
            items: { type: "string" },
            description: "Options to remove, by current name or option ID.",
          },
          optionOrder: {
            type: "array",
            items: { type: "string" },
            description:
              "Final option order, by name (the new name, for renamed or added options) or option ID. Options not listed follow in their current order.",
          },
          confirmRemoval: {
            type: "boolean",
            description:
              "Required to remove an option that items currently hold: those items lose that value.",
          },
          dryRun: {
            type: "boolean",
            description:
              "Report what the call would do and change nothing: options kept, added, renamed, updated, removed, the order before and after, and how many items hold each option.",
          },
        },
      },
    },
    handler: async (args, ctx) => jsonResult(await updateProjectField(ctx.graphql, args)),
  },
  {
    definition: {
      name: "delete_project_field",
      description:
        "Delete a custom field from a ProjectsV2, together with every item's value for it. Cannot be undone. Without confirm: true nothing is deleted and the call reports the field and how many items have a value for it. Built-in fields (Title, Assignees, Status, ...) cannot be deleted.",
      inputSchema: {
        type: "object",
        properties: {
          ...PROJECT_REF_PROPERTIES,
          ...FIELD_REF_PROPERTIES,
          confirm: {
            type: "boolean",
            description: "Must be true to actually delete the field.",
          },
        },
      },
    },
    handler: async (args, ctx) => jsonResult(await deleteProjectField(ctx.graphql, args)),
  },
  {
    definition: {
      name: "restore_field_snapshot",
      description:
        "Re-apply a snapshot of item values written by update_project_field. Use it when that call reported failed restores, or was interrupted after changing a field's options; the snapshot path is in its response or error. Sets every recorded item back to the option it held at snapshot time (by option name), so it also overwrites later edits to those items. Idempotent.",
      inputSchema: {
        type: "object",
        properties: {
          snapshotPath: {
            type: "string",
            description:
              "Path to the snapshot JSON, as returned in snapshotPath by update_project_field (under ~/.config/github-projects-mcp/field-snapshots/)",
          },
        },
        required: ["snapshotPath"],
      },
    },
    handler: async (args, ctx) => {
      const snapshotPath = typeof args.snapshotPath === "string" ? args.snapshotPath : "";
      if (!snapshotPath) throw new Error("Missing required parameter: 'snapshotPath'");
      return jsonResult(await restoreFieldSnapshot(ctx.graphql, snapshotPath));
    },
  },
];
