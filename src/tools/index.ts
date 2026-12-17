import { toolModules } from "./modules.js";
import { buildRegistry, type ToolRegistry } from "./registry.js";

export { toolModules } from "./modules.js";
export { buildRegistry } from "./registry.js";
export type {
  GraphQLFn,
  RestFn,
  ToolContext,
  ToolEntry,
  ToolHandler,
  ToolModule,
  ToolRegistry,
  ToolResult,
} from "./registry.js";

/**
 * The tools/list order of the original 20 tools, frozen so clients see the
 * same list as before the tools were split into modules (asserted against
 * src/tools/__fixtures__/tools-list.snapshot.json). Do not add new tools
 * here: anything not named is listed after these, in module order.
 */
export const PINNED_TOOL_ORDER: readonly string[] = [
  "auth_status",
  "create_project",
  "create_milestone",
  "set_issue_milestone",
  "create_issue",
  "add_issue_to_project",
  "create_iteration_field",
  "assign_issue_to_iteration",
  "add_subissue",
  "remove_subissue",
  "reprioritize_subissue",
  "get_repository_info",
  "get_project_info",
  "update_item_status",
  "update_project_settings",
  "create_project_status_update",
  "get_project_status_updates",
  "add_iteration",
  "update_iteration",
  "restore_iteration_snapshot",
];

/** Build the registry of every tool. Throws on duplicate tool names. */
export function createToolRegistry(): ToolRegistry {
  return buildRegistry(toolModules, PINNED_TOOL_ORDER);
}
