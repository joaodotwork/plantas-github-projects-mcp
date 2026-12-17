import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { AuthStatus } from "../auth/index.js";
import type { GraphQLFn } from "../lib/graphql.js";
import type { RestFn } from "../lib/rest.js";
import type { ToolResult } from "../lib/result.js";

export type { GraphQLFn, RestFn, ToolResult };

/** What a tool handler gets besides its arguments. Built once per server in src/server.ts. */
export interface ToolContext {
  /**
   * Authenticated GitHub GraphQL client: `ctx.graphql<T>(query, variables)`.
   * Resolves credentials lazily and retries once after a 401.
   */
  graphql: GraphQLFn;
  /**
   * Authenticated GitHub REST call: `ctx.rest<T>(method, path, body?)`, with
   * `path` relative to the REST base URL (e.g. `/repos/o/r/milestones`).
   * Resolves to the parsed JSON body, throws on a non-2xx status.
   */
  rest: RestFn;
  /** Read-only view of the auth session. Never exposes the token. */
  auth: {
    /** Re-resolve and describe the active credential. */
    status(): Promise<AuthStatus>;
  };
}

/**
 * Arguments are whatever the client sent; they are NOT validated against
 * `definition.inputSchema`. Cast to the tool's input type and check what must
 * be checked. Return a `ToolResult` (see `jsonResult` in src/lib/result.ts);
 * throw an `Error` to fail the call, the dispatcher turns it into
 * `{ isError: true, content: [{ type: "text", text: "Error: <message>" }] }`.
 */
export type ToolHandler = (
  args: Record<string, unknown>,
  ctx: ToolContext
) => Promise<ToolResult>;

export interface ToolEntry {
  /** The MCP tool definition, sent verbatim in `tools/list`. */
  definition: Tool;
  handler: ToolHandler;
  /**
   * Set to `false` only for a tool that must run without a resolved
   * credential (`auth_status`). Every other tool is preceded by
   * `session.ensure()`, so its handler can assume a working credential.
   */
  requiresAuth?: boolean;
}

/** What each file in src/tools/ exports: its tools, in the order they should be listed. */
export type ToolModule = readonly ToolEntry[];

export interface ToolRegistry {
  /** Every entry, in `tools/list` order. */
  readonly entries: readonly ToolEntry[];
  /** `entries.map((e) => e.definition)`: the `tools/list` payload. */
  readonly definitions: Tool[];
  get(name: string): ToolEntry | undefined;
}

/**
 * Concatenate modules into one registry. Throws on a duplicate tool name, so
 * a clash stops the server at startup instead of silently shadowing a tool.
 *
 * `pinnedOrder` lists tool names that must come first, in that order; every
 * other tool follows in module order. Naming a tool no module provides is an
 * error too.
 */
export function buildRegistry(
  modules: readonly ToolModule[],
  pinnedOrder: readonly string[] = []
): ToolRegistry {
  const byName = new Map<string, ToolEntry>();
  const duplicates = new Set<string>();

  for (const module of modules) {
    for (const entry of module) {
      const name = entry.definition.name;
      if (byName.has(name)) duplicates.add(name);
      byName.set(name, entry);
    }
  }
  if (duplicates.size > 0) {
    throw new Error(
      `Duplicate tool name(s) in the registry: ${[...duplicates].join(", ")}. Each tool must be defined by exactly one module in src/tools/.`
    );
  }

  const missing = pinnedOrder.filter((name) => !byName.has(name));
  if (missing.length > 0) {
    throw new Error(
      `Tool(s) in the pinned order that no module provides: ${missing.join(", ")}`
    );
  }

  const pinned = new Set(pinnedOrder);
  const entries = [
    ...pinnedOrder.map((name) => byName.get(name)!),
    ...[...byName.values()].filter((entry) => !pinned.has(entry.definition.name)),
  ];

  return {
    entries,
    definitions: entries.map((entry) => entry.definition),
    get: (name) => byName.get(name),
  };
}
