import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { AuthSession, AuthenticationError } from "./auth/index.js";
import { createRest } from "./lib/rest.js";
import { errorResult } from "./lib/result.js";
import {
  createToolRegistry,
  type ToolContext,
  type ToolRegistry,
} from "./tools/index.js";

/** Must equal `version` in package.json; src/docs.test.ts fails when they differ. */
export const SERVER_VERSION = "2.0.0";

/** The parts of `AuthSession` the server uses; tests pass a fake. */
export type ServerSession = Pick<
  AuthSession,
  "graphql" | "ensure" | "status" | "invalidate" | "getToken" | "restBaseUrl"
>;

export interface CreateServerOptions {
  /**
   * Defaults to a new `AuthSession`. Credential resolution lives in
   * src/auth/session.ts. Nothing is resolved at startup: the session
   * authenticates on the first tool call, caches only a validated credential
   * (in memory), and re-resolves after a 401.
   */
  session?: ServerSession;
  /** Defaults to every tool in src/tools/ (`createToolRegistry()`). */
  registry?: ToolRegistry;
}

/**
 * Build the MCP server with its `tools/list` and `tools/call` handlers.
 * Has no side effects until the returned server is connected to a transport;
 * src/index.ts does that over stdio.
 */
export function createServer(options: CreateServerOptions = {}): Server {
  const session = options.session ?? new AuthSession();
  const registry = options.registry ?? createToolRegistry();

  const context: ToolContext = {
    graphql: session.graphql,
    rest: createRest(session),
    auth: { status: () => session.status() },
  };

  const server = new Server(
    {
      name: "github-projects-mcp",
      version: SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  // List available tools
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return { tools: registry.definitions };
  });

  // Handle tool calls
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name } = request.params;
    const args: Record<string, unknown> = request.params.arguments ?? {};
    const startTime = Date.now();
    const entry = registry.get(name);

    // Log incoming request
    console.error(`📥 ${name}`);
    console.error(`   Args: ${JSON.stringify(args, null, 2).substring(0, 300)}`);

    // Authenticate lazily. A failure is returned as a tool error carrying the
    // full explanation (sources tried, why each failed, how to fix it) and is
    // never cached: the next call resolves credentials again.
    try {
      if (entry && entry.requiresAuth === false) {
        const result = await entry.handler(args as Record<string, unknown>, context);
        console.error(`✅ ${name} (${Date.now() - startTime}ms)`);
        return result;
      }
      await session.ensure();
    } catch (error: any) {
      if (error instanceof AuthenticationError) {
        console.error(`❌ ${name} could not authenticate (${Date.now() - startTime}ms)`);
        return errorResult(error.message);
      }
      throw error;
    }

    try {
      if (!entry) {
        throw new Error(`Unknown tool: ${name}`);
      }
      const result = await entry.handler(args as Record<string, unknown>, context);

      const elapsed = Date.now() - startTime;
      const preview = result.content?.[0]?.text?.substring(0, 200) ?? "";
      console.error(`✅ ${name} (${elapsed}ms)`);
      console.error(`   Result: ${preview}${preview.length >= 200 ? "..." : ""}`);
      return result;
    } catch (error: any) {
      const elapsed = Date.now() - startTime;
      // Auth errors already carry the full, actionable message
      if (error instanceof AuthenticationError) {
        console.error(`❌ ${name} failed (${elapsed}ms): authentication error`);
        return errorResult(error.message);
      }
      if (error?.status === 401) {
        session.invalidate();
      }
      console.error(`❌ ${name} failed (${elapsed}ms): ${error.message}`);
      return errorResult(`Error: ${error.message}`);
    }
  });

  return server;
}
