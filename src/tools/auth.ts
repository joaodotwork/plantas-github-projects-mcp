import { jsonResult } from "../lib/result.js";
import type { ToolModule } from "./registry.js";

export const authTools: ToolModule = [
  {
    definition: {
      name: "auth_status",
      description:
        "Show how this server is authenticated to GitHub: credential source (env var name, gh, or device-flow), login, OAuth scopes and host. Read-only; re-checks the credential on every call and never returns the token. Use it to diagnose authentication or missing-scope errors.",
      inputSchema: {
        type: "object",
        properties: {},
      },
      annotations: { readOnlyHint: true },
    },
    // Must work without a credential: it is how a broken login gets diagnosed.
    requiresAuth: false,
    handler: async (_args, ctx) => {
      return jsonResult(await ctx.auth.status());
    },
  },
];
